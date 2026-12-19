import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test, before, after, beforeEach } from "node:test";
import pg from "pg";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../index.js";
import { createOwnerIdentityProvider, expireOwnerIdentityAttempts } from "../owner-oidc.js";
import { commitBookingChange } from "../booking-mutations.js";
import { runOwnerEditsRegression } from "../scripts/staging-owner-edits-regression.js";
import { runOwnerRegression } from "../scripts/staging-owner-regression.js";
import { expireOwnerAccess, issueOwnerCode, ownerTokenDigest, revokeOwnerAccess } from "../owner-access.js";

const url = process.env.ZYRA_TEST_DATABASE_URL;
const schema = "zyra_test_" + randomUUID().replaceAll("-", "");
let admin, pool, secondPool, server, second, failInterpretation;
const notices = [];
const now = Date.parse("2027-01-04T08:00Z");
const monday = "2027-01-04";
const tuesday = "2027-01-05";

function interpret({ message }) {
  if (failInterpretation) throw new Error("Mock interpret failure");
  const fields = Object.fromEntries(message.split(";").map((entry) => entry.split("=").map((part) => part.trim()))
    .filter(([key, value]) => key && value));
  if (message === "malicious model output") return { name: "New Client", phone: "01234567890", service: "Assessment", date: monday, time: "10:00", confirmed: true, reply: "Booked!" };
  return fields;
}

before(async () => {
  if (!url) return;
  assert.match(new URL(url).hostname, /^(?:127\.0\.0\.1|localhost|\[::1\])$/);
  assert.equal(new URL(url).pathname, "/zyra_audit");
  admin = new pg.Pool({ connectionString: url, ssl: false });
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, ssl: false, options: `-c search_path=${schema}` });
  secondPool = new pg.Pool({ connectionString: url, ssl: false, options: `-c search_path=${schema}` });
  await pool.query(await readFile(new URL("./legacy-schema.sql", import.meta.url), "utf8"));
  const migration = await readFile(new URL("../db/booking-audit.sql", import.meta.url), "utf8");
  await pool.query(migration);
  await pool.query(migration);
  const options = { interpret, clock: () => now, notify: (record) => notices.push(record) };
  server = createApp({ ...options, pool }).listen(0, "127.0.0.1");
  second = createApp({ ...options, pool: secondPool }).listen(0, "127.0.0.1");
  await Promise.all([once(server, "listening"), once(second, "listening")]);
});

after(async () => {
  if (!admin) return;
  await Promise.all([server, second].filter(Boolean).map((app) => new Promise((done) => app.close(done))));
  await Promise.all([pool?.end(), secondPool?.end()]);
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

beforeEach(async () => {
  if (!url) return;
  failInterpretation = false;
  notices.length = 0;
  await pool.query(`
    TRUNCATE bookings, clients, provider_services, providers, services, businesses, zyra_chat_sessions RESTART IDENTITY;
    INSERT INTO businesses (slug, name, timezone, locale, booking_hours, booking_currency) VALUES
      ('demo', 'Clinic', 'Europe/London', 'en-GB', '{"mon":[["09:00","12:00"],["13:00","17:00"]],"tue":[["09:00","17:00"]],"sun":[["00:00","06:00"]]}', 'GBP'),
      ('other', 'Studio', 'America/New_York', 'en-US', '{"mon":[["09:00","17:00"]]}', 'USD');
    INSERT INTO services (business_id, name, price_cents, duration_minutes) VALUES
      (1, 'Assessment', 4950, 60), (1, 'Consultation', 3000, 30), (2, 'Assessment', 5900, 45);
    INSERT INTO providers (business_id, name) VALUES (1, 'Alex'), (1, 'Robin'), (2, 'Alex');
    INSERT INTO provider_services VALUES (1, 1), (1, 2), (2, 1), (3, 3), (2, 3);
  `);
});

function session(slug = "demo", id = randomUUID(), app = server) {
  let token;
  return {
    id,
    async say(message, confirmWith = token) {
      const response = await fetch(`http://127.0.0.1:${app.address().port}/chat`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, businessSlug: slug, sessionId: id, confirmationToken: confirmWith }),
      });
      const data = await response.json();
      if (response.ok) token = data.confirmationToken;
      return { ...data, status: response.status };
    },
  };
}

function request({ name = "Jamie Lee", phone = "07700900111", provider = "Alex", date = monday, time = "10:00", service = "Assessment" } = {}) {
  return `book; service=${service}; provider=${provider}; date=${date}; time=${time}; name=${name}; phone=${phone}`;
}

async function records(table = "bookings") {
  return (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
}

function reference(result) {
  const match = result.reply.match(/reference is ([\da-f-]{36})/);
  assert.ok(match, result.reply);
  return match[1];
}

const integration = (name, run) => test(name, { skip: !url && "Set ZYRA_TEST_DATABASE_URL for disposable PostgreSQL tests" }, run);

integration("collects partial details across workers and commits only the quoted booking", async () => {
  const a = session();
  const b = session("demo", a.id, second);
  assert.match((await a.say(`book; service=Assessment; date=${monday}; time=10:00`)).reply, /name, phone/);
  assert.match((await b.say("name=Jamie Lee")).reply, /phone number/);
  const quote = await a.say("phone=07700900111");
  assert.match(quote.reply, /Alex.*10am.*Jamie Lee.*60 minutes.*GBP.*49\.50/);
  assert.equal((await records()).length, 0);
  assert.equal((await records("clients")).length, 0);
  assert.equal(notices.length, 0);
  assert.match((await b.say("confirm", null)).reply, /latest booking summary/);
  const saved = await b.say("yes please", quote.confirmationToken);
  reference(saved);
  const [row] = await records();
  assert.deepEqual([row.service, row.date, row.time, row.booking_duration_minutes, row.booking_price_cents], ["Assessment", monday, "10:00", 60, 4950]);
  assert.equal(notices.length, 1);
  assert.equal((await a.say("confirm", quote.confirmationToken)).reply, saved.reply);
  assert.equal((await records()).length, 1);
  assert.equal(notices.length, 1);
});

integration("requires valid customer-provided contact details even when the model asserts confirmation", async () => {
  const a = session();
  assert.match((await a.say("malicious model output")).reply, /name, phone/);
  assert.match((await a.say("name=New Client; phone=07700900111")).reply, /name/);
  assert.match((await a.say("name=12345")).reply, /name/);
  const quoted = await a.say("name=Jean-Luc O’Neil");
  assert.ok(quoted.confirmationToken);
  assert.equal((await records()).length, 0);
  assert.equal((await a.say("no thanks")).confirmationToken, undefined);
  assert.match((await a.say("yes", quoted.confirmationToken)).reply, /latest booking summary/);
});

integration("invalidates an edited quote and requires reconfirmation when pricing changes", async () => {
  const chat = session();
  const original = await chat.say(request());
  const edited = await chat.say("yes, but time=11:00");
  assert.match(edited.reply, /11am/);
  assert.notEqual(edited.confirmationToken, original.confirmationToken);
  await chat.say("confirm", original.confirmationToken);
  assert.equal((await records()).length, 0);
  await pool.query("UPDATE services SET price_cents = 5200 WHERE id = 1");
  const repriced = await chat.say("confirm", edited.confirmationToken);
  assert.match(repriced.reply, /52\.00/);
  assert.equal((await records()).length, 0);
  reference(await chat.say("confirm"));
  assert.equal((await records())[0].time, "11:00");
});

integration("keeps quotes and references scoped to session and business, including shared IPs", async () => {
  const first = session();
  const stranger = session();
  const other = session("other", first.id);
  const quote = await first.say(request());
  assert.match((await stranger.say("confirm", quote.confirmationToken)).reply, /latest/);
  assert.match((await other.say("confirm", quote.confirmationToken)).reply, /latest/);
  const ref = reference(await first.say("confirm"));
  assert.match((await other.say("cancel " + ref)).reply, /couldn’t verify/);
  const otherQuote = await other.say(request());
  assert.match(otherQuote.reply, /America\/New_York.*USD.*59\.00/);
  await other.say("confirm");
  assert.deepEqual((await records()).map(({ business_id }) => business_id), [1, 2]);
});

integration("requires both name and phone, preserves existing clients, and supports reference-based repeat", async () => {
  await pool.query("INSERT INTO clients (business_id, name, phone) VALUES (1, 'Original Person', '07700 900111'), (2, 'Jamie Lee', '07700900111')");
  const a = session();
  await a.say(request());
  const ref = reference(await a.say("confirm"));
  assert.deepEqual((await records("clients")).map(({ name }) => name), ["Original Person", "Jamie Lee", "Jamie Lee"]);
  assert.equal((await records())[0].client_id, 3);
  const b = session();
  assert.match((await b.say("same again; time=14:30")).reply, /reference/);
  const repeated = await b.say(`${ref}; date=${tuesday}; time=14:30`);
  assert.match(repeated.reply, /Jamie Lee.*GBP/);
  reference(await b.say("confirm"));
  assert.deepEqual((await records()).map(({ client_id }) => client_id), [3, 3]);
  assert.equal((await records("clients")).length, 3);
});

integration("rejects inactive or incompatible providers, closed hours, breaks, invalid dates and past slots", async () => {
  assert.match((await session().say(request({ provider: "Robin", service: "Consultation" }))).reply, /doesn't offer.*Alex/);
  for (const [date, time] of [[monday, "11:30"], [monday, "12:00"], [monday, "16:30"], [monday, "07:00"], ["2027-01-06", "10:00"], ["2027-03-28", "01:30"], ["2027-10-31", "01:30"]]) {
    assert.match((await session().say(request({ date, time }))).reply, /unavailable|no suitable/, `${date} ${time}`);
  }
  assert.match((await session().say(request({ date: "2027-02-30" }))).reply, /date/);
  await pool.query("UPDATE providers SET is_active = false WHERE id = 1");
  assert.match((await session().say(request())).reply, /Robin/);
  assert.equal((await records()).length, 0);
});

integration("blocks overlapping null-status legacy bookings, permits adjacency, and picks an eligible free provider", async () => {
  await pool.query(`INSERT INTO clients (id, business_id, name, phone) VALUES (99, 1, 'Legacy User', '07700900222');
    INSERT INTO bookings (business_id, client_id, provider_id, service, date, time) VALUES (1, 99, 1, 'Assessment', '${monday}', '09:30:00');`);
  assert.match((await session().say(request({ time: "10:15" }))).reply, /unavailable/);
  assert.match((await session().say(request({ time: "10:30" }))).reply, /Reply “confirm”/);
  const any = session();
  assert.match((await any.say(request({ provider: "any", time: "10:15" }))).reply, /with Robin/);
  reference(await any.say("confirm"));
  const duplicate = session();
  assert.match((await duplicate.say(request({ time: "10:30" }))).reply, /unavailable/);
});

integration("checks an overlap when the model includes the weekday in the appointment date", async () => {
  const first = session();
  await first.say(request());
  reference(await first.say("confirm"));
  const overlap = await session().say(request({
    date: "Monday, 4 January 2027", time: "10:30", name: "Morgan Fixture", phone: "07700900124",
  }));
  assert.match(overlap.reply, /unavailable/);
  assert.equal(overlap.confirmationToken, undefined);
  assert.equal((await records()).length, 1);
  assert.equal((await records("clients")).length, 1);
});

integration("checks true next availability against openings, duration and booked intervals", async () => {
  const a = session();
  await a.say(request({ time: "09:00" }));
  await a.say("confirm");
  const quote = await session().say("next available; name=Taylor Reed; phone=07700900888; service=Assessment; provider=Alex");
  assert.match(quote.reply, /10am/);
  assert.equal((await records()).length, 1);
});

integration("serializes concurrent overlapping confirmations on different app pools", async () => {
  const a = session();
  const b = session("demo", randomUUID(), second);
  assert.ok((await a.say(request())).confirmationToken);
  assert.ok((await b.say(request({ name: "Another Customer", phone: "07700900122", time: "10:30" }))).confirmationToken);
  const results = await Promise.all([a.say("confirm"), b.say("confirm")]);
  assert.equal(results.filter(({ reply }) => /reference is/.test(reply)).length, 1);
  assert.equal(results.filter(({ reply }) => /unavailable/.test(reply)).length, 1);
  assert.equal((await records()).length, 1);
  assert.equal((await records("clients")).length, 1);
});

integration("allows concurrent independent providers and prevents concurrent duplicate customer appointments", async () => {
  const a = session();
  const b = session("demo", randomUUID(), second);
  await a.say(request());
  await b.say(request({ provider: "Robin", name: "Another Customer", phone: "07700900122" }));
  for (const result of await Promise.all([a.say("confirm"), b.say("confirm")])) reference(result);
  const c = session();
  const d = session("demo", randomUUID(), second);
  await c.say(request({ date: tuesday }));
  await d.say(request({ date: tuesday, provider: "Robin" }));
  const results = await Promise.all([c.say("confirm"), d.say("confirm")]);
  assert.equal(results.filter(({ reply }) => /reference is/.test(reply)).length, 1);
  assert.equal((await records()).length, 3);
});

integration("reschedules the original appointment across turns, handles self-overlap and rejects an outdated cancellation", async () => {
  const a = session();
  await a.say(request());
  const ref = reference(await a.say("confirm"));
  const before = (await records())[0];
  const b = session();
  const stale = await b.say("cancel " + ref);
  assert.ok(stale.confirmationToken, stale.reply);
  const c = session();
  assert.match((await c.say(`move my appointment to date=${tuesday}`)).reply, /reference/);
  assert.match((await c.say(`${ref}; date=${tuesday}`)).reply, /appointment time/);
  const edited = await c.say("time=11:00");
  assert.match(edited.reply, /Move your appointment.*10am.*11am/);
  assert.equal((await records())[0].date, monday);
  assert.equal(reference(await c.say("confirm")), ref);
  const [moved] = await records();
  assert.deepEqual([moved.id, moved.date, moved.time, moved.client_id], [before.id, tuesday, "11:00", before.client_id]);
  assert.match((await b.say("confirm")).reply, /original appointment has changed/);
  const overlap = await c.say("reschedule; time=11:30");
  assert.ok(overlap.confirmationToken, overlap.reply);
  assert.match((await c.say("confirm")).reply, /rescheduled/);
  assert.equal((await records()).length, 1);
});

integration("cancels only after confirmation; decline keeps the slot and cancellation releases it", async () => {
  const chat = session();
  await chat.say(request());
  const ref = reference(await chat.say("confirm"));
  const cancel = await chat.say("cancel " + ref);
  assert.equal((await records())[0].status, "booked");
  await chat.say("no");
  await chat.say("confirm", cancel.confirmationToken);
  assert.equal((await records())[0].status, "booked");
  const c = session();
  await c.say("cancel " + ref);
  assert.match((await c.say("confirm")).reply, /has been cancelled/);
  assert.equal((await records())[0].status, "cancelled");
  assert.match((await session().say("cancel " + ref)).reply, /couldn’t verify/);
  assert.ok((await session().say(request())).confirmationToken);
});

integration("rolls back unsuccessful saves and reschedules without success or notifications", async () => {
  const a = session();
  await a.say(request());
  await pool.query(`CREATE OR REPLACE FUNCTION reject_booking() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'test write failure'; END $$;
    CREATE TRIGGER reject_booking BEFORE INSERT OR UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION reject_booking();`);
  try {
    assert.equal((await a.say("confirm")).status, 500);
    assert.equal((await records()).length, 0);
    assert.equal((await records("clients")).length, 0);
    assert.equal(notices.length, 0);
  } finally {
    await pool.query("DROP TRIGGER reject_booking ON bookings");
  }
  const ref = reference(await a.say("confirm"));
  const b = session();
  assert.ok((await b.say(`reschedule ${ref}; time=11:00`)).confirmationToken);
  const c = session();
  await c.say(request({ time: "11:00", name: "Another Customer", phone: "07700900122" }));
  reference(await c.say("confirm"));
  assert.match((await b.say("confirm")).reply, /unavailable/);
  assert.equal((await records())[0].time, "10:00");
});

integration("expires drafts and tolerates mocked model outages without modifying bookings", async () => {
  const a = session();
  const quote = await a.say(request());
  await pool.query("UPDATE zyra_chat_sessions SET expires_at = now() - interval '1 minute'");
  assert.match((await a.say("confirm", quote.confirmationToken)).reply, /latest/);
  assert.equal((await records()).length, 0);
  failInterpretation = true;
  assert.equal((await a.say(request())).status, 503);
  failInterpretation = false;
  assert.ok((await a.say(request())).confirmationToken);
});

integration("invalidates an older quote even when the model fails to read the edit", async () => {
  const a = session();
  const original = await a.say(request());
  failInterpretation = true;
  assert.equal((await a.say("time=11:00")).status, 503);
  assert.match((await a.say("confirm", original.confirmationToken)).reply, /latest/);
  assert.equal((await records()).length, 0);
  failInterpretation = false;
  const fresh = await a.say("time=11:00");
  assert.match(fresh.reply, /11am/);
});

integration("retains a reschedule destination provided before the reference", async () => {
  const a = session();
  await a.say(request());
  const ref = reference(await a.say("confirm"));
  const b = session();
  assert.match((await b.say(`reschedule; date=${tuesday}; time=14:00`)).reply, /reference/);
  assert.match((await b.say(ref)).reply, /Tuesday.*2pm/);
  await b.say("confirm");
  assert.equal((await records())[0].date, tuesday);
});

integration("fails closed without opening hours and honors persisted duration after a catalog edit", async () => {
  const a = session();
  await a.say(request());
  await a.say("confirm");
  await pool.query("UPDATE services SET duration_minutes = 15 WHERE id = 1");
  assert.match((await session().say(request({ time: "10:30", name: "Taylor Reed", phone: "07700900888" }))).reply, /unavailable/);
  const b = session();
  await b.say(request({ time: "11:00" }));
  await pool.query("UPDATE businesses SET booking_hours = NULL WHERE id = 1");
  assert.match((await b.say("confirm")).reply, /no suitable/);
  assert.equal((await records()).length, 1);
});

integration("accepts only one of two simultaneous cancellation and reschedule confirmations", async () => {
  const a = session();
  await a.say(request());
  const ref = reference(await a.say("confirm"));
  const b = session();
  const c = session("demo", randomUUID(), second);
  assert.ok((await b.say("cancel " + ref)).confirmationToken);
  assert.ok((await c.say(`reschedule ${ref}; date=${tuesday}; time=14:00`)).confirmationToken);
  const replies = await Promise.all([b.say("confirm"), c.say("confirm")]);
  assert.equal(replies.filter(({ reply }) => /has been cancelled|is rescheduled/.test(reply)).length, 1);
  assert.equal(replies.filter(({ reply }) => /appointment has changed/.test(reply)).length, 1);
  assert.equal((await records()).length, 1);
});

integration("keeps the original booking on failed reschedule and cancellation writes and allows a safe retry", async () => {
  const a = session();
  await a.say(request());
  const ref = reference(await a.say("confirm"));
  const b = session();
  await b.say(`reschedule ${ref}; provider=Robin; time=10:30`);
  const c = session();
  await c.say("cancel " + ref);
  await pool.query(`CREATE OR REPLACE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'test update failure'; END $$;
    CREATE TRIGGER reject_change BEFORE UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION reject_change();`);
  try {
    assert.equal((await b.say("confirm")).status, 500);
    assert.equal((await c.say("confirm")).status, 500);
    const [unchanged] = await records();
    assert.deepEqual([unchanged.status, unchanged.provider_id, unchanged.time], ["booked", 1, "10:00"]);
  } finally {
    await pool.query("DROP TRIGGER reject_change ON bookings");
  }
  assert.match((await b.say("confirm")).reply, /rescheduled.*Robin.*10:30am/);
  assert.match((await c.say("confirm")).reply, /has changed/);
  assert.equal(notices.length, 1);
});

integration("does not disclose current tokens on stale, missing or incorrectly named confirmation", async () => {
  const chat = session();
  const quote = await chat.say(request());
  for (const given of [null, randomUUID()]) {
    assert.equal((await chat.say("confirm", given)).confirmationToken, undefined);
  }
  assert.equal((await chat.say("confirm cancellation", quote.confirmationToken)).status, 409);
  assert.equal((await records()).length, 0);
  reference(await chat.say("confirm booking", quote.confirmationToken));
});

integration("rejects inherited confirmation state after a business slug is reassigned", async () => {
  const chat = session();
  const quote = await chat.say(request());
  await pool.query("UPDATE businesses SET slug = 'retired' WHERE id = 1");
  await pool.query("UPDATE businesses SET slug = 'demo' WHERE id = 2");
  assert.match((await chat.say("confirm", quote.confirmationToken)).reply, /latest booking summary/);
  assert.equal((await records()).length, 0);
});

integration("requires a reference when multiple targets are possible and ignores negated actions", async () => {
  const chat = session();
  await chat.say(request());
  const first = reference(await chat.say("confirm"));
  await chat.say(request({ date: tuesday }));
  const secondRef = reference(await chat.say("confirm"));
  assert.match((await chat.say("do not cancel")).reply, /No changes/);
  assert.equal((await chat.say("cancel")).confirmationToken, undefined);
  assert.match((await chat.say(`cancel ${first} or ${secondRef}`)).reply, /only the booking reference/);
  const cancel = await chat.say(first);
  assert.ok(cancel.confirmationToken);
  assert.match((await chat.say("confirm cancellation")).reply, /has been cancelled/);
  assert.deepEqual((await records()).map(({ status }) => status), ["cancelled", "booked"]);
});

integration("keeps saved intervals stable after changing the business timezone and rejects conflicting retries", async () => {
  const chat = session();
  const quote = await chat.say(request());
  const ref = reference(await chat.say("confirm"));
  await pool.query("UPDATE businesses SET timezone = 'Europe/Paris' WHERE id = 1");
  assert.match((await session().say(request({ time: "11:00" }))).reply, /unavailable/);
  const other = session();
  assert.match((await other.say("cancel " + ref)).reply, /10am \(Europe\/London\)/);
  assert.match((await other.say("confirm")).reply, /has been cancelled/);
  assert.match((await chat.say("confirm", quote.confirmationToken)).reply, /already processed.*since changed/);
  assert.equal((await records())[0].booking_starts_at.toISOString(), "2027-01-04T10:00:00.000Z");
});

integration("handles off-grid openings, adjacent windows, and typed legacy seconds", async () => {
  await pool.query(`UPDATE businesses SET booking_hours = '{"mon":[["09:07","09:20"],["09:20","10:10"]]}' WHERE id = 1`);
  const quote = await session().say("next available; service=Assessment; provider=Alex; name=Jamie Lee; phone=07700900111");
  assert.match(quote.reply, /9:07am/);
  await pool.query(`INSERT INTO bookings (business_id, provider_id, service, date, time)
    VALUES (1, 1, 'Consultation', '${monday}', '09:07:30')`);
  assert.match((await session().say(request({ time: "09:37", service: "Consultation" }))).reply, /unavailable/);
  assert.ok((await session().say(request({ time: "09:38", service: "Consultation" }))).confirmationToken);
});

integration("handles older phone uniqueness constraints without attaching a different client", async () => {
  await pool.query("ALTER TABLE clients ADD CONSTRAINT test_legacy_phone UNIQUE (business_id, phone)");
  await pool.query("INSERT INTO clients (business_id, name, phone) VALUES (1, 'Other Person', '07700900111')");
  try {
    const chat = session();
    await chat.say(request());
    const result = await chat.say("confirm");
    assert.equal(result.status, 200);
    assert.match(result.reply, /verify your customer details/);
    assert.equal((await records()).length, 0);
    assert.equal((await records("clients")).length, 1);
  } finally {
    await pool.query("ALTER TABLE clients DROP CONSTRAINT test_legacy_phone");
  }
});

integration("invalidates a previously valid time when an invalid correction was missed by the model", async () => {
  const chat = session();
  const quote = await chat.say(request());
  assert.match((await chat.say("Actually at 25:00")).reply, /appointment time/);
  await chat.say("confirm", quote.confirmationToken);
  assert.equal((await records()).length, 0);
});

integration("rehearses migration and booking writes with native PostgreSQL date, time and status types", async () => {
  const typedSchema = schema + "_typed";
  await admin.query(`CREATE SCHEMA ${typedSchema}`);
  const typed = new pg.Pool({
    connectionString: url, ssl: false,
    options: `-c search_path=${typedSchema} -c datestyle=German,DMY`,
  });
  const app = createApp({ pool: typed, interpret, clock: () => now, allowedOrigins: ["https://staging.example"] })
    .listen(0, "127.0.0.1");
  try {
    await once(app, "listening");
    await typed.query(await readFile(new URL("./legacy-schema.sql", import.meta.url), "utf8"));
    await typed.query(`
      CREATE TYPE appointment_status AS ENUM ('booked', 'cancelled');
      ALTER TABLE bookings ALTER COLUMN date TYPE date USING date::date,
        ALTER COLUMN time TYPE time USING time::time,
        ALTER COLUMN status TYPE appointment_status USING status::appointment_status;
    `);
    const migration = await readFile(new URL("../db/booking-audit.sql", import.meta.url), "utf8");
    await typed.query(migration);
    await typed.query(migration);
    await typed.query(`
      INSERT INTO businesses (slug, name, timezone, locale, booking_hours) VALUES
      ('demo', 'Test', 'Europe/London', 'en-GB', '{"mon":[["09:00","17:00"]]}');
      INSERT INTO services (business_id, name, price_cents, duration_minutes) VALUES (1, 'Assessment', 4950, 60);
      INSERT INTO providers (business_id, name) VALUES (1, 'Alex');
      INSERT INTO provider_services VALUES (1, 1);
    `);
    const blocked = await fetch(`http://127.0.0.1:${app.address().port}/chat`, {
      method: "OPTIONS", headers: { Origin: "https://another.example", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(blocked.status, 403);
    const chat = session("demo", randomUUID(), app);
    await chat.say(request());
    const ref = reference(await chat.say("confirm"));
    assert.match((await session("demo", randomUUID(), app).say(request({ time: "10:30" }))).reply, /unavailable/);
    await assert.rejects(typed.query("UPDATE bookings SET booking_ends_at = booking_starts_at"), { code: "23514" });
    assert.ok((await chat.say("cancel " + ref)).confirmationToken);
    assert.match((await chat.say("confirm")).reply, /has been cancelled/);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await typed.end();
    await admin.query(`DROP SCHEMA ${typedSchema} CASCADE`);
  }
});

integration("offers spaced alternatives while keeping the earliest available minute", async () => {
  const first = session();
  await first.say(request({ time: "09:07", service: "Consultation" }));
  reference(await first.say("confirm"));
  const result = await session().say(request({ time: "09:30", service: "Consultation" }));
  assert.match(result.reply, /9:37am.*9:52am.*10:07am/);
  assert.equal(result.confirmationToken, undefined);
  await pool.query(`UPDATE businesses SET booking_hours = '{"mon":[["09:07","10:10"]]}' WHERE id = 1`);
  const narrow = await session().say(request({ time: "09:30", service: "Consultation" }));
  assert.match(narrow.reply, /9:37am/);
  assert.doesNotMatch(narrow.reply, /9:38am|9:39am/);
});

integration("keeps explicit booking instructions and excludes standalone timezone context from notes", async () => {
  const chat = session("other");
  const bookingRequest = request({ provider: "Alex" });
  const timezoneOnly = await chat.say(bookingRequest + "; notes=New York time.");
  assert.doesNotMatch(timezoneOnly.reply, /Notes:/);
  const actual = await chat.say("notes=Please use the side door.");
  assert.match(actual.reply, /Notes: Please use the side door\. Reply/);
  const followup = await chat.say("notes=New York time");
  assert.match(followup.reply, /Notes: Please use the side door/);
  reference(await chat.say("confirm"));
  assert.equal((await records())[0].notes, "Please use the side door.");
});

integration("rejects an invalid confirmation even while the business row is locked", async () => {
  const chat = session();
  const quote = await chat.say(request());
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT id FROM businesses WHERE slug = 'demo' FOR UPDATE");
    const response = await fetch(`http://127.0.0.1:${server.address().port}/chat`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "confirm", businessSlug: "demo", sessionId: chat.id, confirmationToken: randomUUID() }),
      signal: AbortSignal.timeout(1500),
    });
    assert.match((await response.json()).reply, /latest booking summary/);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  reference(await chat.say("confirm", quote.confirmationToken));
});

integration("owner calendar requires a single-use login and live tenant membership", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Synthetic operator'), ('Synthetic staff');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (2, 1, 'staff');
    INSERT INTO clients (business_id, name, phone)
      VALUES (1, 'Synthetic customer', '07700900123'), (2, 'Other customer', '07700900124');
    INSERT INTO bookings (business_id, provider_id, client_id, service, date, time, status)
      VALUES (1, 1, 1, 'Legacy visit', '${monday}', '09:00', 'booked'),
             (2, 3, 2, 'Other tenant', '${monday}', '09:00', 'booked'),
             (1, 1, 2, 'Cancelled visit', '${monday}', '16:00', 'cancelled');
    INSERT INTO bookings (business_id, provider_id, service, date, time, status,
                          booking_starts_at, booking_ends_at, booking_timezone)
      VALUES (1, 1, 'Overnight visit', '2027-01-03', '23:30', 'booked',
              '2027-01-03T23:30Z', '2027-01-04T00:30Z', 'Europe/London');
  `);
  const code = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO owner_login_codes VALUES ($1, 1, now() + interval '10 minutes')",
    [createHash("sha256").update(code).digest("hex")]);
  const owner = createApp({ pool, interpret, ownerDashboard: true }).listen(0, "127.0.0.1");
  await once(owner, "listening");
  const url = `http://127.0.0.1:${owner.address().port}/owner/api`;
  const bounds = `?start=${monday}&end=${tuesday}`;
  const login = (site, loginCode = code) => fetch(url + "/session", {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": site },
    body: JSON.stringify({ code: loginCode }),
  });
  try {
    assert.equal((await fetch(url + "/businesses")).status, 401);
    assert.equal((await login("cross-site")).status, 403);
    const attempts = await Promise.all([login("same-origin"), login("same-origin")]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [204, 401]);
    const header = attempts.find(({ status }) => status === 204).headers.get("set-cookie");
    assert.match(header, /HttpOnly.*Secure.*SameSite=Strict/);
    const headers = { Cookie: header.split(";")[0] };
    const getOwner = (path) => fetch(url + path, { headers });
    const editsDisabled = await fetch(url + "/businesses/demo/bookings/1/changes", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ action: "cancel", reason: "customer_request" }),
    });
    assert.equal(editsDisabled.status, 404);
    const businesses = await (await getOwner("/businesses")).json();
    assert.deepEqual(businesses.businesses.map(({ slug }) => slug), ["demo"]);
    assert.equal((await getOwner("/businesses/other/calendar" + bounds)).status, 404);
    assert.equal((await getOwner("/businesses/demo/calendar?start=2027-01-04&end=2027-03-04")).status, 400);
    const response = await getOwner("/businesses/demo/calendar" + bounds);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const calendar = await response.json();
    assert.deepEqual(calendar.bookings.map(({ service }) => service).sort(), ["Legacy visit", "Overnight visit"]);
    assert.ok(calendar.bookings.every((row) =>
      ["phone", "client_id", "notes", "zyra_reference"].every((field) => !(field in row))));
    const ownProvider = await (await getOwner("/businesses/demo/calendar" + bounds + "&provider=1")).json();
    assert.equal(ownProvider.bookings.length, 2);
    assert.ok(ownProvider.bookings.every(({ provider_id }) => provider_id === 1));
    const filtered = await (await getOwner("/businesses/demo/calendar" + bounds + "&provider=3")).json();
    assert.deepEqual(filtered.bookings, []);
    const cancelled = await (await getOwner("/businesses/demo/calendar" + bounds + "&cancelled=true")).json();
    assert.equal(cancelled.bookings.length, 3);
    const contactPath = "/businesses/demo/bookings/1/contact";
    assert.equal((await fetch(url + contactPath)).status, 401);
    const contactResponse = await getOwner(contactPath);
    assert.equal(contactResponse.headers.get("cache-control"), "no-store");
    assert.deepEqual(await contactResponse.json(), { name: "Synthetic customer", phone: "07700900123" });
    assert.equal((await getOwner("/businesses/demo/bookings/2/contact")).status, 404);
    assert.equal((await getOwner("/businesses/other/bookings/2/contact")).status, 404);
    assert.deepEqual(await (await getOwner("/businesses/demo/bookings/3/contact")).json(),
      { name: null, phone: null });
    const staffLogin = await login("same-origin", await issueOwnerCode(pool, 2));
    const staffHeaders = { Cookie: staffLogin.headers.get("set-cookie").split(";")[0] };
    assert.equal((await fetch(url + "/businesses/demo/calendar" + bounds, { headers: staffHeaders })).status, 200);
    assert.equal((await fetch(url + contactPath, { headers: staffHeaders })).status, 404);
    await pool.query("UPDATE owner_memberships SET role = 'staff' WHERE account_id = 1");
    assert.equal((await getOwner(contactPath)).status, 404);
    await pool.query("DELETE FROM owner_memberships WHERE account_id = 1");
    assert.equal((await getOwner("/businesses/demo/calendar" + bounds)).status, 404);
    const logout = await fetch(url + "/session", { method: "DELETE", headers: { ...headers, "Sec-Fetch-Site": "same-origin" } });
    assert.equal(logout.status, 204);
    assert.equal((await getOwner("/businesses")).status, 401);
  } finally {
    await new Promise((resolve) => owner.close(resolve));
    await pool.query("DROP TABLE owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});


integration("operator access rotates codes, purges expired credentials and revokes active sessions", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  try {
    await pool.query(`
      INSERT INTO owner_accounts (label) VALUES ('First operator'), ('Second operator'), ('Unassigned');
      INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (2, 2, 'staff');
    `);
    await assert.rejects(issueOwnerCode(pool, 3), /no business memberships/);
    const oldCode = await issueOwnerCode(pool, 1);
    const otherCode = await issueOwnerCode(pool, 2);
    const freshCode = await issueOwnerCode(pool, 1);
    const { rows: codes } = await pool.query("SELECT token_digest FROM owner_login_codes ORDER BY account_id");
    assert.deepEqual(codes.map(({ token_digest }) => token_digest), [ownerTokenDigest(freshCode), ownerTokenDigest(otherCode)]);
    assert.notEqual(oldCode, freshCode);
    await pool.query(`
      INSERT INTO owner_login_codes VALUES ('expired-code', 1, now() - interval '1 minute');
      INSERT INTO owner_sessions VALUES
        ('expired-session', 1, now() - interval '1 minute'),
        ('first-session', 1, now() + interval '1 hour'),
        ('second-session', 2, now() + interval '1 hour');
    `);
    await expireOwnerAccess(pool);
    assert.equal((await pool.query("SELECT 1 FROM owner_login_codes WHERE token_digest = 'expired-code'")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM owner_sessions WHERE token_digest = 'expired-session'")).rowCount, 0);
    assert.deepEqual(await revokeOwnerAccess(pool, 1), { codes: 1, sessions: 1 });
    assert.equal((await pool.query("SELECT 1 FROM owner_sessions WHERE account_id = 2")).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM owner_memberships WHERE account_id = 1")).rowCount, 1);
  } finally {
    await pool.query("DROP TABLE owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});


integration("owner migration failure rolls back new tables without changing the booking schema", async () => {
  await pool.query("CREATE TABLE owner_sessions (sentinel text)");
  const migration = await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8");
  const connection = await pool.connect();
  try {
    await assert.rejects(connection.query(migration), { code: "42P07" });
    await connection.query("ROLLBACK");
    const { rows: [state] } = await connection.query(
      `SELECT to_regclass('owner_accounts') IS NULL AS rolled_back,
              to_regclass('zyra_chat_sessions') IS NOT NULL AS booking_schema,
              EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = current_schema() AND table_name = 'owner_sessions'
                        AND column_name = 'sentinel') AS existing_table_preserved`
    );
    assert.deepEqual(state, { rolled_back: true, booking_schema: true, existing_table_preserved: true });
  } finally {
    connection.release();
    await pool.query("DROP TABLE owner_sessions");
  }
});

integration("staging owner runner verifies real permissions and cleans only its credentials", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  const owner = createApp({ pool, interpret, ownerDashboard: true }).listen(0, "127.0.0.1");
  await once(owner, "listening");
  try {
    await pool.query(`
      UPDATE businesses SET slug = 'zyra-test-salon' WHERE id = 1;
      UPDATE businesses SET slug = 'zyra-staging-booking-audit' WHERE id = 2;
      UPDATE providers SET name = 'Alex Fixture' WHERE id = 3;
      INSERT INTO owner_accounts (label) VALUES ('Staging Calendar Owner'), ('Staging Calendar Staff');
      INSERT INTO owner_memberships VALUES (1, 2, 'owner'), (2, 2, 'staff');
      INSERT INTO owner_login_codes VALUES ('existing-code', 2, now() + interval '1 minute');
      INSERT INTO owner_sessions VALUES ('existing-session', 2, now() + interval '1 minute');
      INSERT INTO clients (business_id, name, phone)
      VALUES (2, 'Taylor Fixture', '07700900123'), (2, 'Morgan Fixture', '07700900124');
      INSERT INTO bookings (business_id, client_id, provider_id, service, date, time, status, booking_duration_minutes,
                            booking_price_cents, booking_price_currency, booking_starts_at, booking_ends_at, booking_timezone)
      SELECT 2, id, 3, 'Synthetic Consultation', '2027-01-04', '10:30', 'cancelled', 45, 5900, 'USD',
             '2027-01-04T15:30Z', '2027-01-04T16:15Z', 'America/New_York'
      FROM clients WHERE business_id = 2;
    `);
    const evidence = [];
    await runOwnerRegression({ pool, baseUrl: `http://127.0.0.1:${owner.address().port}`, report: (line) => evidence.push(line) });
    assert.equal(evidence.length, 4);
    assert.match(evidence[2], /direct server-side staff denial/);
    assert.deepEqual((await pool.query("SELECT token_digest FROM owner_login_codes")).rows, [{ token_digest: "existing-code" }]);
    assert.deepEqual((await pool.query("SELECT token_digest FROM owner_sessions")).rows, [{ token_digest: "existing-session" }]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM bookings")).rows[0].n, 2);
  } finally {
    await new Promise((resolve) => owner.close(resolve));
    await pool.query("DROP TABLE owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});


integration("a shared booking mutation makes no write if its quote expires during the lock wait", async () => {
  const chat = session();
  assert.ok((await chat.say(request())).confirmationToken);
  const { rows: [{ details }] } = await pool.query(
    "SELECT state->'pending'->'details' AS details FROM zyra_chat_sessions WHERE session_id = $1", [chat.id]
  );
  const first = await pool.connect();
  const second = await secondPool.connect();
  try {
    await first.query("BEGIN");
    await first.query("SELECT id FROM businesses WHERE id = 1 FOR UPDATE");
    await second.query("BEGIN");
    const expiresAt = Date.now() + 200;
    const mutation = commitBookingChange(second, { id: 1, slug: "demo" }, details, () => now, expiresAt);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await first.query("COMMIT");
    assert.deepEqual(await mutation, { kind: "expired" });
    await second.query("COMMIT");
    assert.deepEqual(await records(), []);
    assert.deepEqual(await records("clients"), []);
  } finally {
    await first.query("ROLLBACK");
    await second.query("ROLLBACK");
    first.release();
    second.release();
  }
});

integration("owner mutations authorize at confirmation, race with chat and audit atomically", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../db/owner-booking-changes.sql", import.meta.url), "utf8"));
  const ownerApp = createApp({ pool: secondPool, interpret, ownerDashboard: true, ownerBookingChanges: true, clock: () => now })
    .listen(0, "127.0.0.1");
  await once(ownerApp, "listening");
  const url = `http://127.0.0.1:${ownerApp.address().port}/owner/api`;
  const origin = "same-origin";
  const reason = "customer_request";
  async function post(cookie, endpoint, payload, site = origin) {
    return fetch(url + endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": site, Cookie: cookie },
      body: JSON.stringify(payload),
    });
  }
  async function signIn(id) {
    const result = await post("", "/session", { code: await issueOwnerCode(pool, id) });
    assert.equal(result.status, 204);
    return result.headers.get("set-cookie").split(";")[0];
  }
  async function preview(cookie, path, changes) {
    const result = await post(cookie, path, { reason, ...changes });
    assert.equal(result.status, 201);
    return result.json();
  }
  try {
    await pool.query(`
      INSERT INTO owner_accounts (label) VALUES ('Owner'), ('Staff');
      INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (2, 1, 'staff');
    `);
    const owner = await signIn(1);
    const sameAccount = await signIn(1);
    const staff = await signIn(2);
    const original = session();
    await original.say(request() + "; notes=Use side door.");
    reference(await original.say("confirm"));
    const path = "/businesses/demo/bookings/1/changes";
    const confirmation = path + "/confirm";

    assert.equal((await post("", path, { action: "cancel", reason })).status, 401);
    assert.equal((await post(owner, path, { action: "cancel", reason }, "cross-site")).status, 403);
    assert.equal((await post(staff, path, { action: "cancel", reason })).status, 404);
    assert.equal((await post(owner, path.replace("/demo/", "/other/"), { action: "cancel", reason })).status, 404);
    assert.equal((await post(owner, path, { action: "reschedule", date: monday, time: "9:5", reason })).status, 400);

    const staleCancel = await preview(owner, path, { action: "cancel" });
    const move = await preview(owner, path, { action: "reschedule", date: monday, time: "11:00" });
    assert.deepEqual(move.proposed, { date: monday, time: "11:00", timezone: "Europe/London", duration: 60, price: "GBP 49.50" });
    assert.equal((await records())[0].time, "10:00");
    assert.equal((await post(sameAccount, confirmation, { token: move.token })).status, 404);
    assert.equal((await post(staff, confirmation, { token: move.token })).status, 404);
    await pool.query("UPDATE owner_memberships SET role = 'staff' WHERE account_id = 1");
    assert.equal((await post(owner, confirmation, { token: move.token })).status, 404);
    await pool.query("UPDATE owner_memberships SET role = 'owner' WHERE account_id = 1");

    const competing = session();
    assert.ok((await competing.say(request({ time: "11:00", name: "Jordan Vale", phone: "07700900999" }))).confirmationToken);
    const [ownerResult, chatResult] = await Promise.all([
      post(owner, confirmation, { token: move.token }), competing.say("confirm"),
    ]);
    const ownerWon = ownerResult.status === 200;
    assert.ok(ownerWon || ownerResult.status === 409);
    assert.equal(/reference is/.test(chatResult.reply), !ownerWon);
    assert.equal((await records()).filter(({ time }) => time === "11:00").length, 1);

    const target = ownerWon ? move : await preview(owner, path, { action: "reschedule", date: monday, time: "14:00" });
    if (!ownerWon) assert.equal((await post(owner, confirmation, { token: target.token })).status, 200);
    assert.equal((await post(owner, confirmation, { token: target.token })).status, 200);
    assert.equal((await post(owner, confirmation, { token: staleCancel.token })).status, 409);
    const [moved] = await records();
    assert.equal(moved.time, ownerWon ? "11:00" : "14:00");
    assert.equal(moved.notes, "Use side door.");
    const audit = await records("owner_booking_audit");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_account_id, "1");
    assert.equal(audit[0].before_state.local_time, "10:00");
    assert.equal(audit[0].after_state.local_time, moved.time);
    assert.equal(audit[0].reason, reason);
    assert.ok(!("client_id" in audit[0].after_state));

    const cancel = await preview(owner, path, { action: "cancel" });
    assert.equal((await records())[0].status, "booked");
    await pool.query(`ALTER TABLE owner_booking_audit ADD CONSTRAINT fail_cancel CHECK (action <> 'cancel')`);
    assert.equal((await post(owner, confirmation, { token: cancel.token })).status, 500);
    assert.equal((await records())[0].status, "booked");
    await pool.query("ALTER TABLE owner_booking_audit DROP CONSTRAINT fail_cancel");
    assert.equal((await post(owner, confirmation, { token: cancel.token })).status, 200);
    assert.equal((await post(owner, confirmation, { token: cancel.token })).status, 200);
    assert.equal((await records())[0].status, "cancelled");
    assert.deepEqual((await records("owner_booking_audit")).map(({ action }) => action), ["reschedule", "cancel"]);
    assert.ok((await session().say(request({ time: moved.time, name: "Released Slot", phone: "07700900777" }))).confirmationToken);
  } finally {
    await new Promise((resolve) => ownerApp.close(resolve));
    await pool.query("DROP TABLE owner_booking_audit, owner_booking_intents, owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});

integration("staging edit runner exercises both channels and cancels only its fixtures", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../db/owner-booking-changes.sql", import.meta.url), "utf8"));
  await pool.query(`
    UPDATE businesses SET slug = 'zyra-staging-booking-audit', booking_hours = '{"wed":[["09:07","17:00"]]}' WHERE id = 2;
    UPDATE providers SET name = 'Alex Fixture' WHERE id = 3;
    UPDATE services SET name = 'Synthetic Consultation' WHERE id = 3;
    INSERT INTO owner_accounts (label) VALUES ('Staging Calendar Owner'), ('Staging Calendar Staff');
    INSERT INTO owner_memberships VALUES (1, 2, 'owner'), (2, 2, 'staff');
    INSERT INTO owner_login_codes VALUES ('preexisting-code', 2, now() + interval '1 hour');
  `);
  const live = createApp({ pool: secondPool, interpret, ownerDashboard: true, ownerBookingChanges: true, clock: () => now })
    .listen(0, "127.0.0.1");
  await once(live, "listening");
  try {
    const messages = [];
    await runOwnerEditsRegression({ pool, port: live.address().port, report: (line) => messages.push(line), clock: () => now });
    assert.equal(messages.length, 4);
    assert.match(messages[1], /produced one winner/);
    assert.ok((await records()).every(({ status }) => status === "cancelled"));
    assert.equal((await pool.query("SELECT 1 FROM owner_sessions")).rowCount, 0);
    assert.deepEqual((await pool.query("SELECT token_digest FROM owner_login_codes")).rows.map(({ token_digest }) => token_digest), ["preexisting-code"]);
    assert.equal((await pool.query("SELECT 1 FROM zyra_chat_sessions")).rowCount, 0);
  } finally {
    await new Promise((resolve) => live.close(resolve));
    await pool.query("DROP TABLE owner_booking_audit, owner_booking_intents, owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});

integration("managed sign-in verifies PKCE, nonce and signature, then enforces linked tenant membership", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../db/owner-managed-identity.sql", import.meta.url), "utf8"));
  const issuer = "https://identity.example";
  const relyingParty = "https://owners.example";
  const clientId = "owner-fixture";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const wrongSigner = (await generateKeyPair("RS256")).privateKey;
  const key = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256" };
  const redeemed = new Map();
  let exchanges = 0;
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Managed account'), ('Unassigned account');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner');
    INSERT INTO owner_identities (account_id, issuer, subject)
    VALUES (1, 'https://identity.example', 'linked-subject'),
           (2, 'https://identity.example', 'no-membership');
  `);
  const identityProvider = createOwnerIdentityProvider({
    OWNER_OIDC_ENABLED: "true", OWNER_OIDC_ISSUER: issuer, OWNER_OIDC_ORIGIN: relyingParty,
    OWNER_OIDC_CLIENT_ID: clientId, OWNER_OIDC_CLIENT_SECRET: "fixture-secret",
  }, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/.well-known/openid-configuration") {
      return Response.json({
        issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/keys", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (path === "/keys") return Response.json({ keys: [key] });
    assert.equal(path, "/token");
    exchanges++;
    const params = new URLSearchParams(options.body);
    const scenario = redeemed.get(params.get("code"));
    assert.ok(scenario);
    const basic = new Headers(options.headers).get("authorization");
    assert.ok(basic.startsWith("Basic "));
    const credentials = Buffer.from(basic.slice(6), "base64").toString("utf8");
    assert.deepEqual(credentials.split(":").map(decodeURIComponent), [clientId, "fixture-secret"]);
    assert.equal(params.get("redirect_uri"), relyingParty + "/owner/api/auth/oidc/callback");
    assert.equal(createHash("sha256").update(params.get("code_verifier")).digest("base64url"), scenario.challenge);
    const idToken = await new SignJWT({ nonce: scenario.badNonce ? "wrong" : scenario.nonce, email: "same@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: key.kid }).setIssuer(issuer).setAudience(clientId)
      .setIssuedAt().setExpirationTime("5 minutes").setSubject(scenario.subject)
      .sign(scenario.badSignature ? wrongSigner : privateKey);
    return Response.json({ access_token: "fixture-only", token_type: "Bearer", id_token: idToken });
  });
  const owner = createApp({ pool, interpret, ownerDashboard: true, ownerIdentityProvider: identityProvider })
    .listen(0, "127.0.0.1");
  await once(owner, "listening");
  const root = `http://127.0.0.1:${owner.address().port}/owner/api`;
  const call = (path, opts) => fetch(root + path, { ...opts, redirect: "manual" });

  async function begin(scenario = {}) {
    const start = await call("/auth/oidc/start", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(start.status, 200);
    const cookie = start.headers.get("set-cookie");
    assert.match(cookie, /^__Host-zyra-oidc=.*HttpOnly.*Secure.*SameSite=Lax/);
    const auth = new URL((await start.json()).authorizationUrl);
    assert.equal(auth.origin, issuer);
    assert.equal(auth.searchParams.get("response_type"), "code");
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("scope"), "openid");
    const state = auth.searchParams.get("state");
    const code = randomUUID();
    redeemed.set(code, { subject: "linked-subject", ...scenario, nonce: auth.searchParams.get("nonce"),
      challenge: auth.searchParams.get("code_challenge") });
    return { path: `/auth/oidc/callback?code=${code}&state=${state}`, headers: { Cookie: cookie.split(";")[0] }, state };
  }

  try {
    assert.deepEqual(await (await call("/auth/options")).json(), { managed: true, loginCodes: false });
    assert.equal((await call("/session", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" } })).status, 404);
    assert.equal((await call("/auth/oidc/start", { method: "POST", headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);

    const attempt = await begin();
    assert.equal((await call(attempt.path)).status, 400);
    assert.equal((await call(attempt.path.replace(attempt.state, "incorrect"), { headers: attempt.headers })).status, 400);
    assert.equal(exchanges, 0);
    const [first, replay] = await Promise.all([call(attempt.path, { headers: attempt.headers }), call(attempt.path, { headers: attempt.headers })]);
    assert.deepEqual([first.status, replay.status].sort(), [303, 400]);
    assert.equal(exchanges, 1);
    const accepted = first.status === 303 ? first : replay;
    assert.equal(accepted.headers.get("location"), "/owner/");
    const sessionCookie = accepted.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-zyra-owner="));
    assert.match(sessionCookie, /HttpOnly.*Secure.*SameSite=Strict/);
    const headers = { Cookie: sessionCookie.split(";")[0] };
    assert.deepEqual((await (await call("/businesses", { headers })).json()).businesses.map(({ slug }) => slug), ["demo"]);
    assert.equal((await call(`/businesses/other/calendar?start=${monday}&end=${tuesday}`, { headers })).status, 404);

    for (const scenario of [{ subject: "unlinked", result: "access" }, { subject: "no-membership", result: "access" },
      { badNonce: true, result: "failed" }, { badSignature: true, result: "failed" }]) {
      const flow = await begin(scenario);
      const rejected = await call(flow.path, { headers: flow.headers });
      assert.equal(rejected.headers.get("location"), "/owner/?signin=" + scenario.result);
      assert.ok(rejected.headers.getSetCookie().every((cookie) => !cookie.startsWith("__Host-zyra-owner=")));
    }

    const expired = await begin();
    await pool.query("UPDATE owner_oidc_attempts SET expires_at = clock_timestamp() - interval '1 second'");
    assert.equal((await call(expired.path, { headers: expired.headers })).status, 400);
    await expireOwnerIdentityAttempts(pool);
    assert.equal((await pool.query("SELECT 1 FROM owner_oidc_attempts")).rowCount, 0);
    await pool.query("DELETE FROM owner_identities WHERE subject = 'linked-subject'");
    assert.equal((await call("/businesses", { headers })).status, 401);
  } finally {
    await new Promise((resolve) => owner.close(resolve));
    await pool.query("DROP TABLE owner_oidc_attempts, owner_sessions, owner_identities, owner_login_codes, owner_memberships, owner_accounts");
  }
});
