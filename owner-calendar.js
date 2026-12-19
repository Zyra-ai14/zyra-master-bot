import { randomBytes } from "node:crypto";
import { ownerTokenDigest, ownerTokenShape } from "./owner-access.js";
import { registerOwnerIdentity } from "./owner-oidc.js";
import { Router } from "express";
import { registerOwnerBookingChanges } from "./owner-booking-changes.js";
import { validDate } from "./booking-calendar.js";

const cookieName = "__Host-zyra-owner";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" };
const dayMs = 86400000;
const setSessionCookie = (res, token) => res.cookie(cookieName, token, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });

function sessionDigest(req) {
  const value = req.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  return ownerTokenShape.test(value || "") ? ownerTokenDigest(value) : null;
}

function sameOrigin(req, res, next) {
  // Require the browser to identify this as a same-origin write.
  if (req.get("Sec-Fetch-Site") !== "same-origin") return res.sendStatus(403);
  next();
}

export function ownerCalendar(pool, {
  bookingChanges = false, clock = Date.now, identityProvider, loginCodes = !identityProvider,
} = {}) {
  const api = Router();
  api.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  api.get("/auth/options", (_req, res) => res.json({ managed: Boolean(identityProvider), loginCodes }));
  if (identityProvider) registerOwnerIdentity(api, { pool, identityProvider, sameOrigin, setSessionCookie });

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
             AND EXISTS (SELECT 1 FROM owner_memberships m WHERE m.account_id = a.id)
           FOR UPDATE OF a
         ), consumed AS (
           DELETE FROM owner_login_codes c USING account a
           WHERE c.token_digest = $1 AND c.account_id = a.id AND c.expires_at > clock_timestamp()
           RETURNING c.account_id
         ) INSERT INTO owner_sessions (token_digest, account_id, expires_at)
           SELECT $2, account_id, now() + interval '8 hours' FROM consumed`,
        [ownerTokenDigest(code), ownerTokenDigest(token)]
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
        `SELECT b.slug, b.name, b.timezone, m.role
         FROM owner_memberships m JOIN businesses b ON b.id = m.business_id
         WHERE m.account_id = $1 ORDER BY b.name, b.slug`,
        [req.ownerAccountId]
      );
      res.json({ businesses: rows });
    } catch (error) { next(error); }
  });

  api.get("/businesses/:slug/calendar", async (req, res, next) => {
    try {
      const { start, end, provider, cancelled } = req.query;
      if (!validDate(start) || !validDate(end) || start.startsWith("0000") || end.startsWith("0000") ||
          (provider !== undefined && (typeof provider !== "string" || !/^[1-9][0-9]{0,9}$/.test(provider))) ||
          ![undefined, "true", "false"].includes(cancelled)) return res.sendStatus(400);

      const days = (Date.parse(end) - Date.parse(start)) / dayMs;
      if (days < 1 || days > 31) return res.sendStatus(400);

      const { rows: [calendar] } = await pool.query(
        `WITH tenant AS (
           SELECT b.id, b.name, b.timezone, b.locale, m.role
           FROM businesses b JOIN owner_memberships m ON m.business_id = b.id
           WHERE m.account_id = $1 AND b.slug = $2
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
        [req.ownerAccountId, req.params.slug, start, end, provider ?? null, cancelled === "true", bookingChanges]
      );
      if (!calendar) return res.sendStatus(404);
      if (calendar.bookings.length > 1000) return res.status(422).json({ error: "Choose a shorter range or a provider." });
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
         JOIN owner_memberships m ON m.account_id = s.account_id AND m.role = 'owner'
         JOIN businesses t ON t.id = m.business_id
         JOIN bookings b ON b.business_id = t.id AND b.id = $3
         LEFT JOIN clients c ON c.id = b.client_id AND c.business_id = t.id
         WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND t.slug = $2`,
        [sessionDigest(req), slug, bookingId]
      );
      if (!contact) return res.sendStatus(404);
      res.json(contact);
    } catch (error) { next(error); }
  });

  if (bookingChanges) registerOwnerBookingChanges(api, { pool, sameOrigin, sessionDigest, clock });

  api.use((error, _req, res, _next) => {
    console.error("Owner calendar request failed", error?.code || "internal");
    res.sendStatus(500);
  });
  return api;
}
