import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import pg from "pg";
import { chatAdmissionLimits } from "../chat-admission.js";
import { databaseConnectionOptions } from "../database-connection.js";
import { requirePublicLaunchControls, requireRestrictedRuntime } from "../public-launch-controls.js";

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
  const shared = { CHAT_REQUESTS_PER_MINUTE: "10", CHAT_MODEL_CALLS_PER_UTC_DAY: "40" };
  assert.deepEqual(chatAdmissionLimits({ ...shared, CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY: "4" }),
    { requests: 10, model: 40, tenantModel: 4 });
  assert.throws(() => chatAdmissionLimits({ ...shared, CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY: "41" }), /shared/);
  assert.throws(() => chatAdmissionLimits({ CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY: "4" }), /both/);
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

test("public launch fails closed when required runtime safeguards are absent", async () => {
  const env = { ZYRA_PUBLIC_LAUNCH: "true", DATABASE_SSL: "verify-full" };
  const config = { limits: { requests: 10, model: 20, tenantModel: 5 }, allowedOrigins: ["https://booking.example"] };
  assert.equal(requirePublicLaunchControls({}, {}), false);
  assert.equal(requirePublicLaunchControls(env, config), true);
  assert.throws(() => requirePublicLaunchControls({ ...env, ZYRA_PUBLIC_LAUNCH: "yes" }, config), /true or false/);
  assert.throws(() => requirePublicLaunchControls({ ...env, RAILWAY_ENVIRONMENT_NAME: "staging" }, config), /staging/);
  assert.throws(() => requirePublicLaunchControls({ ...env, DATABASE_SSL: "disable" }, config), /verified PostgreSQL/);
  assert.throws(() => requirePublicLaunchControls({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }, config), /verified PostgreSQL/);
  assert.throws(() => requirePublicLaunchControls(env, { ...config, limits: undefined }), /ceilings/);
  assert.throws(() => requirePublicLaunchControls(env, {
    ...config, limits: { ...config.limits, tenantModel: config.limits.model },
  }), /tenant cap/);
  for (const allowedOrigins of [[], ["*"], ["http://booking.example"], ["https://booking.example/path"]]) {
    assert.throws(() => requirePublicLaunchControls(env, { ...config, allowedOrigins }), /exact HTTPS/);
  }
  assert.throws(() => requirePublicLaunchControls({ ...env, COMMUNICATION_SIMULATION_ENABLED: "true" }, config), /simulation/);
  await requireRestrictedRuntime({ query: async () => ({ rows: [{ restricted: true }] }) });
  await assert.rejects(requireRestrictedRuntime({ query: async () => ({ rows: [{ restricted: false }] }) }), /restricted PostgreSQL/);
});
