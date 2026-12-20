import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../index.js";

test("malformed chat and owner bodies return safe, uncacheable errors", async (t) => {
  const origin = "https://allowed.example";
  const server = createApp({ ownerDashboard: true, allowedOrigins: [origin] }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const marker = "private-fixture-credential";
  const request = (path, body, extra = {}) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...extra }, body,
  });
  const chat = await request("/chat", `{"message":"${marker}"!`, { Origin: origin });
  assert.equal(chat.status, 400);
  assert.equal(chat.headers.get("access-control-allow-origin"), origin);
  assert.match(chat.headers.get("vary"), /Origin/i);
  assert.equal(chat.headers.get("cache-control"), "no-store");
  assert.deepEqual(await chat.json(), { reply: "The request body is invalid." });

  const rejected = await request("/chat", "{}", { Origin: "https://outside.example" });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get("access-control-allow-origin"), null);
  assert.equal(rejected.headers.get("cache-control"), "no-store");
  const preflight = await fetch(base + "/chat", {
    method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);

  const owner = await request("/owner/api/session", `{"code":"${marker}"!`);
  assert.equal(owner.status, 400);
  assert.equal(owner.headers.get("cache-control"), "no-store");
  assert.equal(owner.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(await owner.json(), { error: "The request body is invalid." });

  const oversized = await request("/chat", JSON.stringify({ message: marker.repeat(1200) }), { Origin: origin });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { reply: "The request body is too large." });
});

test("direct chat requests are limited before parsing, with a bounded admission queue", async (t) => {
  let calls = 0;
  let release;
  const decision = new Promise((resolve) => { release = resolve; });
  let ready;
  const admissionsStarted = new Promise((resolve) => { ready = resolve; });
  const server = createApp({ ownerDashboard: true, admitChat: () => {
    if (++calls === 8) ready();
    return decision;
  } }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    release(false);
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, headers = {}) => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: '{"invalid":!',
  });
  const waiting = Array.from({ length: 8 }, () => send("/chat"));
  const results = await Promise.race([
    admissionsStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 1500).unref()),
  ]);
  assert.equal(results, true);
  const throttled = await send("/chat");
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("retry-after"), "2");
  assert.equal(calls, 8);
  release(false);
  for (const response of await Promise.all(waiting)) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
  }
  const crossSite = await send("/owner/api/session", { "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.headers.get("cache-control"), "no-store");
});

test("staging tester access protects the entire origin before routing and parsing", async (t) => {
  const { createHash } = await import("node:crypto");
  const { stagingTesterAccess } = await import("../staging-tester-access.js");
  const env = { RAILWAY_ENVIRONMENT_NAME: "staging" };
  assert.throws(() => stagingTesterAccess(env), /STAGING_TESTER_DIGESTS/);
  assert.throws(() => stagingTesterAccess({ ...env, STAGING_TESTER_DIGESTS: "bad" }), /STAGING_TESTER_DIGESTS/);
  assert.equal(stagingTesterAccess({ RAILWAY_ENVIRONMENT_NAME: "production" }), undefined);

  const credential = "fixture-tester:fixture-pass";
  const digest = createHash("sha256").update(credential).digest("hex");
  const testerAccess = stagingTesterAccess({ ...env, STAGING_TESTER_DIGESTS: digest });
  let admissions = 0;
  const server = createApp({
    ownerDashboard: true, testerAccess, admitChat: () => { admissions++; return true; },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: "Basic " + Buffer.from(credential).toString("base64") };

  for (const path of ["/owner/index.html", "/public/owner/index.html", "/owner/api/businesses", "/widget.js", "/unknown"]) {
    const result = await fetch(base + path, { headers: {
      "X-Forwarded-For": "127.0.0.1", "X-Forwarded-Host": "approved.example",
    } });
    await result.body?.cancel();
    assert.equal(result.status, 401, path);
    assert.match(result.headers.get("www-authenticate"), /^Basic /);
    assert.match(result.headers.get("cache-control"), /no-store/);
  }
  for (const method of ["POST", "OPTIONS"]) {
    const denied = await fetch(base + "/chat", { method, headers: { Authorization: "Basic d3Jvbmc=" } });
    await denied.body?.cancel();
    assert.equal(denied.status, 401);
  }
  assert.equal(admissions, 0);

  const page = await fetch(base + "/owner/index.html", { headers });
  await page.body?.cancel();
  assert.equal(page.status, 200);
  assert.match(page.headers.get("cache-control"), /no-store/);
  const owner = await fetch(base + "/owner/api/businesses", { headers });
  await owner.body?.cancel();
  assert.equal(owner.status, 401);
  assert.equal(owner.headers.get("www-authenticate"), null);
  const chat = await fetch(base + "/chat", { method: "POST", headers: {
    ...headers, "Content-Type": "application/json",
  }, body: "{}" });
  await chat.body?.cancel();
  assert.equal(chat.status, 400);
  assert.equal(admissions, 1);
});
