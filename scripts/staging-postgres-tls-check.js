import pg from "pg";

let client;
try {
  const env = process.env;
  if (env.RAILWAY_PROJECT_NAME !== "faithful-love" ||
      env.RAILWAY_ENVIRONMENT_NAME !== "staging" ||
      env.RAILWAY_SERVICE_NAME !== "reliable-patience" ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("STAGING_GUARD_FAILED");
  }

  const target = new URL(env.DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(target.protocol) ||
      target.hostname !== "postgres-icy9.railway.internal" ||
      target.pathname !== "/railway" || (target.port && target.port !== "5432") ||
      !target.username || !target.password || target.hash) {
    throw new Error("DATABASE_TARGET_GUARD_FAILED");
  }
  // Do not let pg connection-string query parameters replace the verified TLS settings.
  target.search = "";
  const ca = env.STAGING_DATABASE_CA || env.DATABASE_SSL_CA;
  client = new pg.Client({
    connectionString: target.href,
    ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });

  await client.connect();
  await client.query("BEGIN READ ONLY");
  const { rows: [transport] } = await client.query(
    "SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
  );
  await client.query("ROLLBACK");
  if (!transport?.ssl || !/^TLSv[0-9.]+$/.test(transport.version)) throw new Error("TLS_NOT_VERIFIED");
  console.log("PASS: verified PostgreSQL TLS and hostname on staging (" + transport.version + ").");
} catch (error) {
  const guardErrors = ["STAGING_GUARD_FAILED", "DATABASE_TARGET_GUARD_FAILED", "TLS_NOT_VERIFIED"];
  const code = guardErrors.includes(error.message) ? error.message : error.code;
  console.error("FAIL: PostgreSQL verification " + (/^[A-Z][A-Z0-9_]{1,63}$/.test(code ?? "") ? code : "UNCLASSIFIED"));
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => {});
}
