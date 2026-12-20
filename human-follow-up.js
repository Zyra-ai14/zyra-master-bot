import { ownerTokenDigest } from "./owner-access.js";
import { communicationDestination } from "./communication-preferences.js";

export const followUpNotice = "human-follow-up-v1";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const owner = `SELECT m.business_id,s.account_id FROM owner_sessions s
  JOIN owner_memberships m ON m.account_id=s.account_id AND m.role='owner'
  JOIN businesses b ON b.id=m.business_id
  WHERE s.token_digest=$1 AND s.expires_at>clock_timestamp() AND b.slug=$2`;

export async function recordHumanFollowUp(db, businessId, sessionId, input) {
  const { requestId, consent, notice, email, summary } = input ?? {};
  const destination = communicationDestination("email", email);
  const description = typeof summary === "string" ? summary.trim() : "";
  if (typeof requestId !== "string" || !uuid.test(requestId) || consent !== true || notice !== followUpNotice || !destination ||
      !description || description.length > 400 || /[\u0000-\u001f\u007f]/.test(description) ||
      /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.test(description)) {
    return { httpStatus: 400, reply: "Enter an email address and a brief enquiry, then agree to share them with the business." };
  }
  const digest = ownerTokenDigest(sessionId.toLowerCase());
  const { rows: [existing] } = await db.query(
    "SELECT 1 FROM human_follow_up_requests WHERE business_id=$1 AND request_id=$2 AND session_digest=$3",
    [businessId, requestId, digest]
  );
  const accepted = { reply: "Your request is in the business inbox. The team can reply using the email you provided." };
  if (existing) return accepted;
  const { rowCount } = await db.query(
    `INSERT INTO human_follow_up_requests (business_id,request_id,session_digest,email,summary,consent_version)
     SELECT business_id,$2,$3,$4,$5,$6 FROM business_front_desk f
     WHERE business_id=$1 AND enabled AND accept_follow_up
       AND (SELECT count(*) FROM human_follow_up_requests h
            WHERE h.business_id=f.business_id AND h.session_digest=$3 AND h.expires_at>clock_timestamp()) < 3
     ON CONFLICT (business_id,request_id) DO NOTHING`,
    [businessId, requestId, digest, destination, description, followUpNotice]
  );
  return rowCount ? accepted : { httpStatus: 409, reply: "A follow-up could not be added. Please use the business’s public contact details." };
}

export function registerHumanFollowUp(api, { pool, sessionDigest }) {
  const path = "/businesses/:slug/follow-up";
  const args = (req) => [sessionDigest(req), req.params.slug];
  api.get(path, async (req, res, next) => {
    try {
      const { rows: [inbox] } = await pool.query(
        `WITH scope AS (${owner})
         SELECT coalesce(f.enabled AND f.accept_follow_up,false) AS accepting,
           coalesce((SELECT jsonb_agg(to_jsonb(item) ORDER BY created_at DESC) FROM (
             SELECT request_id,email,summary,created_at,expires_at FROM human_follow_up_requests h
             WHERE h.business_id=s.business_id AND h.resolved_at IS NULL AND h.expires_at>clock_timestamp()
             ORDER BY h.created_at DESC LIMIT 50
           ) item),'[]'::jsonb) AS requests
         FROM scope s LEFT JOIN business_front_desk f ON f.business_id=s.business_id`, args(req));
      if (!inbox) return res.sendStatus(404);
      res.json(inbox);
    } catch (error) { next(error); }
  });
  api.put(path, async (req, res, next) => {
    if (typeof req.body?.accepting !== "boolean") return res.sendStatus(400);
    try {
      const { rowCount } = await pool.query(
        `WITH scope AS MATERIALIZED (${owner} FOR SHARE OF s,m)
         UPDATE business_front_desk f SET accept_follow_up=$3 FROM scope s
         WHERE f.business_id=s.business_id AND (NOT $3 OR f.enabled)`,
        [...args(req), req.body.accepting]);
      res.sendStatus(rowCount ? 204 : 404);
    } catch (error) { next(error); }
  });
  api.post(path + "/:requestId/resolve", async (req, res, next) => {
    if (!uuid.test(req.params.requestId)) return res.sendStatus(400);
    try {
      const { rowCount } = await pool.query(
        `WITH scope AS MATERIALIZED (${owner} FOR SHARE OF s,m)
         UPDATE human_follow_up_requests h SET resolved_at=clock_timestamp(),resolved_by=s.account_id,email=NULL,summary=NULL
         FROM scope s WHERE h.business_id=s.business_id AND h.request_id=$3 AND h.resolved_at IS NULL
           AND h.expires_at>clock_timestamp()`, [...args(req), req.params.requestId]);
      res.sendStatus(rowCount ? 204 : 404);
    } catch (error) { next(error); }
  });
}

export async function expireHumanFollowUps(pool) {
  await pool.query(`WITH expired AS (
    SELECT business_id,request_id FROM human_follow_up_requests WHERE expires_at<=clock_timestamp()
    ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
  ) DELETE FROM human_follow_up_requests h USING expired e
    WHERE h.business_id=e.business_id AND h.request_id=e.request_id`);
}
