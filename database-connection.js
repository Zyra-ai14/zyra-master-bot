import { createSecureContext } from "node:tls";
import { X509Certificate } from "node:crypto";

export function databaseConnectionOptions(env) {
  const { DATABASE_URL: connectionString, DATABASE_SSL: mode, DATABASE_SSL_CA: ca } = env;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  if (!mode || mode === "disable") {
    if (ca) throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=verify-full");
    return { connectionString, ssl: mode === "disable" ? false : { rejectUnauthorized: false } };
  }
  if (mode !== "verify-full") throw new Error("DATABASE_SSL must be disable or verify-full");

  let url;
  try { url = new URL(connectionString); } catch { throw new Error("Invalid PostgreSQL URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw new Error("Verified TLS requires a PostgreSQL URL with the expected server hostname");
  }
  for (const name of url.searchParams.keys()) {
    if (/^(?:ssl|host|port|connectionstring|uselibpqcompat)/i.test(name)) {
      throw new Error("Verified TLS requires DATABASE_URL without host, port or TLS query overrides");
    }
  }
  const ssl = { rejectUnauthorized: true };
  if (ca) {
    for (const cert of ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [ca]) {
      try { new X509Certificate(cert); } catch { throw new Error("DATABASE_SSL_CA must contain trusted PEM certificates"); }
    }
    ssl.ca = ca;
    createSecureContext({ ca });
  }
  return { connectionString, ssl };
}

// An idle connection can disappear during a database restart. pg replaces it on demand.
export function observeDatabasePool(pool, name, report = console.error) {
  pool.on("error", (error) => {
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{3,32}$/.test(error.code)
      ? error.code : "connection_error";
    report(`Idle PostgreSQL connection failed (${name}, ${code})`);
  });
}
