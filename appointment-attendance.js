const terminalCancellation = (status) => ["cancelled", "canceled"].includes(String(status).trim().toLowerCase());
const validId = (value) => /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647;
const actions = new Set(["arrived", "in_progress", "completed", "no_show"]);

export function attendanceActions(appointment, now) {
  if (terminalCancellation(appointment.status) || !appointment.booking_starts_at || !appointment.booking_ends_at) return [];
  const start = +new Date(appointment.booking_starts_at);
  const end = +new Date(appointment.booking_ends_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  if (appointment.attendance_state === "scheduled") {
    if (now < start - 2 * 3600000) return [];
    return now >= end ? ["arrived", "no_show"] : ["arrived"];
  }
  if (appointment.attendance_state === "arrived") return ["in_progress"];
  if (appointment.attendance_state === "in_progress") return ["completed"];
  return [];
}

const scope = `SELECT b.id,b.status,b.attendance_state,b.attendance_version,b.booking_starts_at,b.booking_ends_at,
                      b.business_id,s.account_id
               FROM owner_sessions s JOIN owner_memberships m ON m.account_id=s.account_id
               JOIN businesses t ON t.id=m.business_id JOIN bookings b ON b.business_id=t.id AND b.id=$3
               WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp() AND t.slug=$2
                 AND (m.role='owner' OR EXISTS (
                   SELECT 1 FROM provider_schedule_grants g
                   WHERE g.business_id=t.id AND g.account_id=s.account_id AND g.provider_id=b.provider_id
                     AND g.manage_attendance
                 ))`;
const view = (row, now) => ({
  state: terminalCancellation(row.status) ? "cancelled" : row.attendance_state,
  version: row.attendance_version,
  actions: attendanceActions(row, now),
});

export function registerAttendance(api, { pool, sessionDigest, clock }) {
  const path = "/businesses/:slug/bookings/:bookingId/attendance";
  const args = (req) => [sessionDigest(req), req.params.slug, req.params.bookingId];

  api.get(path, async (req, res, next) => {
    if (!validId(req.params.bookingId)) return res.sendStatus(400);
    try {
      const { rows: [current] } = await pool.query(
        `SELECT a.*, coalesce((SELECT jsonb_agg(to_jsonb(h) - 'id' ORDER BY h.id DESC)
           FROM (SELECT id,from_state,to_state,occurred_at FROM appointment_attendance_audit
                 WHERE business_id=a.business_id AND booking_id=a.id ORDER BY id DESC LIMIT 20) h), '[]'::jsonb) AS history
         FROM (${scope}) a`, args(req));
      if (!current) return res.sendStatus(404);
      res.json({ ...view(current, clock()), history: current.history });
    } catch (error) { next(error); }
  });

  api.post(path, async (req, res, next) => {
    const { state, version } = req.body ?? {};
    if (!validId(req.params.bookingId) || !actions.has(state) || !Number.isSafeInteger(version) || version < 0) {
      return res.sendStatus(400);
    }
    let db;
    try {
      db = await pool.connect();
      await db.query("BEGIN");
      const lock = await db.query("SELECT id FROM businesses WHERE slug=$1 FOR UPDATE", [req.params.slug]);
      const { rows: [current] } = lock.rowCount
        ? await db.query(scope + " AND t.id=$4 FOR UPDATE OF b FOR SHARE OF s,m", [...args(req), lock.rows[0].id])
        : { rows: [] };
      if (!current) {
        await db.query("ROLLBACK");
        return res.sendStatus(404);
      }
      const now = clock();
      if (version !== current.attendance_version || !attendanceActions(current, now).includes(state)) {
        await db.query("ROLLBACK");
        return res.status(409).json({ error: "This attendance change is no longer available. Refresh the appointment." });
      }
      const occurredAt = new Date(now);
      await db.query(`UPDATE bookings SET attendance_state=$3,attendance_version=attendance_version+1,
                       attendance_changed_at=$4,updated_at=clock_timestamp() WHERE business_id=$1 AND id=$2`,
        [current.business_id, current.id, state, occurredAt]);
      await db.query(`INSERT INTO appointment_attendance_audit
                       (business_id,booking_id,actor_account_id,from_state,to_state,occurred_at)
                       VALUES ($1,$2,$3,$4,$5,$6)`,
        [current.business_id, current.id, current.account_id, current.attendance_state, state, occurredAt]);
      await db.query("COMMIT");
      res.json(view({ ...current, attendance_state: state, attendance_version: version + 1 }, now));
    } catch (error) {
      if (db) await db.query("ROLLBACK").catch(() => {});
      next(error);
    } finally { db?.release(); }
  });
}
