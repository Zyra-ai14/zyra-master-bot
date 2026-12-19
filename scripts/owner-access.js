import pg from "pg";
import { issueOwnerCode, revokeOwnerAccess } from "../owner-access.js";

const [action, accountId, ...extra] = process.argv.slice(2);
const connectionString = process.env.OWNER_ADMIN_DATABASE_URL;
if (!["issue", "revoke"].includes(action) || !/^[1-9]\d{0,18}$/.test(accountId || "") ||
    extra.length || !connectionString) {
  console.error("Usage: OWNER_ADMIN_DATABASE_URL must select the intended database. Run node scripts/owner-access.js issue|revoke ACCOUNT_ID.");
  process.exitCode = 2;
} else {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  try {
    if (action === "issue") {
      // The operator needs the raw code to deliver it privately. The database stores only its digest.
      process.stdout.write(await issueOwnerCode(pool, accountId) + "\n");
    } else {
      const { codes, sessions } = await revokeOwnerAccess(pool, accountId);
      console.log(`Revoked ${codes} code(s) and ${sessions} session(s).`);
    }
  } catch (error) {
    console.error("Owner access operation failed", error.code || error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
