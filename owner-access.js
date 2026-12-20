import { createHash, randomBytes } from "node:crypto";

export const ownerTokenShape = /^[A-Za-z0-9_-]{43}$/;
export const ownerTokenDigest = (value) => createHash("sha256").update(value).digest("hex");

async function withAccount(pool, accountId, operation) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const { rowCount } = await db.query("SELECT id FROM owner_accounts WHERE id = $1 FOR UPDATE", [accountId]);
    if (!rowCount) throw new Error("Owner account was not found");
    const result = await operation(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

export async function issueOwnerCode(pool, accountId) {
  return withAccount(pool, accountId, async (db) => {
    const { rowCount } = await db.query(`SELECT 1 FROM owner_accounts a WHERE a.id = $1 AND
      (EXISTS (SELECT 1 FROM owner_memberships m WHERE m.account_id = a.id) OR
       coalesce((to_jsonb(a)->>'business_setup_slots')::int, 0) > 0)`, [accountId]);
    if (!rowCount) throw new Error("Owner account has no business memberships");
    const code = randomBytes(32).toString("base64url");
    await db.query("DELETE FROM owner_login_codes WHERE account_id = $1", [accountId]);
    await db.query(
      "INSERT INTO owner_login_codes (token_digest, account_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [ownerTokenDigest(code), accountId]
    );
    return code;
  });
}

export async function revokeOwnerAccess(pool, accountId) {
  return withAccount(pool, accountId, async (db) => {
    const codes = await db.query("DELETE FROM owner_login_codes WHERE account_id = $1", [accountId]);
    const sessions = await db.query("DELETE FROM owner_sessions WHERE account_id = $1", [accountId]);
    return { codes: codes.rowCount, sessions: sessions.rowCount };
  });
}

export async function expireOwnerAccess(pool) {
  for (const table of ["owner_login_codes", "owner_sessions"]) {
    await pool.query(
      `WITH expired AS (
         SELECT token_digest FROM ${table} WHERE expires_at <= clock_timestamp()
         ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM ${table} credentials USING expired WHERE credentials.token_digest = expired.token_digest`
    );
  }
}
