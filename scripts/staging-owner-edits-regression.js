import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseConnectionOptions } from "../database-connection.js";
import { ownerTokenDigest } from "../owner-access.js";

const tenant = "zyra-staging-booking-audit";
const provider = "Alex Fixture";
const service = "Synthetic Consultation";
const reason = "schedule_correction";
const sameOrigin = { "Sec-Fetch-Site": "same-origin" };

function check(condition, text) {
  if (!condition) throw new Error(text, { cause: "regression" });
}

function upcomingWednesday(now) {
  const date = new Date(now + 7 * 86400000);
  date.setUTCDate(date.getUTCDate() + (3 - date.getUTCDay() + 7) % 7);
  return date.toISOString().slice(0, 10);
}

export async function runOwnerEditsRegression({ pool, port, report = console.log, clock = Date.now, testerAuthorization }) {
  const base = `http://127.0.0.1:${port}`;
  const date = upcomingWednesday(clock());
  const initialTime = "09:30";
  const contestedTime = "11:00";
  const fallbackTime = "14:00";
  const credentials = [];
  const chatSessions = [];
  const runner = await pool.connect();
  let fixture;
  let customers = [];
  let owner;
  let acquired = false;
  let testError;
  const failures = [];

  const request = async (path, body, identity, origin = "same-origin") => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": origin,
      ...(identity ? { Cookie: identity.cookie } : {}),
      ...(testerAuthorization ? { Authorization: testerAuthorization } : {}) },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const editPath = (id) => `/owner/api/businesses/${tenant}/bookings/${id}/changes`;

  async function signIn(id, role, label) {
    const code = randomBytes(32).toString("base64url");
    const credential = { code: ownerTokenDigest(code) };
    credentials.push(credential);
    const { rowCount } = await pool.query(
      `INSERT INTO owner_login_codes (token_digest, account_id, expires_at)
       SELECT $1, a.id, clock_timestamp() + interval '2 minutes'
       FROM owner_accounts a JOIN owner_memberships m ON m.account_id = a.id
       JOIN businesses b ON b.id = m.business_id
       WHERE a.id = $2 AND a.label = $3 AND m.role = $4 AND b.slug = $5
         AND NOT EXISTS (SELECT 1 FROM owner_memberships x WHERE x.account_id = a.id AND x.business_id <> b.id)`,
      [credential.code, id, label, role, tenant]
    );
    check(rowCount === 1, `Unexpected ${role} pilot membership.`);
    const result = await request("/owner/api/session", { code });
    const token = /^__Host-zyra-owner=([A-Za-z0-9_-]{43})(?:;|$)/.exec(result.headers.get("set-cookie") || "")?.[1];
    if (token) {
      credential.cookie = "__Host-zyra-owner=" + token;
      credential.session = ownerTokenDigest(token);
    }
    check(result.status === 204 && token, `${role} sign-in failed (HTTP ${result.status}).`);
    return credential;
  }

  async function quoteChat(customer, time) {
    const sessionId = randomUUID();
    chatSessions.push(sessionId);
    const text = `book; service=${service}; provider=${provider}; date=${date}; time=${time}; name=${customer.name}; phone=${customer.phone}`;
    const response = await request("/chat", { businessSlug: tenant, sessionId, message: text });
    check(response.ok, `Chat quote failed (HTTP ${response.status}).`);
    const { confirmationToken } = await response.json();
    const { rows: [session] } = await pool.query(
      `SELECT state->'pending'->'details' AS detail FROM zyra_chat_sessions
       WHERE business_slug = $1 AND session_id = $2`, [tenant, sessionId]
    );
    const detail = session?.detail;
    check(confirmationToken && detail?.action === "book" && detail.date === date && detail.time === time &&
      detail.providerId === fixture.provider_id && detail.service === service && detail.name === customer.name &&
      detail.phone === customer.phone, "Chat returned an unexpected quote. No confirmation was sent.");
    return () => request("/chat", { businessSlug: tenant, sessionId, message: "confirm", confirmationToken });
  }

  async function bookings() {
    if (!fixture || customers.length !== 2) return [];
    const [first, second] = customers;
    return (await pool.query(
      `SELECT b.id, b.time::text AS time, b.date::text AS date, b.status, b.provider_id,
              b.booking_starts_at, b.booking_ends_at, c.phone
       FROM bookings b JOIN clients c ON c.id = b.client_id AND c.business_id = b.business_id
       WHERE b.business_id = $1 AND (c.name, c.phone) IN (($2, $3), ($4, $5)) ORDER BY b.id`,
      [fixture.business_id, first.name, first.phone, second.name, second.phone]
    )).rows;
  }

  async function preview(id, action, time) {
    const response = await request(editPath(id), { action, reason, date, time }, owner);
    check(response.status === 201, `Owner ${action} preview failed (HTTP ${response.status}).`);
    const { token, proposed } = await response.json();
    check(token && (action === "cancel" || (proposed?.date === date && proposed.time === time &&
      proposed.duration === 45 && proposed.timezone === "America/New_York")), "Unexpected owner preview.");
    return token;
  }
  const confirm = (id, token, identity = owner) => request(editPath(id) + "/confirm", { token }, identity);

  try {
    const { rows: [lock] } = await runner.query("SELECT pg_try_advisory_lock(924885019) AS acquired");
    acquired = lock.acquired;
    check(acquired, "Another staging edit regression is running.");
    const { rows } = await pool.query(
      `SELECT b.id AS business_id, p.id AS provider_id
       FROM businesses b JOIN providers p ON p.business_id = b.id
       JOIN provider_services ps ON ps.provider_id = p.id JOIN services s ON s.id = ps.service_id AND s.business_id = b.id
       WHERE b.slug = $1 AND b.timezone = 'America/New_York' AND b.booking_currency = 'USD'
         AND p.name = $2 AND p.is_active AND s.name = $3 AND s.is_active
         AND s.duration_minutes = 45 AND s.price_cents = 5900`, [tenant, provider, service]
    );
    check(rows.length === 1, "Expected synthetic provider and service were not found.");
    [fixture] = rows;
    const { rowCount: blocked } = await pool.query(
      `SELECT 1 FROM bookings WHERE business_id = $1 AND (provider_id = $2 OR provider_id IS NULL)
         AND lower(trim(coalesce(status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
         AND (booking_starts_at IS NULL OR
              (booking_starts_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/New_York')
               AND booking_ends_at > ($3::date::timestamp AT TIME ZONE 'America/New_York')))
       LIMIT 1`, [fixture.business_id, fixture.provider_id, date]
    );
    check(!blocked, "The selected synthetic calendar day is not empty.");
    const { rows: phones } = await pool.query(
      `SELECT '20255501' || lpad(n::text, 2, '0') AS phone FROM generate_series(0, 99) n
       WHERE NOT EXISTS (SELECT 1 FROM clients c WHERE c.business_id = $1
         AND regexp_replace(c.phone, '[^0-9]', '', 'g') = '20255501' || lpad(n::text, 2, '0'))
       ORDER BY n LIMIT 2`, [fixture.business_id]
    );
    check(phones.length === 2, "No unused synthetic phone numbers are available.");
    const suffix = randomBytes(3).toString("hex").toUpperCase().replace(/[0-9]/g, (digit) => String.fromCharCode(71 + Number(digit)));
    customers = phones.map(({ phone }, index) => ({ phone, name: `Calendar ${index ? "Chat" : "Owner"} Fixture ${suffix}` }));
    owner = await signIn(1, "owner", "Staging Calendar Owner");
    const staff = await signIn(2, "staff", "Staging Calendar Staff");

    const create = await quoteChat(customers[0], initialTime);
    check((await bookings()).length === 0, "A quote created a booking before confirmation.");
    check((await create()).ok, "Creating the synthetic booking failed.");
    const [original] = await bookings();
    check(original?.status === "booked" && original.time === initialTime && original.date === date &&
      original.provider_id === fixture.provider_id, "The synthetic booking did not match its quote.");

    const cancellation = { action: "cancel", reason };
    const path = editPath(original.id);
    check((await request(path, cancellation)).status === 401, "Anonymous owner edit was accessible.");
    check((await request(path, cancellation, owner, "cross-site")).status === 403, "Cross-site owner edit was accessible.");
    check((await request(path, cancellation, staff)).status === 404, "Staff could preview a change.");
    check((await request(path.replace(tenant, "zyra-test-salon"), cancellation, owner)).status === 404,
      "An ungranted business accepted a change preview.");
    const staleCancel = await preview(original.id, "cancel");
    const move = await preview(original.id, "reschedule", contestedTime);
    check((await confirm(original.id, move, staff)).status === 404, "Staff could confirm an owner change.");
    check((await bookings())[0].time === initialTime, "A preview changed the booking.");
    report("PASS anonymous, cross-site, staff and cross-tenant edit denial, and preview-only behavior");

    const competing = await quoteChat(customers[1], contestedTime);
    const [ownerResult, chatResult] = await Promise.all([confirm(original.id, move), competing()]);
    check(chatResult.status === 200 && [200, 409].includes(ownerResult.status), "Unexpected contention response.");
    const ownerWon = ownerResult.status === 200;
    const raceRows = await bookings();
    const winners = raceRows.filter((row) => row.date === date && row.time === contestedTime && row.status === "booked");
    check(winners.length === 1 && (winners[0].id === original.id) === ownerWon &&
      raceRows.length === (ownerWon ? 1 : 2), "The chat and owner race did not produce exactly one winner.");
    report("PASS concurrent chat booking and owner reschedule produced one winner");

    const successful = ownerWon ? move : await preview(original.id, "reschedule", fallbackTime);
    if (!ownerWon) check((await confirm(original.id, successful)).status === 200, "Fallback reschedule failed.");
    check((await confirm(original.id, successful)).status === 200, "Replaying the successful confirmation failed.");
    check((await confirm(original.id, staleCancel)).status === 409, "A stale cancellation was accepted.");
    const movedTime = ownerWon ? contestedTime : fallbackTime;
    const moved = (await bookings()).find(({ id }) => id === original.id);
    check(moved?.time === movedTime && moved.date === date && moved.status === "booked", "Original booking did not move in place.");
    const cancel = await preview(original.id, "cancel");
    check((await bookings()).find(({ id }) => id === original.id)?.status === "booked",
      "Cancellation preview changed the booking.");
    check((await confirm(original.id, cancel)).status === 200 && (await confirm(original.id, cancel)).status === 200,
      "Owner cancellation or retry failed.");
    const { rows: audit } = await pool.query(
      `SELECT actor_account_id, action, reason, before_state, after_state FROM owner_booking_audit
       WHERE business_id = $1 AND booking_id = $2 ORDER BY id`, [fixture.business_id, original.id]
    );
    check(audit.length === 2 && audit.every((row) => String(row.actor_account_id) === "1" && row.reason === reason &&
      !("client_id" in row.before_state) && !("phone" in row.after_state)) &&
      audit[0].action === "reschedule" && audit[0].before_state.local_time === initialTime &&
      audit[0].after_state.local_time === movedTime && audit[1].action === "cancel" &&
      audit[1].before_state.status === "booked" && audit[1].after_state.status === "cancelled",
    "The two audit records did not match the owner changes.");
    check((await bookings()).find(({ id }) => id === original.id)?.status === "cancelled", "Original row is not cancelled.");
    await quoteChat(customers[0], movedTime);
    report("PASS reschedule identity, stale-preview rejection, idempotent confirmation, cancellation, slot release and audit records");
  } catch (error) {
    testError = error;
  } finally {
    if (owner) {
      try {
        for (const row of await bookings()) {
          if (row.status !== "booked") continue;
          const token = await preview(row.id, "cancel");
          check((await confirm(row.id, token)).status === 200, `Synthetic booking ${row.id} needs operator cleanup.`);
        }
        check((await bookings()).every(({ status }) => status === "cancelled"), "Synthetic booking cleanup is incomplete.");
      } catch (error) {
        failures.push(error.cause === "regression" ? error.message : "Synthetic booking cleanup failed.");
      }
    }
    for (const entry of credentials) {
      try {
        if (entry.session) await pool.query("DELETE FROM owner_sessions WHERE token_digest = $1", [entry.session]);
        await pool.query("DELETE FROM owner_login_codes WHERE token_digest = $1", [entry.code]);
      } catch {
        failures.push("Test credential cleanup failed.");
      }
    }
    try {
      await pool.query("DELETE FROM zyra_chat_sessions WHERE business_slug = $1 AND session_id = ANY($2::uuid[])", [tenant, chatSessions]);
    } catch {
      failures.push("Test chat session cleanup failed.");
    }
    try {
      if (acquired) await runner.query("SELECT pg_advisory_unlock(924885019)");
    } finally {
      runner.release();
    }
  }
  if (failures.length) {
    const initialFailure = testError?.cause === "regression" ? testError.message + " " : "";
    throw new Error(initialFailure + failures.join(" "), { cause: "regression" });
  }
  if (testError) throw testError;
  report("PASS synthetic bookings cancelled and temporary credentials removed");
}

async function main(env) {
  check(env.RAILWAY_PROJECT_NAME === "faithful-love" && env.RAILWAY_ENVIRONMENT_NAME === "staging" &&
    env.RAILWAY_SERVICE_NAME === "reliable-patience" && env.OWNER_DASHBOARD_ENABLED === "true" &&
    env.OWNER_BOOKING_CHANGES_ENABLED === "true" && !env.BOOKING_API_URL && env.DATABASE_URL,
  "Run inside faithful-love / staging / reliable-patience with owner edits enabled and notifications unset.");
  const target = new URL(env.DATABASE_URL);
  check(["postgres:", "postgresql:"].includes(target.protocol) &&
    target.hostname === "postgres-icy9.railway.internal" && target.pathname === "/railway",
  "DATABASE_URL must select the private staging Postgres-iCy9 database.");
  const port = env.PORT || "3000";
  check(/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535, "Invalid service port.");
  const options = databaseConnectionOptions(env);
  check(env.DATABASE_SSL === "verify-full" && options.ssl?.rejectUnauthorized === true &&
    options.ssl.ca && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
  "The regression runner requires the deployed strict TLS mode and staging CA.");
  const pool = new pg.Pool({
    ...options, connectionTimeoutMillis: 5000, statement_timeout: 10000, max: 3,
  });
  try {
    const { rows: [transport] } = await pool.query("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
    check(transport?.ssl === true && /^TLSv[0-9.]+$/.test(transport.version),
      "The verified private database connection did not report TLS.");
    console.log(`PASS private PostgreSQL certificate and hostname verification (${transport.version})`);
    await runOwnerEditsRegression({ pool, port, testerAuthorization: env.STAGING_TESTER_AUTHORIZATION });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.env);
  } catch (error) {
    console.error("Staging owner edit regression failed:", error.cause === "regression" ? error.message : error.code || "connection or service error");
    process.exitCode = 1;
  }
}
