import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import pg from "pg";
import { chatAdmissionLimits } from "../chat-admission.js";
import { databaseConnectionOptions } from "../database-connection.js";

const url = "postgresql://fixture:fixture@db.example.test/zyra";

test("verified database TLS survives node-postgres configuration and rejects URL overrides", () => {
  const env = { DATABASE_URL: url, DATABASE_SSL: "verify-full" };
  const client = new pg.Client(databaseConnectionOptions(env));
  assert.equal(client.host, "db.example.test");
  assert.equal(client.ssl.rejectUnauthorized, true);
  for (const option of ["sslmode=no-verify", "ssl=false", "sslrootcert=/tmp/other", "host=other", "uselibpqcompat=true"]) {
    assert.throws(() => databaseConnectionOptions({ ...env, DATABASE_URL: url + "?" + option }), /query overrides/);
  }
  assert.throws(() => databaseConnectionOptions({ ...env, DATABASE_SSL_CA: "invalid" }), /trusted PEM/);
  assert.throws(() => databaseConnectionOptions({ DATABASE_URL: url, DATABASE_SSL_CA: "fixture" }), /requires/);
  assert.equal(databaseConnectionOptions({ DATABASE_URL: url }).ssl.rejectUnauthorized, false);
  assert.equal(databaseConnectionOptions({ DATABASE_URL: url, DATABASE_SSL: "disable" }).ssl, false);
});

test("chat admission limits require both explicit positive ceilings", () => {
  assert.equal(chatAdmissionLimits({}), undefined);
  assert.throws(() => chatAdmissionLimits({ CHAT_REQUESTS_PER_MINUTE: "1" }), /both/);
  for (const value of ["", "0", "-1", "1e5", "1000000000"]) {
    assert.throws(() => chatAdmissionLimits({
      CHAT_REQUESTS_PER_MINUTE: value, CHAT_MODEL_CALLS_PER_UTC_DAY: "1",
    }), /positive integers/);
  }
  assert.deepEqual(chatAdmissionLimits({
    CHAT_REQUESTS_PER_MINUTE: "10", CHAT_MODEL_CALLS_PER_UTC_DAY: "40",
  }), { requests: 10, model: 40 });
});

test("staging regression modules imported from stdin do not launch their CLI", () => {
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: new URL("../", import.meta.url),
    env: {},
    input: `
      await import("./scripts/staging-owner-regression.js");
      await import("./scripts/staging-owner-edits-regression.js");
    `,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});
