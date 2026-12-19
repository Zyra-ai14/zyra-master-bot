import { readFile } from "node:fs/promises";
import pg from "pg";

async function migrate(env) {
  if (env.RAILWAY_PROJECT_NAME !== "faithful-love" || env.RAILWAY_ENVIRONMENT_NAME !== "staging" ||
      env.RAILWAY_SERVICE_NAME !== "reliable-patience" || env.OWNER_BOOKING_CHANGES_ENABLED === "true" ||
      !env.DATABASE_URL) {
    throw new Error("Refusing migration outside the staging backend or while owner edits are enabled.");
  }
  const target = new URL(env.DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(target.protocol) ||
      target.hostname !== "postgres-icy9.railway.internal" || target.pathname !== "/railway") {
    throw new Error("Refusing migration without the private Postgres-iCy9 target.");
  }
  for (const option of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "options"]) target.searchParams.delete(option);
  const client = new pg.Client({
    connectionString: target.href,
    ssl: env.STAGING_DATABASE_CA ? { ca: env.STAGING_DATABASE_CA, rejectUnauthorized: true } : { rejectUnauthorized: false },
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query("SET search_path = public");
    const { rows: [state] } = await client.query(
      `SELECT (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls,
        to_regclass('owner_accounts') IS NOT NULL AS owners,
        to_regclass('owner_sessions') IS NOT NULL AS sessions,
        (SELECT count(*)::int FROM businesses
         WHERE (slug, timezone) IN (('zyra-test-salon', 'Europe/London'),
                                    ('zyra-staging-booking-audit', 'America/New_York'))) AS fixtures,
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname IN (
           'owner_booking_intents', 'owner_booking_audit', 'owner_booking_intents_expiry',
           'owner_booking_intents_session', 'owner_booking_audit_business_booking'
         )) AS change_objects`
    );
    if (!state.tls || !state.owners || !state.sessions || state.fixtures !== 2 || state.change_objects !== 0) {
      throw new Error("Staging preflight failed. Verify TLS, fixtures, owner schema and absence of the migration.");
    }
    await client.query(await readFile(new URL("../db/owner-booking-changes.sql", import.meta.url), "utf8"));
    const { rows: [verified] } = await client.query(
      `SELECT to_regclass('owner_booking_intents') IS NOT NULL AS intents,
              to_regclass('owner_booking_audit') IS NOT NULL AS audit,
              count(*)::int AS valid_indexes
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND i.indisvalid AND i.indisready
         AND c.relname IN ('owner_booking_intents_expiry', 'owner_booking_intents_session', 'owner_booking_audit_business_booking')`
    );
    if (!verified.intents || !verified.audit || verified.valid_indexes !== 3) {
      throw new Error("Migration executed, but schema verification failed. Leave owner edits disabled.");
    }
    console.log("PASS staging owner mutation migration: two tables, three valid indexes. Owner edits remain disabled.");
  } finally {
    await client.end();
  }
}

try {
  await migrate(process.env);
} catch (error) {
  console.error("Staging owner migration failed:", error.code || error.message);
  process.exitCode = 1;
}
