import { randomBytes } from "node:crypto";
import { futureAppointment, loadCatalog, validDate } from "./booking-calendar.js";
import {
  appointmentSnapshot, checkAvailability, commitBookingChange, getAppointmentById, loadBookingBusiness, quote,
} from "./booking-mutations.js";
import { normalizeTimeInput } from "./booking-dates.js";
import { ownerTokenDigest, ownerTokenShape } from "./owner-access.js";

const reasons = ["customer_request", "provider_unavailable", "schedule_correction", "other"];
const isId = (id) => /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;
const message = (res, status, error) => res.status(status).json({ error });

async function permittedOwner(db, session, business, lock = false) {
  const { rows: [actor] } = await db.query(
    `SELECT s.account_id, s.expires_at
     FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id
     WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp()
       AND m.business_id = $2 AND m.role = 'owner'
     ${lock ? "FOR SHARE OF s, m" : ""}`,
    [session, business.id]
  );
  return +actor?.expires_at > Date.now() ? actor : undefined;
}

function calendarSnapshot(row) {
  return {
    status: row.status, local_date: row.date, local_time: row.time, provider_id: row.provider_id,
    timezone: row.booking_timezone, starts_at: row.booking_starts_at, ends_at: row.booking_ends_at,
    duration_minutes: row.booking_duration_minutes, price_cents: row.booking_price_cents,
    currency: row.booking_price_currency,
  };
}

async function bookingTransaction(pool, operate) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SET LOCAL DateStyle = 'ISO, YMD'");
    const outcome = await operate(db);
    await db.query("COMMIT");
    return outcome;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

export function registerOwnerBookingChanges(api, { pool, sameOrigin, sessionDigest, clock }) {
  api.post("/businesses/:slug/bookings/:bookingId/changes", sameOrigin, async (req, res, next) => {
    try {
      const { slug, bookingId } = req.params;
      const { action, reason, date, time } = req.body || {};
      if (!isId(bookingId) || !["cancel", "reschedule"].includes(action) || !reasons.includes(reason) ||
          (action === "reschedule" && (!validDate(date) || date.startsWith("0000") || !time || normalizeTimeInput(time) !== time))) {
        return message(res, 400, "Choose a supported action, reason and destination time.");
      }
      const session = sessionDigest(req);
      const result = await bookingTransaction(pool, async (db) => {
        const business = await loadBookingBusiness(db, slug);
        if (!business || !await permittedOwner(db, session, business)) return { status: 404 };
        const previous = await getAppointmentById(db, business, bookingId);
        if (!previous || !previous.booking_starts_at || !previous.version ||
            !futureAppointment(previous, business.timezone, clock()) || previous.status !== "booked" || previous.attendance_state !== "scheduled") {
          return { status: 409, error: "Only upcoming confirmed appointments can be changed." };
        }

        let details = { action, bookingId, expectedSnapshot: appointmentSnapshot(previous) };
        let proposed;
        if (action === "reschedule") {
          if (!previous.provider || !previous.provider_id) return { status: 409, error: "This booking needs an assigned provider." };
          const draft = { ...details, date, time, service: previous.service, provider: previous.provider, notes: previous.notes };
          const { available, service, error } = await checkAvailability(db, business, draft,
            await loadCatalog(db, business.id), { clientId: previous.client_id }, previous, clock());
          const provider = available?.(time).find(({ id }) => id === previous.provider_id);
          if (!provider) return { status: 409, error: error || "The requested time is unavailable." };
          // Store the quote and a fingerprint of the row. Contact data never leaves this transaction.
          const { previous: _snapshot, ...quoted } = quote(draft, business, service, provider, previous);
          details = quoted;
          delete details.notes;
          proposed = { date, time, timezone: details.timezone, duration: details.duration, price: details.price };
        }

        const token = randomBytes(32).toString("base64url");
        await db.query(
          `INSERT INTO owner_booking_intents
             (token_digest, session_digest, business_id, booking_id, details, reason, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '5 minutes')`,
          [ownerTokenDigest(token), session, business.id, bookingId, JSON.stringify(details), reason]
        );
        return { status: 201, body: { token, action, current: calendarSnapshot(previous), proposed } };
      });
      if (result.status !== 201) return message(res, result.status, result.error || "Appointment not found.");
      res.status(201).json(result.body);
    } catch (error) { next(error); }
  });

  api.post("/businesses/:slug/bookings/:bookingId/changes/confirm", sameOrigin, async (req, res, next) => {
    try {
      const { slug, bookingId } = req.params;
      const token = req.body?.token;
      if (!isId(bookingId) || typeof token !== "string" || !ownerTokenShape.test(token)) {
        return message(res, 400, "A valid change confirmation is required.");
      }
      const session = sessionDigest(req);
      const result = await bookingTransaction(pool, async (db) => {
        const business = await loadBookingBusiness(db, slug);
        if (!business || !await permittedOwner(db, session, business)) return { status: 404 };
        // Revocation deletes the session and cascades to its intents. Lock them in that order.
        const { rowCount: sessionActive } = await db.query(
          "SELECT 1 FROM owner_sessions WHERE token_digest = $1 AND expires_at > clock_timestamp() FOR SHARE",
          [session]
        );
        if (!sessionActive) return { status: 404 };
        const { rows: [intent] } = await db.query(
          `SELECT token_digest, details, reason, expires_at, consumed_at FROM owner_booking_intents
           WHERE token_digest = $1 AND session_digest = $2 AND business_id = $3 AND booking_id = $4
           FOR UPDATE`,
          [ownerTokenDigest(token), session, business.id, bookingId]
        );
        if (!intent) return { status: 404 };
        if (intent.consumed_at) return { status: 200, body: { bookingId: Number(bookingId), action: intent.details.action } };

        let actor;
        const change = await commitBookingChange(db, { id: business.id, slug }, intent.details, clock, +intent.expires_at,
          async (lockedDb, lockedBusiness) => {
            actor = await permittedOwner(lockedDb, session, lockedBusiness, true);
            return Boolean(actor);
          });
        if (["unauthorized", "missing-business"].includes(change.kind)) return { status: 404 };
        if (change.kind !== "saved") return { status: 409 };
        const after = await getAppointmentById(db, change.business, bookingId);
        await db.query(
          `INSERT INTO owner_booking_audit
             (business_id, booking_id, actor_account_id, action, reason, before_state, after_state)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [business.id, bookingId, actor.account_id, intent.details.action, intent.reason,
            JSON.stringify(calendarSnapshot(change.previous)), JSON.stringify(calendarSnapshot(after))]
        );
        await db.query("UPDATE owner_booking_intents SET consumed_at = clock_timestamp() WHERE token_digest = $1",
          [intent.token_digest]);
        return { status: 200, body: { bookingId: Number(bookingId), action: intent.details.action } };
      });
      if (result.status === 404) return message(res, 404, "Appointment or confirmation not found.");
      if (result.status === 409) return message(res, 409, "The quote expired or the appointment or slot changed. Request a new preview.");
      res.json(result.body);
    } catch (error) { next(error); }
  });
}
