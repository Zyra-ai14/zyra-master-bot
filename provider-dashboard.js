import { randomUUID } from "node:crypto";
import { slotClock, storedIntervalFits, validDate, wallTime } from "./booking-calendar.js";
import { normalizeTimeInput } from "./booking-dates.js";
import { approvedBlocks, emptySchedule, validScheduleHours } from "./provider-schedule-rules.js";

const id = (value) => /^[1-9]\d{0,9}$/.test(String(value)) && Number(value) <= 2147483647;
const accountId = (value) => typeof value === "string" && /^[1-9]\d{0,17}$/.test(value);
const leave = (kind) => ["day_off", "holiday"].includes(kind);
const grantFields = ["edit_hours", "manage_blocks", "manage_leave", "approve_own_leave"];
const customerFields = ["can_search_customers", "can_view_customer_contact"];
const response = (res, status, body) => body === undefined ? res.sendStatus(status) : res.status(status).json(body);

async function membership(db, slug, token, lock = false) {
  const { rows: [row] } = await db.query(
    `SELECT b.id, b.timezone, b.booking_hours, m.role, m.account_id, m.can_search_customers, m.can_view_customer_contact
     FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id
     JOIN businesses b ON b.id = m.business_id
     WHERE b.slug = $1 AND s.token_digest = $2 AND s.expires_at > clock_timestamp()
     ${lock ? "FOR SHARE OF s, m" : ""}`, [slug, token]
  );
  return row;
}

async function scheduleAccess(db, business) {
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.is_active, p.availability, g.edit_hours, g.manage_blocks, g.manage_leave, g.approve_own_leave
     FROM providers p LEFT JOIN provider_schedule_grants g
       ON g.business_id = p.business_id AND g.provider_id = p.id AND g.account_id = $2
     WHERE p.business_id = $1 AND ($3 = 'owner' OR g.account_id IS NOT NULL)
     ORDER BY p.name, p.id`, [business.id, business.account_id, business.role]
  );
  for (const provider of rows) {
    for (const field of grantFields) provider[field] = business.role === "owner" || Boolean(provider[field]);
  }
  return rows;
}

async function scheduleTransaction(pool, req, token, run, lockBusiness = true) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // This is the same row lock used by commitBookingChange, including chat and owner reschedules.
    const locked = !lockBusiness || (await db.query(
      "SELECT id FROM businesses WHERE slug = $1 FOR UPDATE", [req.params.slug]
    )).rowCount;
    const business = locked && await membership(db, req.params.slug, token, true);
    const result = business ? await run(db, business) : [404];
    await db.query(result[0] < 400 ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { db.release(); }
}

function validBoundary(value, fullDay, zone) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
  const [date, time] = value.split("T");
  return validDate(date) && !date.startsWith("0000") && (fullDay ? time === "00:00" :
    normalizeTimeInput(time) === time && slotClock(date, zone)(time) !== null);
}

async function conflictsFor(db, business, provider, before, after, now) {
  const { rows } = await db.query(
    `SELECT b.id, b.date::text AS date, b.time::text AS time,
            b.booking_starts_at, b.booking_ends_at,
            coalesce(b.booking_duration_minutes, (SELECT max(s.duration_minutes) FROM services s
              WHERE s.business_id = b.business_id AND lower(s.name) = lower(b.service))) AS duration
     FROM bookings b WHERE b.business_id = $1 AND (b.provider_id = $2 OR b.provider_id IS NULL)
       AND lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
       AND (b.booking_ends_at > $3 OR (b.booking_starts_at IS NULL AND
            (b.date IS NULL OR b.date::text >= $4 OR b.date::text !~ '^\\d{4}-\\d{2}-\\d{2}$')))
     ORDER BY b.id LIMIT 1001`, [business.id, provider.id, new Date(now), wallTime(now - 86400000, business.timezone).slice(0, 10)]
  );
  const previousBlocks = approvedBlocks(before);
  const nextBlocks = approvedBlocks(after);
  const conflicts = [];
  for (const row of rows.slice(0, 1000)) {
    const time = normalizeTimeInput(row.time);
    const legacy = !row.booking_starts_at && validDate(row.date) && time
      ? slotClock(row.date, business.timezone)(time) : null;
    const start = row.booking_starts_at ? +row.booking_starts_at : legacy;
    const end = row.booking_ends_at ? +row.booking_ends_at : start !== null && +row.duration > 0 ? start + +row.duration * 60000 : null;
    if (end !== null && end <= now) continue;
    const uncertain = start === null || end === null || end <= start || end - start > 2 * 86400000;
    if (uncertain || (storedIntervalFits(before, start, end, business.timezone, previousBlocks) &&
        !storedIntervalFits(after, start, end, business.timezone, nextBlocks))) {
      conflicts.push({ id: row.id, date: row.date, time: row.time, needsReview: uncertain });
    }
  }
  if (conflicts.length || rows.length > 1000) {
    return { conflicts: conflicts.slice(0, 20), more: conflicts.length > 20 || rows.length > 1000 };
  }
}

async function changeSchedule(db, business, req, clock) {
  const provider = (await scheduleAccess(db, business)).find((item) => String(item.id) === req.params.providerId);
  if (!provider) return [404];
  const owner = business.role === "owner";
  const before = provider.availability ?? emptySchedule();
  const { action, version, hours, kind, start, end, blockId } = req.body ?? {};
  if (!Number.isSafeInteger(version) || version < 0) return [400];
  if (version !== before.version) return [409, { error: "Schedule changed. Reload and try again." }];
  const now = clock();
  const localNow = wallTime(now, business.timezone);
  const after = { ...before, version: version + 1, blocks: before.blocks.filter((block) => block.end > localNow).map((block) => ({ ...block })) };
  let checkConflicts = false;

  if (action === "hours") {
    if (!provider.edit_hours) return [404];
    if (!validScheduleHours(hours)) return [400];
    after.hours = hours;
    checkConflicts = hours !== null && JSON.stringify(hours) !== JSON.stringify(before.hours);
  } else if (action === "add") {
    if (!["personal", "blocked", "day_off", "holiday"].includes(kind)) return [400];
    if (!(leave(kind) ? provider.manage_leave : provider.manage_blocks)) return [404];
    if (!validBoundary(start, leave(kind), business.timezone) ||
        !validBoundary(end, leave(kind), business.timezone) || start >= end || end <= localNow ||
        Date.parse(end + "Z") - Date.parse(start + "Z") > 366 * 86400000 || after.blocks.length >= 100) return [400];
    const status = leave(kind) && !provider.approve_own_leave ? "pending" : "approved";
    after.blocks.push({ id: randomUUID(), kind, start, end, status, requestedBy: business.account_id });
    checkConflicts = status === "approved";
  } else if (["approve", "reject", "remove"].includes(action)) {
    const block = after.blocks.find(({ id: key }) => key === blockId);
    if (!block) return [404];
    if (action === "remove") {
      if (!owner && (String(block.requestedBy) !== String(business.account_id) ||
          !(leave(block.kind) ? provider.manage_leave : provider.manage_blocks))) return [404];
      after.blocks = after.blocks.filter(({ id: key }) => key !== blockId);
    } else {
      if (!owner || block.status !== "pending") return [404];
      if (action === "approve") {
        block.status = "approved";
        checkConflicts = true;
      } else after.blocks = after.blocks.filter(({ id: key }) => key !== blockId);
    }
  } else return [400];

  if (checkConflicts) {
    const conflict = await conflictsFor(db, business, provider, before, after, now);
    if (conflict) return [409, { error: "Resolve affected bookings in the calendar or adjust the schedule and retry.", ...conflict }];
  }
  await db.query("UPDATE providers SET availability = $3 WHERE business_id = $1 AND id = $2",
    [business.id, provider.id, JSON.stringify(after)]);
  return [204];
}

export function registerProviderDashboard(api, { pool, sessionDigest, clock, attendance = false }) {
  api.get("/businesses/:slug/schedules", async (req, res, next) => {
    try {
      response(res, ...await scheduleTransaction(pool, req, sessionDigest(req), async (db, business) => {
        const providers = await scheduleAccess(db, business);
        const owner = business.role === "owner";
        const data = { providers, owner, attendance, timezone: business.timezone, bookingHours: business.booking_hours,
          canSearchCustomers: owner || business.can_search_customers };
        if (owner) {
          const members = await db.query(
            `SELECT m.account_id, a.label, m.can_search_customers, m.can_view_customer_contact
             FROM owner_memberships m JOIN owner_accounts a ON a.id = m.account_id
             WHERE m.business_id = $1 AND m.role = 'staff' ORDER BY a.label, a.id`, [business.id]
          );
          const grants = await db.query("SELECT * FROM provider_schedule_grants WHERE business_id = $1", [business.id]);
          data.members = members.rows;
          data.grants = grants.rows;
        }
        for (const provider of providers) {
          provider.availability.blocks = provider.availability.blocks.map(({ requestedBy, ...block }) => ({
            ...block, canRemove: owner || (String(requestedBy) === String(business.account_id) &&
              (leave(block.kind) ? provider.manage_leave : provider.manage_blocks)),
          }));
        }
        return [200, data];
      }, false));
    } catch (error) { next(error); }
  });

  api.post("/businesses/:slug/schedules/:providerId", async (req, res, next) => {
    if (!id(req.params.providerId)) return res.sendStatus(400);
    try { response(res, ...await scheduleTransaction(pool, req, sessionDigest(req),
      (db, business) => changeSchedule(db, business, req, clock))); }
    catch (error) { next(error); }
  });

  api.put("/businesses/:slug/staff/:accountId/permissions", async (req, res, next) => {
    if (!accountId(req.params.accountId)) return res.sendStatus(400);
    const { providerId, grant, ...fields } = req.body ?? {};
    if (fields.manage_attendance !== undefined &&
        (!attendance || providerId === undefined || typeof fields.manage_attendance !== "boolean")) return res.sendStatus(400);
    if (providerId !== undefined ? !id(providerId) || typeof grant !== "boolean" ||
        (grant && (grantFields.some((key) => typeof fields[key] !== "boolean") || (fields.approve_own_leave && !fields.manage_leave))) :
        customerFields.some((key) => typeof fields[key] !== "boolean")) return res.sendStatus(400);
    try {
      response(res, ...await scheduleTransaction(pool, req, sessionDigest(req), async (db, business) => {
        if (business.role !== "owner") return [404];
        const staff = req.params.accountId;
        const target = await db.query("SELECT 1 FROM owner_memberships WHERE account_id = $1 AND business_id = $2 AND role = 'staff' FOR UPDATE",
          [staff, business.id]);
        if (!target.rowCount) return [404];
        if (providerId === undefined) {
          await db.query(`UPDATE owner_memberships SET can_search_customers = $3, can_view_customer_contact = $4
                          WHERE account_id = $1 AND business_id = $2`,
            [staff, business.id, ...customerFields.map((key) => fields[key])]);
        } else if (!grant) {
          await db.query("DELETE FROM provider_schedule_grants WHERE business_id = $1 AND account_id = $2 AND provider_id = $3",
            [business.id, staff, providerId]);
        } else {
          const { rowCount } = await db.query(
            `INSERT INTO provider_schedule_grants (business_id, account_id, provider_id, edit_hours, manage_blocks, manage_leave, approve_own_leave)
             SELECT $1, $2, p.id, $4, $5, $6, $7 FROM providers p WHERE p.business_id = $1 AND p.id = $3
             ON CONFLICT (business_id, account_id, provider_id) DO UPDATE
             SET edit_hours = $4, manage_blocks = $5, manage_leave = $6, approve_own_leave = $7`,
            [business.id, staff, providerId, ...grantFields.map((key) => fields[key])]
          );
          if (!rowCount) return [404];
          if (fields.manage_attendance !== undefined) {
            await db.query(`UPDATE provider_schedule_grants SET manage_attendance=$4
                            WHERE business_id=$1 AND account_id=$2 AND provider_id=$3`,
              [business.id, staff, providerId, fields.manage_attendance]);
          }
        }
        return [204];
      }));
    } catch (error) { next(error); }
  });

  api.post("/businesses/:slug/customers/search", async (req, res, next) => {
    const query = typeof req.body?.query === "string" && req.body.query.trim();
    if (!query || query.length < 2 || query.length > 80) return res.sendStatus(400);
    try {
      const token = sessionDigest(req);
      const { rows: [result] } = await pool.query(
        `WITH access AS (
           SELECT m.business_id, m.role = 'owner' OR m.can_view_customer_contact AS contact
           FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id
           JOIN businesses b ON b.id = m.business_id
           WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND b.slug = $2
             AND (m.role = 'owner' OR m.can_search_customers)
         )
         SELECT coalesce((SELECT jsonb_agg(r ORDER BY r.name, r.id) FROM (
           SELECT c.id, c.name, CASE WHEN a.contact THEN c.phone END AS phone
           FROM clients c WHERE c.business_id = a.business_id AND
             (strpos(lower(c.name), lower($3)) > 0 OR (a.contact AND strpos(c.phone, $3) > 0))
           ORDER BY c.name, c.id LIMIT 25) r), '[]'::jsonb) AS customers FROM access a`, [token, req.params.slug, query]
      );
      if (!result) return res.sendStatus(404);
      res.json(result);
    } catch (error) { next(error); }
  });
}
