import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseConnectionOptions } from "../database-connection.js";

const tenant = "zyra-staging-booking-audit";
const otherTenant = "zyra-test-salon";
const calendar = `/businesses/${tenant}/calendar`;
const range = "?start=2027-01-04&end=2027-01-05";
const digest = (token) => createHash("sha256").update(token).digest("hex");
const sameOrigin = { "Sec-Fetch-Site": "same-origin" };

function check(value, message) {
  if (!value) throw new Error(message, { cause: "regression" });
}

export async function runOwnerRegression({ pool, baseUrl, report = console.log, testerAuthorization }) {
  const root = new URL("/owner/api/", baseUrl);
  check(root.hostname === "127.0.0.1", "Use the backend's loopback address.");
  const call = (path, options = {}) => fetch(new URL(path.slice(1), root), {
    ...options, headers: { ...options.headers, ...(testerAuthorization ? { Authorization: testerAuthorization } : {}) },
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  const login = (code, site) => call("/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": site },
    body: JSON.stringify({ code }),
  });
  const withSession = ({ cookie }, path, options = {}) => call(path, {
    ...options, headers: { ...options.headers, Cookie: cookie },
  });
  const credentials = [];

  async function signIn(accountId, role, label) {
    const code = randomBytes(32).toString("base64url");
    const entry = { codeDigest: digest(code) };
    credentials.push(entry);
    const { rowCount } = await pool.query(
      `INSERT INTO owner_login_codes (token_digest, account_id, expires_at)
       SELECT $1, m.account_id, now() + interval '2 minutes'
       FROM owner_memberships m JOIN businesses b ON b.id = m.business_id
       JOIN owner_accounts a ON a.id = m.account_id
       WHERE m.account_id = $2 AND m.role = $3 AND a.label = $4 AND b.slug = $5
         AND NOT EXISTS (SELECT 1 FROM owner_memberships x
                         WHERE x.account_id = a.id AND x.business_id <> b.id)`,
      [entry.codeDigest, accountId, role, label, tenant]
    );
    check(rowCount === 1, `Unexpected ${role} fixture membership.`);
    check((await login(code, "cross-site")).status === 403, "Cross-site sign-in should return 403.");
    const response = await login(code, "same-origin");
    const header = response.headers.get("Set-Cookie") || "";
    const token = /^__Host-zyra-owner=([A-Za-z0-9_-]{43})(?:;|$)/.exec(header)?.[1];
    if (token) {
      entry.cookie = "__Host-zyra-owner=" + token;
      entry.sessionDigest = digest(token);
    }
    check(response.status === 204 && token, `${role} sign-in failed (HTTP ${response.status}).`);
    check(/; HttpOnly(?:;|$)/i.test(header) && /; Secure(?:;|$)/i.test(header) &&
      /; SameSite=Strict(?:;|$)/i.test(header), "Owner session cookie flags are incomplete.");
    check((await login(code, "same-origin")).status === 401, "The used code was accepted again.");
    const businesses = await withSession(entry, "/businesses");
    check(businesses.status === 200, `${role} business list failed.`);
    const list = (await businesses.json()).businesses;
    check(list.length === 1 && list[0].slug === tenant && list[0].role === role &&
      list[0].timezone === "America/New_York", `Unexpected ${role} tenant access.`);
    return entry;
  }

  try {
    check((await call("/businesses")).status === 401, "Anonymous access should return 401.");
    const { rows: expected } = await pool.query(
      `SELECT a.id, p.id AS provider_id, p.name AS provider, c.name, c.phone
       FROM bookings a JOIN businesses b ON b.id = a.business_id
       JOIN providers p ON p.id = a.provider_id AND p.business_id = b.id
       JOIN clients c ON c.id = a.client_id AND c.business_id = b.id
       WHERE b.slug = $1 AND p.name = 'Alex Fixture'
         AND lower(trim(a.status::text)) IN ('cancelled', 'canceled')
         AND a.booking_starts_at = TIMESTAMPTZ '2027-01-04 15:30Z'
         AND a.booking_ends_at = TIMESTAMPTZ '2027-01-04 16:15Z'
         AND a.booking_timezone = 'America/New_York' AND a.booking_duration_minutes = 45
         AND a.booking_price_cents = 5900 AND a.booking_price_currency = 'USD'
         AND (c.name, c.phone) IN (('Taylor Fixture', '07700900123'), ('Morgan Fixture', '07700900124'))
       ORDER BY a.id`, [tenant]
    );
    check(expected.length === 2 && new Set(expected.map(({ name }) => name)).size === 2,
      "The two expected synthetic bookings were not found.");
    const [fixture] = expected;
    const owner = await signIn(1, "owner", "Staging Calendar Owner");
    const staff = await signIn(2, "staff", "Staging Calendar Staff");
    report("PASS anonymous denial, cross-site denial, owner/staff sign-in, cookie flags and code replay");

    for (const entry of [owner, staff]) {
      check((await withSession(entry, `/businesses/${otherTenant}/calendar${range}`)).status === 404,
        "An ungranted calendar was accessible.");
      const result = await withSession(entry, `${calendar}${range}&cancelled=true&provider=${fixture.provider_id}`);
      check(result.status === 200 && result.headers.get("Cache-Control") === "no-store", "Filtered calendar failed.");
      const data = await result.json();
      check(data.timezone === "America/New_York" && data.providers.some(({ id, name }) =>
        id === fixture.provider_id && name === fixture.provider), "Calendar timezone or provider was incorrect.");
      check(data.bookings.length === 2 && expected.every(({ id }) => data.bookings.some((r) => r.id === id)) &&
        data.bookings.every((row) => row.provider_id === fixture.provider_id &&
          row.local_date === "2027-01-04" && row.local_time === "10:30" &&
          Date.parse(row.starts_at) === Date.parse("2027-01-04T15:30Z") &&
          Date.parse(row.ends_at) === Date.parse("2027-01-04T16:15Z") &&
          row.duration_minutes === 45 && row.price_cents === 5900 && row.currency === "USD" &&
          ["cancelled", "canceled"].includes(row.status) &&
          ["name", "phone", "client_id", "notes", "zyra_reference"].every((field) => !(field in row))),
      "Filtered calendar disagrees with the database or exposes private fields.");
      const hidden = await withSession(entry, calendar + range);
      check(hidden.status === 200 && (await hidden.json()).bookings.every(({ id }) =>
        !expected.some((booking) => booking.id === id)), "The default calendar shows cancelled bookings.");
    }
    report("PASS business isolation, provider filtering, time zone, duration, price and cancelled visibility");

    const path = `/businesses/${tenant}/bookings/${fixture.id}/contact`;
    const response = await withSession(owner, path);
    check(response.status === 200 && response.headers.get("Cache-Control") === "no-store", "Owner contact failed.");
    const contact = await response.json();
    check(contact.name === fixture.name && contact.phone === fixture.phone, "Owner contact mismatch.");
    check((await withSession(staff, path)).status === 404, "The staff contact endpoint should return 404.");
    check((await withSession(owner, `/businesses/${otherTenant}/bookings/${fixture.id}/contact`)).status === 404,
      "An ungranted contact endpoint was accessible.");
    report("PASS owner contact access, direct server-side staff denial and cross-tenant contact denial");

    for (const entry of [owner, staff]) {
      check((await withSession(entry, "/session", { method: "DELETE", headers: sameOrigin })).status === 204, "Logout failed.");
      check((await withSession(entry, "/businesses")).status === 401, "A logged-out session remained active.");
    }
    report("PASS logout invalidates both sessions");
  } finally {
    for (const entry of credentials) {
      if (entry.sessionDigest) await pool.query("DELETE FROM owner_sessions WHERE token_digest = $1", [entry.sessionDigest]);
      await pool.query("DELETE FROM owner_login_codes WHERE token_digest = $1", [entry.codeDigest]);
    }
  }
}

async function main(env) {
  check(env.RAILWAY_PROJECT_NAME === "faithful-love" && env.RAILWAY_ENVIRONMENT_NAME === "staging" &&
    env.RAILWAY_SERVICE_NAME === "reliable-patience" && env.OWNER_DASHBOARD_ENABLED === "true",
  "Run inside faithful-love / staging / reliable-patience with the owner feature enabled.");
  check(Boolean(env.DATABASE_URL), "The staging service has no database connection setting.");
  const source = new URL(env.DATABASE_URL);
  check(["postgres:", "postgresql:"].includes(source.protocol) &&
    source.hostname === "postgres-icy9.railway.internal" && source.pathname === "/railway",
  "DATABASE_URL must select Postgres-iCy9 on the private network.");
  const port = env.PORT || "3000";
  check(/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535, "Invalid service port.");
  const options = databaseConnectionOptions(env);
  check(env.DATABASE_SSL === "verify-full" && options.ssl?.rejectUnauthorized === true &&
    options.ssl.ca && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
  "The regression runner requires the deployed strict TLS mode and staging CA.");
  const pool = new pg.Pool({
    ...options, connectionTimeoutMillis: 5000, statement_timeout: 10000, max: 2,
  });
  try {
    const { rows: [transport] } = await pool.query("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
    check(transport?.ssl === true && /^TLSv[0-9.]+$/.test(transport.version),
      "The verified private database connection did not report TLS.");
    console.log(`PASS private PostgreSQL certificate and hostname verification (${transport.version})`);
    await runOwnerRegression({ pool, baseUrl: `http://127.0.0.1:${port}`,
      testerAuthorization: env.STAGING_TESTER_AUTHORIZATION });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.env);
  } catch (error) {
    console.error("Staging owner regression failed:", error.cause === "regression" ? error.message : error.code || "connection or service error");
    process.exitCode = 1;
  }
}
