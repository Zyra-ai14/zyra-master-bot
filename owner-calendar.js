import { randomBytes } from "node:crypto";
import { ownerTokenDigest, ownerTokenShape } from "./owner-access.js";
import { registerOwnerIdentity } from "./owner-oidc.js";
import { Router } from "express";
import { registerOwnerBookingChanges } from "./owner-booking-changes.js";
import { validDate } from "./booking-calendar.js";
import { exportCalendarCsv } from "./calendar-export.js";
import { registerProviderDashboard } from "./provider-dashboard.js";
import { registerHumanFollowUp } from "./human-follow-up.js";
import { registerFrontDesk } from "./front-desk.js";
import { registerBusinessOnboarding } from "./business-onboarding.js";
import { registerCommunicationPreferences } from "./communication-preferences.js";
import { registerOwnerOverview } from "./owner-overview.js";
import { registerAttendance } from "./appointment-attendance.js";
import { registerCommunicationDashboard } from "./communication-dashboard.js";

const cookieName = "__Host-zyra-owner";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" };
const dayMs = 86400000;
const setSessionCookie = (res, token) => res.cookie(cookieName, token, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });

function sessionDigest(req) {
  const value = req.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  return ownerTokenShape.test(value || "") ? ownerTokenDigest(value) : null;
}

export function sameOrigin(req, res, next) {
  // Require the browser to identify this as a same-origin write.
  if (req.get("Sec-Fetch-Site") !== "same-origin") return res.sendStatus(403);
  next();
}

export function ownerCalendar(pool, {
  bookingChanges = false, providerSchedules = false, frontDesk = false, humanFollowUp = false, onboarding = false, communications = false, simulation = false, attendance = false, clock = Date.now, identityProvider, loginCodes = !identityProvider,
} = {}) {
  const api = Router();
  api.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  api.get("/auth/options", (_req, res) => res.json({ managed: Boolean(identityProvider), loginCodes }));
  if (identityProvider) registerOwnerIdentity(api, { pool, identityProvider, sameOrigin, setSessionCookie, onboarding });

  api.post("/session", sameOrigin, async (req, res, next) => {
    try {
      if (!loginCodes) return res.sendStatus(404);
      const code = req.body?.code;
      if (typeof code !== "string" || !ownerTokenShape.test(code)) return res.sendStatus(401);
      const token = randomBytes(32).toString("base64url");
      const { rowCount } = await pool.query(
        `WITH account AS MATERIALIZED (
           SELECT a.id FROM owner_accounts a JOIN owner_login_codes c ON c.account_id = a.id
           WHERE c.token_digest = $1 AND c.expires_at > clock_timestamp()
             AND (EXISTS (SELECT 1 FROM owner_memberships m WHERE m.account_id = a.id) OR
                  ($3::boolean AND coalesce((to_jsonb(a)->>'business_setup_slots')::int, 0) > 0))
           FOR UPDATE OF a
         ), consumed AS (
           DELETE FROM owner_login_codes c USING account a
           WHERE c.token_digest = $1 AND c.account_id = a.id AND c.expires_at > clock_timestamp()
           RETURNING c.account_id
         ) INSERT INTO owner_sessions (token_digest, account_id, expires_at)
           SELECT $2, account_id, now() + interval '8 hours' FROM consumed`,
        [ownerTokenDigest(code), ownerTokenDigest(token), onboarding]
      );
      if (!rowCount) return res.sendStatus(401);
      setSessionCookie(res, token).sendStatus(204);
    } catch (error) { next(error); }
  });

  api.delete("/session", sameOrigin, async (req, res, next) => {
    try {
      await pool.query("DELETE FROM owner_sessions WHERE token_digest = $1", [sessionDigest(req)]);
      res.clearCookie(cookieName, cookieOptions).sendStatus(204);
    } catch (error) { next(error); }
  });

  api.use(async (req, res, next) => {
    try {
      const token = sessionDigest(req);
      if (!token) return res.sendStatus(401);
      const { rows: [session] } = await pool.query(
        "SELECT account_id FROM owner_sessions WHERE token_digest = $1 AND expires_at > now()",
        [token]
      );
      if (!session) return res.sendStatus(401);
      req.ownerAccountId = session.account_id;
      next();
    } catch (error) { next(error); }
  });

  api.get("/businesses", async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT b.slug, b.name, b.timezone, m.role,
           m.role = 'owner' OR ($2::boolean AND coalesce((to_jsonb(m)->>'can_view_customer_contact')::boolean, false)) AS contact_access
         FROM owner_memberships m JOIN businesses b ON b.id = m.business_id
         WHERE m.account_id = $1 ORDER BY b.name, b.slug`,
        [req.ownerAccountId, providerSchedules]
      );
      res.json({
        businesses: providerSchedules ? rows : rows.map(({ contact_access, ...business }) => business),
        ...(providerSchedules ? { providerSchedules } : {}),
        ...(frontDesk ? { frontDesk } : {}),
        ...(humanFollowUp ? { humanFollowUp } : {}),
        ...(onboarding ? { onboarding } : {}),
        ...(communications ? { communications } : {}),
        ...(simulation ? { simulation } : {}),
      });
    } catch (error) { next(error); }
  });

  registerOwnerOverview(api, { pool, sessionDigest, clock, attendance });

  api.get("/businesses/:slug/calendar", async (req, res, next) => {
    try {
      const { start, end, provider, cancelled, format } = req.query;
      if (!validDate(start) || !validDate(end) || start.startsWith("0000") || end.startsWith("0000") ||
          (provider !== undefined && (typeof provider !== "string" || !/^[1-9][0-9]{0,9}$/.test(provider))) ||
          ![undefined, "true", "false"].includes(cancelled) || ![undefined, "csv"].includes(format)) return res.sendStatus(400);

      const days = (Date.parse(end) - Date.parse(start)) / dayMs;
      if (days < 1 || days > 31) return res.sendStatus(400);

      const { rows: [calendar] } = await pool.query(
        `WITH tenant AS (
           SELECT b.id, b.name, b.timezone, b.locale, m.role, m.account_id
           FROM businesses b JOIN owner_memberships m ON m.business_id = b.id
           JOIN owner_sessions s ON s.account_id = m.account_id
           WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND b.slug = $2
             AND (NOT $8::boolean OR m.role = 'owner')
         )
         SELECT t.name, t.timezone, t.locale, ($7::boolean AND t.role = 'owner') AS allow_changes,
           coalesce((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'active', p.is_active)
                                    ORDER BY p.name, p.id)
                     FROM providers p WHERE p.business_id = t.id), '[]'::jsonb) AS providers,
           coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.starts_at, a.local_date, a.local_time, a.id)
             FROM (
               SELECT b.id, b.service, b.status, b.provider_id, p.name AS provider,
                 b.date::text AS local_date, b.time::text AS local_time, b.booking_timezone AS original_timezone,
                 b.booking_starts_at AS starts_at, b.booking_ends_at AS ends_at,
                 b.booking_duration_minutes AS duration_minutes, b.booking_price_cents AS price_cents,
                 b.booking_price_currency AS currency
                 ${attendance ? `, CASE WHEN lower(trim(coalesce(b.status::text,'booked'))) IN ('cancelled','canceled')
                     THEN 'cancelled' ELSE b.attendance_state END AS attendance_state,
                   (t.role='owner' OR EXISTS (SELECT 1 FROM provider_schedule_grants g
                    WHERE g.business_id=t.id AND g.account_id=t.account_id AND g.provider_id=b.provider_id
                      AND g.manage_attendance)) AS attendance_allowed` : ""}
               FROM bookings b LEFT JOIN providers p ON p.id = b.provider_id AND p.business_id = b.business_id
               WHERE b.business_id = t.id AND ($5::text IS NULL OR p.id::text = $5)
                 AND ($6::boolean OR lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled', 'canceled'))
                 AND (
                   (b.booking_starts_at < ($4::text::date::timestamp AT TIME ZONE t.timezone)
                    AND b.booking_ends_at > ($3::text::date::timestamp AT TIME ZONE t.timezone))
                   OR (b.booking_starts_at IS NULL AND b.date::text >= $3::text AND b.date::text < $4::text)
                 )
               ORDER BY b.booking_starts_at, b.date, b.time, b.id LIMIT 1001
             ) a), '[]'::jsonb) AS bookings
         FROM tenant t`,
        [sessionDigest(req), req.params.slug, start, end, provider ?? null, cancelled === "true", bookingChanges, format === "csv"]
      );
      if (!calendar) return res.sendStatus(404);
      if (calendar.bookings.length > 1000) return res.status(422).json({ error: "Choose a shorter range or a provider." });
      if (format === "csv") {
        res.set("X-Content-Type-Options", "nosniff");
        return res.attachment(`zyra-calendar-${start}.csv`).type("text/csv").send(exportCalendarCsv(calendar));
      }
      res.json(calendar);
    } catch (error) { next(error); }
  });

  api.get("/businesses/:slug/bookings/:bookingId/contact", async (req, res, next) => {
    try {
      const { slug, bookingId } = req.params;
      if (!/^[1-9][0-9]{0,9}$/.test(bookingId) || Number(bookingId) > 2147483647) return res.sendStatus(400);
      const { rows: [contact] } = await pool.query(
        `SELECT c.name, c.phone
         FROM owner_sessions s
         JOIN owner_memberships m ON m.account_id = s.account_id AND
           (m.role = 'owner' OR ($4::boolean AND coalesce((to_jsonb(m)->>'can_view_customer_contact')::boolean, false)))
         JOIN businesses t ON t.id = m.business_id
         JOIN bookings b ON b.business_id = t.id AND b.id = $3
         LEFT JOIN clients c ON c.id = b.client_id AND c.business_id = t.id
         WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND t.slug = $2`,
        [sessionDigest(req), slug, bookingId, providerSchedules]
      );
      if (!contact) return res.sendStatus(404);
      res.json(contact);
    } catch (error) { next(error); }
  });

  if (simulation) registerCommunicationDashboard(api, { pool, sessionDigest, clock });
  if (attendance) registerAttendance(api, { pool, sessionDigest, clock });
  if (communications) registerCommunicationPreferences(api, { pool, sessionDigest });
  if (onboarding) registerBusinessOnboarding(api, { pool, sessionDigest });
  if (humanFollowUp) registerHumanFollowUp(api, { pool, sessionDigest });
  if (frontDesk) registerFrontDesk(api, { pool, sessionDigest });
  if (providerSchedules) registerProviderDashboard(api, { pool, sessionDigest, clock, attendance });

  if (bookingChanges) {
    api.get("/businesses/:slug/bookings/:bookingId/history", async (req, res, next) => {
      try {
        const { slug, bookingId } = req.params;
        if (!/^[1-9][0-9]{0,9}$/.test(bookingId) || Number(bookingId) > 2147483647) return res.sendStatus(400);
        const { rows: [result] } = await pool.query(
          `SELECT coalesce((SELECT jsonb_agg((to_jsonb(change) - 'id') ORDER BY change.id DESC)
             FROM (SELECT a.id, a.action, a.reason, a.occurred_at
                   FROM owner_booking_audit a
                   WHERE a.business_id = b.business_id AND a.booking_id = b.id
                   ORDER BY a.id DESC LIMIT 20) change), '[]'::jsonb) AS changes
           FROM owner_sessions s
           JOIN owner_memberships m ON m.account_id = s.account_id AND m.role = 'owner'
           JOIN businesses t ON t.id = m.business_id
           JOIN bookings b ON b.business_id = t.id AND b.id = $3
           WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND t.slug = $2`,
          [sessionDigest(req), slug, bookingId]
        );
        if (!result) return res.sendStatus(404);
        res.json(result);
      } catch (error) { next(error); }
    });
    registerOwnerBookingChanges(api, { pool, sameOrigin, sessionDigest, clock });
  }

  api.use((error, _req, res, _next) => {
    console.error("Owner calendar request failed", /^[A-Z0-9]{5}$/.test(error?.code ?? "") ? error.code : "internal");
    res.sendStatus(500);
  });
  return api;
}
