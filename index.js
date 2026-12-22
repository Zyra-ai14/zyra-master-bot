import express from "express";
import { expireHumanFollowUps } from "./human-follow-up.js";
import { pruneCommunicationHistory, runCommunicationBatch } from "./communication-engine.js";
import cors from "cors";
import { OpenAI } from "openai";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { expireOwnerAccess } from "./owner-access.js";
import { createOwnerIdentityProvider, expireOwnerIdentityAttempts } from "./owner-oidc.js";
import { ownerCalendar, sameOrigin } from "./owner-calendar.js";
import { createBookingChat } from "./booking-chat.js";
import { databaseConnectionOptions, observeDatabasePool } from "./database-connection.js";
import { stagingTesterAccess } from "./staging-tester-access.js";
import { requirePublicLaunchControls, requireRestrictedRuntime } from "./public-launch-controls.js";
import { ChatQuotaExceeded, chatAdmissionLimits, takeChatAdmission, takeModelAdmission } from "./chat-admission.js";

export function createApp(options) {
  const app = express();
  app.disable("x-powered-by");
  if (options.testerAccess) app.use(options.testerAccess);
  const origins = options.allowedOrigins && new Set(options.allowedOrigins);
  app.use("/chat", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (origins) res.vary("Origin");
    const origin = req.get("Origin");
    if (origins && origin && !origins.has(origin)) return res.status(403).json({ reply: "This website is not configured for this chat." });
    next();
  }, cors({ origin: origins ? true : "*" }));
  app.use(["/owner", "/public/owner"], (_req, res, next) => {
    if (!options.ownerDashboard) return res.sendStatus(404);
    res.set("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });
  const json = express.json({ limit: "16kb" });
  if (options.ownerDashboard) app.use("/owner/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return sameOrigin(req, res, next);
    next();
  }, json, ownerCalendar(options.pool, {
    bookingChanges: options.ownerBookingChanges, providerSchedules: options.providerSchedules, frontDesk: options.frontDesk, humanFollowUp: options.humanFollowUp, onboarding: options.onboarding, communications: options.communications, simulation: options.simulation, attendance: options.attendance, clock: options.clock,
    identityProvider: options.ownerIdentityProvider, loginCodes: options.ownerLoginCodes,
  }));
  const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
  const staticOptions = options.testerAccess ? { cacheControl: false } : undefined;
  app.use(express.static(publicDir, staticOptions));
  app.use("/public", express.static(publicDir, staticOptions));
  let pendingChatAdmissions = 0;
  app.post("/chat", async (_req, res, next) => {
    if (!options.admitChat) return next();
    if (pendingChatAdmissions >= 8) {
      return res.set("Retry-After", "2").status(429).json({ reply: "The chat is busy. Please try again shortly." });
    }
    pendingChatAdmissions++;
    try {
      if (!await options.admitChat()) {
        return res.set("Retry-After", "60").status(429).json({ reply: "The chat is busy. Please try again shortly." });
      }
    } catch {
      return res.status(503).json({ reply: "The chat is temporarily unavailable. Please try again shortly." });
    } finally {
      pendingChatAdmissions--;
    }
    next();
  }, json, createBookingChat(options));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const messages = {
      400: "The request body is invalid.",
      413: "The request body is too large.",
      415: "The request body format is unsupported.",
      500: "Something went wrong. Please try again.",
    };
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    if (status === 500) console.error("HTTP request failed.");
    const field = /^\/chat\/?$/i.test(req.path) ? "reply" : "error";
    res.set("Cache-Control", "no-store").status(status).json({ [field]: messages[status] });
  });
  return app;
}

export async function expireRuntimeData(pool, {
  quotaPool, tenantModel = false, ownerDashboard, ownerBookingChanges, humanFollowUp, ownerIdentityProvider,
} = {}) {
  const batches = [
    [pool.query(`WITH expired AS (
      SELECT business_slug, session_id FROM zyra_chat_sessions
      WHERE expires_at <= clock_timestamp() ORDER BY expires_at
      LIMIT 500 FOR UPDATE SKIP LOCKED
    ) DELETE FROM zyra_chat_sessions AS sessions USING expired
    WHERE sessions.business_slug = expired.business_slug AND sessions.session_id = expired.session_id`),
    "Expired chat session cleanup failed."],
  ];
  if (quotaPool) batches.push([
    quotaPool.query("DELETE FROM public.zyra_chat_admission WHERE starts_at < now() - interval '2 days'"),
    "Expired chat admission cleanup failed.",
  ]);
  if (tenantModel && quotaPool) batches.push([
    quotaPool.query("DELETE FROM public.zyra_chat_tenant_model_admission WHERE starts_at < now() - interval '2 days'"),
    "Expired tenant model admission cleanup failed.",
  ]);
  if (ownerIdentityProvider) batches.push([expireOwnerIdentityAttempts(pool), "Expired managed owner login cleanup failed."]);
  if (humanFollowUp) batches.push([expireHumanFollowUps(pool), "Expired follow-up cleanup failed."]);
  if (ownerDashboard) batches.push([expireOwnerAccess(pool), "Expired owner access cleanup failed."]);
  if (ownerBookingChanges) batches.push([
    pool.query(`WITH expired AS (
      SELECT token_digest FROM owner_booking_intents WHERE expires_at <= clock_timestamp()
      ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
    ) DELETE FROM owner_booking_intents i USING expired WHERE i.token_digest = expired.token_digest`),
    "Expired owner booking intent cleanup failed.",
  ]);
  await Promise.all(batches.map(([work, message]) => work.catch(() => console.error(message))));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const testerAccess = stagingTesterAccess(process.env);
  const database = databaseConnectionOptions(process.env);
  const limits = chatAdmissionLimits(process.env);
  const allowedOrigins = process.env.CHAT_ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean);
  const publicLaunch = requirePublicLaunchControls(process.env, { limits, allowedOrigins });
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 8000, maxRetries: 0 });
  const pool = new pg.Pool({
    ...database,
    connectionTimeoutMillis: 5000,
    statement_timeout: 12000,
    idle_in_transaction_session_timeout: 20000,
  });
  observeDatabasePool(pool, "application");
  if (process.env.DATABASE_SSL === "verify-full") {
    try { await pool.query("SELECT 1"); }
    catch (error) {
      const safeCode = /^[A-Z0-9_]+$/.test(error?.code ?? "") ? error.code : "connection_error";
      throw new Error("Verified PostgreSQL connection failed (" + safeCode + ")");
    }
  }
  if (publicLaunch) await requireRestrictedRuntime(pool);
  // Model interpretation holds a chat transaction open. Keep quota writes independent of that pool.
  const quotaPool = limits && new pg.Pool({
    ...database, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 3000,
  });
  if (quotaPool) {
    observeDatabasePool(quotaPool, "chat admission");
    try { await quotaPool.query("SELECT bucket, starts_at, used FROM public.zyra_chat_admission LIMIT 0"); }
    catch { throw new Error("Chat admission storage is unavailable"); }
    if (limits.tenantModel !== undefined) {
      try { await quotaPool.query("SELECT starts_at, business_id, used FROM public.zyra_chat_tenant_model_admission LIMIT 0"); }
      catch { throw new Error("Tenant model admission storage is unavailable"); }
    }
  }
  const admitChat = limits && (() => takeChatAdmission(quotaPool, "requests", limits.requests));
  const interpret = async (input, businessId) => {
    const content = JSON.stringify(input);
    if (limits && Buffer.byteLength(content) > 16384) throw new Error("Model input exceeds the configured safety bound");
    if (limits && !await takeModelAdmission(quotaPool, limits, businessId)) throw new ChatQuotaExceeded();
    const result = await client.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      ...(limits ? { max_completion_tokens: 384 } : {}),
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "Extract booking details explicitly supplied in the latest message. Return a JSON object with optional string fields name, service, provider, date, time, notes. Omit missing fields. Use exact catalog names and 'any' for no provider preference. Preserve dates as written or use YYYY-MM-DD. For rescheduling extract the destination date/time only. Never copy fields from prior state or invent contact details. Only include notes when the customer explicitly supplies a special instruction or extra appointment detail. Copy it verbatim and omit dates, times, time zones, service, provider, name and phone from notes. No customer-facing text.",
        },
        { role: "user", content },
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
  let providerSchedules = false;
  if (ownerDashboard && process.env.PROVIDER_SCHEDULES_ENABLED === "true") {
    try {
      await pool.query(`SELECT p.availability, m.can_search_customers, m.can_view_customer_contact, g.provider_id
                        FROM providers p, owner_memberships m, provider_schedule_grants g LIMIT 0`);
      providerSchedules = true;
    } catch {
      console.error("Could not verify the provider availability schema. Provider tools remain disabled.");
    }
  }
  let frontDesk = false;
  if (process.env.FRONT_DESK_KNOWLEDGE_ENABLED === "true") {
    try {
      await pool.query("SELECT business_id, enabled, faqs, public_email, public_phone, version FROM business_front_desk LIMIT 0");
      frontDesk = true;
    } catch {
      console.error("Could not verify the front desk knowledge schema. Knowledge remains disabled.");
    }
  }
  let humanFollowUp = false;
  if (ownerDashboard && frontDesk && process.env.HUMAN_FOLLOW_UP_ENABLED === "true") {
    try {
      await pool.query("SELECT f.accept_follow_up,h.expires_at FROM business_front_desk f,human_follow_up_requests h LIMIT 0");
      humanFollowUp = true;
    } catch { console.error("Follow-up inbox is disabled because its schema is unavailable."); }
  }
  let onboarding = false;
  if (ownerDashboard && providerSchedules && frontDesk && process.env.BUSINESS_ONBOARDING_ENABLED === "true") {
    try {
      await pool.query(`SELECT b.assistant_active,b.setup_version,b.setup_activated_at,b.brand_accent,b.closure_dates,
                               s.aliases,a.business_setup_slots FROM businesses b, services s, owner_accounts a LIMIT 0`);
      onboarding = true;
    } catch { console.error("Could not verify the onboarding schema. Business setup remains disabled."); }
  }
  let communications = false;
  if (ownerDashboard && providerSchedules && process.env.COMMUNICATION_PREFERENCES_ENABLED === "true") {
    try {
      await pool.query("SELECT business_id, client_id, decision FROM customer_communication_events LIMIT 0");
      communications = true;
    } catch { console.error("Could not verify the communication preference schema. Preference tools remain disabled."); }
  }
  let simulation = false;
  if (communications && process.env.COMMUNICATION_SIMULATION_ENABLED === "true" &&
      (!process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT_NAME === "staging")) {
    try {
      await pool.query(`SELECT s.version,j.state,a.result,c.queued_count
                        FROM business_communication_settings s, communication_jobs j, communication_attempts a,
                             communication_campaign_requests c LIMIT 0`);
      simulation = true;
    } catch { console.error("Communication simulation is disabled because its schema is unavailable."); }
  }
  let attendance = false;
  if (ownerDashboard && providerSchedules && process.env.APPOINTMENT_ATTENDANCE_ENABLED === "true") {
    try {
      await pool.query(`SELECT b.attendance_state,b.attendance_version,b.attendance_changed_at,g.manage_attendance,h.id
                        FROM bookings b, provider_schedule_grants g, appointment_attendance_audit h LIMIT 0`);
      attendance = true;
    } catch { console.error("Attendance management is disabled because its schema is unavailable."); }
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
  const ownerLoginCodes = !process.env.OWNER_OIDC_PROFILE &&
    (process.env.OWNER_LOGIN_CODES_ENABLED === undefined
      ? process.env.OWNER_OIDC_ENABLED !== "true"
      : process.env.OWNER_LOGIN_CODES_ENABLED === "true");
  if (publicLaunch && ownerDashboard && (!ownerIdentityProvider || ownerLoginCodes)) {
    throw new Error("Public owner access requires managed sign-in with bootstrap codes disabled");
  }
  createApp({ pool, interpret, notify, admitChat, allowedOrigins, ownerDashboard, ownerBookingChanges,
    providerSchedules, frontDesk, humanFollowUp, onboarding, communications, simulation, attendance, ownerIdentityProvider, ownerLoginCodes, testerAccess }).listen(process.env.PORT || 3000);
  if (simulation) {
    let running = false;
    setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await runCommunicationBatch(pool);
        await pruneCommunicationHistory(pool);
      } catch { console.error("Communication simulation run failed."); }
      finally { running = false; }
    }, 15000).unref();
  }
  setInterval(() => {
    void expireRuntimeData(pool, {
      quotaPool, tenantModel: limits?.tenantModel !== undefined, ownerDashboard, ownerBookingChanges, humanFollowUp, ownerIdentityProvider,
    });
  }, 60000).unref();
}
