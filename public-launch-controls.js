export function requirePublicLaunchControls(env, { limits, allowedOrigins }) {
  if (env.ZYRA_PUBLIC_LAUNCH === undefined || env.ZYRA_PUBLIC_LAUNCH === "false") return false;
  if (env.ZYRA_PUBLIC_LAUNCH !== "true") throw new Error("ZYRA_PUBLIC_LAUNCH must be true or false");
  if (env.RAILWAY_ENVIRONMENT_NAME === "staging") {
    throw new Error("The public launch profile cannot run in Railway staging");
  }
  if (env.DATABASE_SSL !== "verify-full" || env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Public launch requires verified PostgreSQL TLS");
  }
  if (!limits?.tenantModel || limits.tenantModel >= limits.model) {
    throw new Error("Public launch requires request and model call ceilings, with a tenant cap below the shared ceiling");
  }
  if (!allowedOrigins?.length || allowedOrigins.some(origin => {
    try {
      const url = new URL(origin);
      return url.protocol !== "https:" || url.origin !== origin;
    } catch { return true; }
  })) throw new Error("Public launch requires an exact HTTPS chat origin allowlist");
  if (env.COMMUNICATION_SIMULATION_ENABLED === "true") {
    throw new Error("Public launch cannot enable communication simulation");
  }
  return true;
}

export async function requireRestrictedRuntime(pool) {
  const { rows: [row] } = await pool.query(`
    SELECT NOT EXISTS (
      SELECT FROM pg_roles r
      WHERE pg_has_role(r.oid, 'MEMBER')
        AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
    )
    AND NOT EXISTS (
      SELECT FROM pg_database d WHERE d.datname = current_database()
        AND pg_has_role(d.datdba, 'MEMBER')
    )
    AND NOT has_schema_privilege('public', 'CREATE')
    AND NOT EXISTS (
      SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
        AND pg_has_role(c.relowner, 'MEMBER')
    ) AS restricted
  `);
  if (row?.restricted !== true) throw new Error("Public launch requires a restricted PostgreSQL runtime role");
}
