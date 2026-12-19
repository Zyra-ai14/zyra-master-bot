import express from "express";
import cors from "cors";
import { OpenAI } from "openai";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { expireOwnerAccess } from "./owner-access.js";
import { createOwnerIdentityProvider, expireOwnerIdentityAttempts } from "./owner-oidc.js";
import { ownerCalendar } from "./owner-calendar.js";
import { createBookingChat } from "./booking-chat.js";

export function createApp(options) {
  const app = express();
  app.disable("x-powered-by");
  const origins = options.allowedOrigins && new Set(options.allowedOrigins);
  app.use("/chat", (req, res, next) => {
    const origin = req.get("Origin");
    if (origins && origin && !origins.has(origin)) return res.status(403).json({ reply: "This website is not configured for this chat." });
    next();
  }, cors());
  app.use(express.json({ limit: "16kb" }));
  app.use(["/owner", "/public/owner"], (_req, res, next) => {
    if (!options.ownerDashboard) return res.sendStatus(404);
    res.set("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });
  if (options.ownerDashboard) app.use("/owner/api", ownerCalendar(options.pool, {
    bookingChanges: options.ownerBookingChanges, clock: options.clock,
    identityProvider: options.ownerIdentityProvider, loginCodes: options.ownerLoginCodes,
  }));
  const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
  app.use(express.static(publicDir));
  app.use("/public", express.static(publicDir));
  app.post("/chat", createBookingChat(options));
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 8000, maxRetries: 0 });
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 5000,
    statement_timeout: 12000,
    idle_in_transaction_session_timeout: 20000,
  });
  const interpret = async (input) => {
    const result = await client.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "Extract booking details explicitly supplied in the latest message. Return a JSON object with optional string fields name, phone, service, provider, date, time, notes. Omit missing fields. Use exact catalog names and 'any' for no provider preference. Preserve dates as written or use YYYY-MM-DD. For rescheduling extract the destination date/time only. Never copy fields from prior state or invent contact details. Only include notes when the customer explicitly supplies a special instruction or extra appointment detail. Copy it verbatim and omit dates, times, time zones, service, provider, name and phone from notes. No customer-facing text.",
        },
        { role: "user", content: JSON.stringify(input) },
      ],
    });
    return JSON.parse(result.choices[0].message.content);
  };
  const notify = process.env.BOOKING_API_URL && (async (booking) => {
    const response = await fetch(process.env.BOOKING_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(booking),
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("Booking notification failed");
  });
  const allowedOrigins = process.env.CHAT_ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean);
  const ownerDashboard = process.env.OWNER_DASHBOARD_ENABLED === "true";
  let ownerBookingChanges = false;
  if (ownerDashboard && process.env.OWNER_BOOKING_CHANGES_ENABLED === "true") {
    try {
      const { rows: [schema] } = await pool.query(
        `SELECT to_regclass('owner_booking_intents') IS NOT NULL
            AND to_regclass('owner_booking_audit') IS NOT NULL AS available`
      );
      ownerBookingChanges = schema.available;
    } catch {
      console.error("Could not verify the owner booking change schema.");
    }
    if (!ownerBookingChanges) console.error("Owner booking changes remain disabled.");
  }
  let ownerIdentityProvider;
  if (ownerDashboard && process.env.OWNER_OIDC_ENABLED === "true") {
    try {
      const { rows: [schema] } = await pool.query(
        `SELECT to_regclass('owner_identities') IS NOT NULL
            AND to_regclass('owner_oidc_attempts') IS NOT NULL
            AND EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_schema = current_schema() AND table_name = 'owner_sessions'
                          AND column_name = 'owner_identity_id') AS available`
      );
      if (schema.available) ownerIdentityProvider = createOwnerIdentityProvider(process.env);
    } catch {
      console.error("Could not configure managed owner sign-in.");
    }
    if (!ownerIdentityProvider) console.error("Managed owner sign-in remains disabled.");
  }
  const ownerLoginCodes = process.env.OWNER_LOGIN_CODES_ENABLED === undefined
    ? process.env.OWNER_OIDC_ENABLED !== "true"
    : process.env.OWNER_LOGIN_CODES_ENABLED === "true";
  createApp({ pool, interpret, notify, allowedOrigins, ownerDashboard, ownerBookingChanges,
    ownerIdentityProvider, ownerLoginCodes }).listen(process.env.PORT || 3000);
  setInterval(() => {
    pool.query(`WITH expired AS (
      SELECT business_slug, session_id FROM zyra_chat_sessions
      WHERE expires_at <= clock_timestamp() ORDER BY expires_at
      LIMIT 500 FOR UPDATE SKIP LOCKED
    ) DELETE FROM zyra_chat_sessions AS sessions USING expired
    WHERE sessions.business_slug = expired.business_slug AND sessions.session_id = expired.session_id`)
      .catch(() => console.error("Expired chat session cleanup failed."));
    if (ownerIdentityProvider) expireOwnerIdentityAttempts(pool).catch(() => console.error("Expired managed owner login cleanup failed."));
    if (ownerDashboard) expireOwnerAccess(pool).catch(() => console.error("Expired owner access cleanup failed."));
    if (ownerBookingChanges) {
      pool.query(`WITH expired AS (
        SELECT token_digest FROM owner_booking_intents WHERE expires_at <= clock_timestamp()
        ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM owner_booking_intents i USING expired WHERE i.token_digest = expired.token_digest`)
        .catch(() => console.error("Expired owner booking intent cleanup failed."));
    }
  }, 60000).unref();
}
