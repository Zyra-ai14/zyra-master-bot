import { slotClock, validDate } from "./booking-calendar.js";
import { defaultCommunicationSettings, validateCommunicationSettings } from "./communication-engine.js";

const ownerScope = `SELECT b.id, b.timezone FROM owner_sessions s
                      JOIN owner_memberships m ON m.account_id=s.account_id AND m.role='owner'
                      JOIN businesses b ON b.id=m.business_id
                      WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp() AND b.slug=$2`;

async function ownerTransaction(pool, token, slug, operation) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows: [target] } = await db.query(ownerScope, [token, slug]);
    if (target) await db.query("SELECT id FROM businesses WHERE id=$1 FOR UPDATE", [target.id]);
    const { rows: [business] } = target
      ? await db.query(ownerScope + " AND b.id=$3 FOR SHARE OF s,m", [token, slug, target.id])
      : { rows: [] };
    const result = business ? await operation(db, business) : [404];
    await db.query(result[0] < 400 ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { db.release(); }
}

const respond = (res, [status, body]) => body === undefined ? res.sendStatus(status) : res.status(status).json(body);

export function registerCommunicationDashboard(api, { pool, sessionDigest, clock }) {
  const path = "/businesses/:slug/communications";
  api.get(path, async (req, res, next) => {
    try {
      const { rows: [result] } = await pool.query(
        `WITH tenant AS (${ownerScope})
         SELECT t.timezone, to_jsonb(s) - 'business_id' AS settings,
           coalesce((SELECT jsonb_agg(to_jsonb(j) ORDER BY id DESC) FROM (
             SELECT id,kind,channel,due_at,state,attempts,result_code,finished_at
             FROM communication_jobs WHERE business_id=t.id ORDER BY id DESC LIMIT 100
           ) j), '[]'::jsonb) AS history
         FROM tenant t LEFT JOIN business_communication_settings s ON s.business_id=t.id`,
        [sessionDigest(req), req.params.slug]
      );
      if (!result) return res.sendStatus(404);
      const defaults = defaultCommunicationSettings();
      result.settings ??= defaults;
      result.settings.rules = { ...defaults.rules, ...result.settings.rules };
      res.json(result);
    } catch (error) { next(error); }
  });

  api.put(path, async (req, res, next) => {
    const input = validateCommunicationSettings(req.body);
    if (!input) return res.status(400).json({ error: "Check the delivery window, timing and message settings." });
    try {
      respond(res, await ownerTransaction(pool, sessionDigest(req), req.params.slug, async (db, business) => {
        const { rows: [existing] } = await db.query("SELECT version FROM business_communication_settings WHERE business_id=$1", [business.id]);
        if (input.version !== (existing?.version ?? 0)) return [409, { error: "Settings changed. Reload and try again." }];
        const { rows: [nextSettings] } = await db.query(
          `INSERT INTO business_communication_settings (business_id,channel,rules,start_hour,end_hour,history_days,version)
           VALUES ($1,$2,$3,$4,$5,$6,1)
           ON CONFLICT (business_id) DO UPDATE SET channel=$2,rules=$3,start_hour=$4,end_hour=$5,history_days=$6,
             version=business_communication_settings.version+1 RETURNING version`,
          [business.id, input.channel, JSON.stringify(input.rules), input.start_hour, input.end_hour, input.history_days]
        );
        const disabled = Object.keys(input.rules).filter((kind) => !input.rules[kind].enabled);
        await db.query(`UPDATE communication_jobs SET state='obsolete',result_code='feature_disabled',
                         finished_at=clock_timestamp(),updated_at=clock_timestamp()
                        WHERE business_id=$1 AND state='queued' AND (kind=ANY($2::text[]) OR channel<>$3)`,
          [business.id, disabled, input.channel]);
        return [200, nextSettings];
      }));
    } catch (error) { next(error); }
  });

  api.post(path + "/campaigns", async (req, res, next) => {
    const { requestId, localTime, confirm } = req.body ?? {};
    if (confirm !== true || typeof requestId !== "string" ||
        !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(requestId) ||
        typeof localTime !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(localTime)) return res.sendStatus(400);
    const [date, time] = localTime.split("T");
    if (!validDate(date) || date.startsWith("0000")) return res.sendStatus(400);
    try {
      respond(res, await ownerTransaction(pool, sessionDigest(req), req.params.slug, async (db, business) => {
        const { rows: [prior] } = await db.query(
          "SELECT queued_count FROM communication_campaign_requests WHERE business_id=$1 AND request_id=$2", [business.id, requestId]
        );
        if (prior) return [200, { queued: prior.queued_count }];
        const scheduled = slotClock(date, business.timezone || "UTC")(time);
        const now = clock();
        if (scheduled === null || scheduled <= now || scheduled > now + 90 * 86400000) {
          return [400, { error: "Choose a valid local time within the next 90 days." }];
        }
        const { rows: [settings] } = await db.query("SELECT channel,rules FROM business_communication_settings WHERE business_id=$1", [business.id]);
        if (!settings?.rules.campaign?.enabled) return [409, { error: "Enable the simulated campaign first." }];
        const { rows: recipients } = await db.query(
          `SELECT client_id FROM (
             SELECT DISTINCT ON (destination) client_id,destination FROM (
               SELECT DISTINCT ON (client_id) id,client_id,decision,destination,source,evidence_reference,notice_version
               FROM customer_communication_events WHERE business_id=$1 AND channel=$2 AND purpose='marketing'
               ORDER BY client_id,id DESC
             ) prefs WHERE decision='allow' AND destination IS NOT NULL AND source IN ('customer_account','customer_written')
               AND evidence_reference IS NOT NULL AND notice_version IS NOT NULL ORDER BY destination,id DESC
           ) recipients ORDER BY client_id LIMIT 501`,
          [business.id, settings.channel]
        );
        if (recipients.length > 500) return [422, { error: "The simulated campaign exceeds the 500-recipient limit." }];
        await db.query(
          "INSERT INTO communication_campaign_requests (business_id,request_id,queued_count) VALUES ($1,$2,$3)",
          [business.id, requestId, recipients.length]
        );
        if (recipients.length) await db.query(
          `INSERT INTO communication_jobs (business_id,client_id,campaign_id,kind,channel,due_at,expires_at)
           SELECT $1,client_id,$2,'campaign',$3,$4::timestamptz,$4::timestamptz+interval '3 days'
           FROM unnest($5::int[]) AS client_id`,
          [business.id, requestId, settings.channel, new Date(scheduled), recipients.map(({ client_id }) => client_id)]
        );
        return [201, { queued: recipients.length }];
      }));
    } catch (error) { next(error); }
  });
}
