const channels = ["email", "sms"];
const purposes = ["appointment", "marketing"];
const sources = ["customer_account", "customer_written", "customer_service"];

export function communicationDestination(channel, value) {
  if (typeof value !== "string") return;
  const clean = value.trim();
  if (channel === "email") {
    if (clean.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(clean)) return;
    const delimiter = clean.lastIndexOf("@");
    return clean.slice(0, delimiter + 1) + clean.slice(delimiter + 1).toLowerCase();
  }
  if (channel !== "sms") return;
  const phone = clean.replace(/[ ()-]/g, "");
  if (/^\+[1-9]\d{6,14}$/.test(phone)) return phone;
}

export function validateCommunicationPreference(input) {
  const { channel, purpose, decision, source, evidence, noticeVersion } = input ?? {};
  if (!channels.includes(channel) || !purposes.includes(purpose) || !["allow", "opt_out"].includes(decision) ||
      !sources.includes(source)) return;
  const destination = input.destination ? communicationDestination(channel, input.destination) : null;
  if ((input.destination && !destination) || (decision === "allow" && !destination)) return;
  const evidenceCode = typeof evidence === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(evidence) ? evidence : null;
  const notice = typeof noticeVersion === "string" && /^[a-z0-9_.:-]{1,40}$/i.test(noticeVersion) ? noticeVersion : null;
  if (purpose === "marketing" && decision === "allow" &&
      (source === "customer_service" || !evidenceCode || !notice || input.explicitConsent !== true)) return;
  return { channel, purpose, decision, source, destination, evidenceCode, notice };
}

// A preference is only one delivery gate. A future sender must also verify the destination,
// address-wide suppression, the actual message purpose and the applicable processing basis.
export function preferenceAllows(event, { channel, purpose, destination }) {
  const address = communicationDestination(channel, destination);
  if (!event || !address || event.decision !== "allow" || event.channel !== channel ||
      event.purpose !== purpose || event.destination !== address) return false;
  if (purpose === "appointment") return true;
  return purpose === "marketing" && ["customer_account", "customer_written"].includes(event.source) &&
    Boolean(event.evidence_reference && event.notice_version);
}

export function registerCommunicationPreferences(api, { pool, sessionDigest }) {
  const route = "/businesses/:slug/customers/:clientId/communication";
  const validClient = (value) => /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647;
  const ownerClient = `SELECT c.id,c.business_id,s.account_id,b.name AS business_name,b.timezone FROM owner_sessions s
      JOIN owner_memberships m ON m.account_id=s.account_id AND m.role='owner'
      JOIN businesses b ON b.id=m.business_id JOIN clients c ON c.business_id=b.id AND c.id=$3
      WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp() AND b.slug=$2`;
  const valuesFor = (req) => [sessionDigest(req), req.params.slug, req.params.clientId];

  api.get(route, async (req, res, next) => {
    if (!validClient(req.params.clientId)) return res.sendStatus(400);
    try {
      const { rows: [result] } = await pool.query(
        `WITH target AS (${ownerClient})
         SELECT coalesce((SELECT jsonb_agg(p ORDER BY p.channel,p.purpose) FROM (
           SELECT DISTINCT ON (channel,purpose) channel,purpose,decision,destination,source,
             evidence_reference,notice_version,recorded_at
           FROM customer_communication_events e WHERE e.business_id=t.business_id AND e.client_id=t.id
           ORDER BY channel,purpose,id DESC
         ) p), '[]'::jsonb) AS preferences, t.business_name, t.timezone,
         (SELECT jsonb_build_object('service',b.service,'starts_at',b.booking_starts_at)
          FROM bookings b WHERE b.business_id=t.business_id AND b.client_id=t.id
            AND b.booking_starts_at > clock_timestamp()
            AND lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled','canceled')
          ORDER BY b.booking_starts_at,b.id LIMIT 1) AS upcoming
         FROM target t`, valuesFor(req)
      );
      if (!result) return res.sendStatus(404);
      res.json(result);
    } catch (error) { next(error); }
  });

  api.post(route, async (req, res, next) => {
    if (!validClient(req.params.clientId)) return res.sendStatus(400);
    const event = validateCommunicationPreference(req.body);
    if (!event) return res.status(400).json({ error: "Check the communication preference and consent evidence." });
    let db;
    try {
      db = await pool.connect();
      await db.query("BEGIN");
      const args = valuesFor(req);
      const { rows: [target] } = await db.query(ownerClient, args);
      if (!target) {
        await db.query("ROLLBACK");
        return res.sendStatus(404);
      }
      await db.query("SELECT id FROM businesses WHERE id=$1 FOR UPDATE", [target.business_id]);
      const result = await db.query(
        `WITH target AS MATERIALIZED (${ownerClient} AND b.id=$11 FOR UPDATE OF c FOR SHARE OF s,m)
         INSERT INTO customer_communication_events
           (business_id,client_id,actor_account_id,channel,purpose,decision,destination,source,evidence_reference,notice_version)
         SELECT business_id,id,account_id,$4,$5,$6,$7,$8,$9,$10 FROM target`,
        [...args, event.channel, event.purpose, event.decision, event.destination, event.source,
          event.evidenceCode, event.notice, target.business_id]
      );
      await db.query("COMMIT");
      res.sendStatus(result.rowCount ? 204 : 404);
    } catch (error) {
      if (db) await db.query("ROLLBACK").catch(() => {});
      next(error);
    } finally { db?.release(); }
  });
}
