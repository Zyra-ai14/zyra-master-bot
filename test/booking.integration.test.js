import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test, before, after, beforeEach } from "node:test";
import pg from "pg";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../index.js";
import { observeDatabasePool } from "../database-connection.js";
import { ChatQuotaExceeded, takeChatAdmission, takeModelAdmission } from "../chat-admission.js";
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
  assert.match(repeated.reply, /customer on the original appointment.*GBP/);
  assert.doesNotMatch(repeated.reply, /Jamie Lee|07700900111/);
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
    const csvPath = "/businesses/demo/calendar" + bounds + "&format=csv&provider=1";
    const exported = await getOwner(csvPath);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-disposition"), /^attachment;.*zyra-calendar-2027-01-04\.csv/);
    assert.match(exported.headers.get("content-type"), /^text\/csv/);
    assert.equal(exported.headers.get("cache-control"), "no-store");
    const csv = await exported.text();
    assert.match(csv, /Legacy visit/);
    assert.match(csv, /2027-01-03T23:30:00.000Z/);
    assert.doesNotMatch(csv, /Synthetic customer|07700900123|Cancelled visit|Other tenant/);
    assert.match(await (await getOwner(csvPath + "&cancelled=true")).text(), /Cancelled visit/);
    assert.equal((await getOwner(csvPath.replace("/demo/", "/other/"))).status, 404);
    assert.equal((await fetch(url + csvPath, { headers: staffHeaders })).status, 404);
    assert.equal((await fetch(url + csvPath)).status, 401);
    assert.equal((await getOwner(csvPath + "&format=json")).status, 400);

    await pool.query("UPDATE owner_memberships SET role = 'staff' WHERE account_id = 1");
    assert.equal((await getOwner(contactPath)).status, 404);
    assert.equal((await getOwner(csvPath)).status, 404);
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
    const historyPath = path.replace(/changes$/, "history");
    const history = (cookie, route = historyPath) => fetch(url + route, { headers: { Cookie: cookie } });
    const changes = await history(owner);
    assert.equal(changes.status, 200);
    assert.equal(changes.headers.get("cache-control"), "no-store");
    const { changes: entries } = await changes.json();
    assert.deepEqual(entries.map(({ action }) => action), ["cancel", "reschedule"]);
    assert.ok(entries.every((entry) => entry.reason === reason &&
      Number.isFinite(Date.parse(entry.occurred_at)) &&
      Object.keys(entry).sort().join(",") === "action,occurred_at,reason"));
    assert.equal((await history(staff)).status, 404);
    assert.equal((await history(owner, historyPath.replace("/demo/", "/other/"))).status, 404);
    assert.equal((await history("")).status, 401);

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
  await pool.query(await readFile(new URL("../db/owner-booking-changes.sql", import.meta.url), "utf8"));
  const issuer = "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_Fixture";
  const login = "https://zyra-staging-fixture.auth.eu-west-2.amazoncognito.com";
  const relyingParty = "https://reliable-patience-staging.up.railway.app";
  const clientId = "owner-fixture";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const wrongSigner = (await generateKeyPair("RS256")).privateKey;
  const key = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256" };
  const redeemed = new Map();
  let exchanges = 0;
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Managed account'), ('Unassigned account'), ('Managed staff');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (3, 1, 'staff');
    INSERT INTO owner_identities (account_id, issuer, subject)
    VALUES (1, '${issuer}', 'linked-subject'),
           (2, '${issuer}', 'no-membership'),
           (3, '${issuer}', 'staff-subject');
    INSERT INTO clients (business_id, name, phone) VALUES (1, 'Synthetic customer', '07700900123');
    INSERT INTO bookings (business_id, provider_id, client_id, service, date, time, status)
    VALUES (1, 1, 1, 'Legacy visit', '${monday}', '09:00', 'booked');
  `);
  const identityProvider = createOwnerIdentityProvider({
    OWNER_OIDC_ENABLED: "true", OWNER_OIDC_PROFILE: "cognito-staging", OWNER_LOGIN_CODES_ENABLED: "false",
    RAILWAY_ENVIRONMENT_NAME: "staging",
    OWNER_OIDC_ISSUER: issuer, OWNER_OIDC_ORIGIN: relyingParty,
    OWNER_OIDC_CLIENT_ID: clientId, OWNER_OIDC_CLIENT_SECRET: "fixture-secret",
  }, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/eu-west-2_Fixture/.well-known/openid-configuration") {
      return Response.json({
        issuer, authorization_endpoint: login + "/oauth2/authorize", token_endpoint: login + "/oauth2/token",
        jwks_uri: issuer + "/keys", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (path === "/eu-west-2_Fixture/keys") return Response.json({ keys: [key] });
    assert.equal(path, "/oauth2/token");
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
    const idToken = await new SignJWT({ nonce: scenario.badNonce ? "wrong" : scenario.nonce, email: "same@example.test", token_use: scenario.tokenUse ?? "id" })
      .setProtectedHeader({ alg: "RS256", kid: key.kid }).setIssuer(issuer).setAudience(clientId)
      .setIssuedAt().setExpirationTime("5 minutes").setSubject(scenario.subject)
      .sign(scenario.badSignature ? wrongSigner : privateKey);
    return Response.json({ access_token: "fixture-only", token_type: "Bearer", id_token: idToken });
  });
  const owner = createApp({ pool, interpret, ownerDashboard: true, ownerBookingChanges: true, ownerIdentityProvider: identityProvider })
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
    assert.equal(auth.origin, login);
    assert.equal(auth.searchParams.get("response_type"), "code");
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("scope"), "openid");
    assert.equal(auth.searchParams.get("prompt"), "login");
    const state = auth.searchParams.get("state");
    const code = randomUUID();
    redeemed.set(code, { subject: "linked-subject", ...scenario, nonce: auth.searchParams.get("nonce"),
      challenge: auth.searchParams.get("code_challenge") });
    return { path: `/auth/oidc/callback?code=${code}&state=${state}`, headers: { Cookie: cookie.split(";")[0] }, state };
  }

  async function completeSignIn(subject) {
    const flow = await begin({ subject });
    return call(flow.path, { headers: flow.headers });
  }

  async function checkStaffPermissions(session) {
    assert.equal(session.headers.get("location"), "/owner/");
    const cookie = session.headers.getSetCookie().find((value) => value.startsWith("__Host-zyra-owner="));
    const headers = { Cookie: cookie.split(";")[0] };
    const list = await call("/businesses", { headers });
    assert.deepEqual((await list.json()).businesses.map(({ slug, role }) => [slug, role]), [["demo", "staff"]]);
    const bounds = `?start=${monday}&end=${tuesday}`;
    assert.equal((await call("/businesses/demo/calendar" + bounds, { headers })).status, 200);
    assert.equal((await call("/businesses/other/calendar" + bounds, { headers })).status, 404);
    assert.equal((await call("/businesses/demo/bookings/1/contact", { headers })).status, 404);
    assert.equal((await call("/businesses/demo/bookings/1/changes", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ action: "cancel", reason: "customer_request" }),
    })).status, 404);
    return headers;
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
      { badNonce: true, result: "failed" }, { badSignature: true, result: "failed" }, { tokenUse: "access", result: "failed" }]) {
      const flow = await begin(scenario);
      const rejected = await call(flow.path, { headers: flow.headers });
      assert.equal(rejected.headers.get("location"), "/owner/?signin=" + scenario.result);
      assert.ok(rejected.headers.getSetCookie().every((cookie) => !cookie.startsWith("__Host-zyra-owner=")));
    }

    const contact = await call("/businesses/demo/bookings/1/contact", { headers });
    assert.equal(contact.status, 200);
    assert.deepEqual(await contact.json(), { name: "Synthetic customer", phone: "07700900123" });

    const staffHeaders = await checkStaffPermissions(await completeSignIn("staff-subject"));
    await pool.query("DELETE FROM owner_identities WHERE account_id = 3 AND issuer = $1 AND subject = $2", [issuer, "staff-subject"]);
    assert.equal((await call("/businesses", { headers: staffHeaders })).status, 401);
    assert.equal((await completeSignIn("staff-subject")).headers.get("location"), "/owner/?signin=access");
    assert.equal((await completeSignIn("replacement-staff-subject")).headers.get("location"), "/owner/?signin=access");
    await pool.query("INSERT INTO owner_identities (account_id, issuer, subject) VALUES (3, $1, $2)", [issuer, "replacement-staff-subject"]);
    await checkStaffPermissions(await completeSignIn("replacement-staff-subject"));
    assert.equal((await call("/businesses", { headers })).status, 200);

    const expired = await begin();
    await pool.query("UPDATE owner_oidc_attempts SET expires_at = clock_timestamp() - interval '1 second'");
    assert.equal((await call(expired.path, { headers: expired.headers })).status, 400);
    await expireOwnerIdentityAttempts(pool);
    assert.equal((await pool.query("SELECT 1 FROM owner_oidc_attempts")).rowCount, 0);
    const logout = await call("/session", { method: "DELETE", headers: { ...headers, "Sec-Fetch-Site": "same-origin" } });
    assert.equal(logout.status, 204);
    assert.equal((await call("/businesses", { headers })).status, 401);
    const relogin = await begin();
    const renewed = await call(relogin.path, { headers: relogin.headers });
    assert.equal(renewed.headers.get("location"), "/owner/");
    const renewedCookie = renewed.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-zyra-owner="));
    const renewedHeaders = { Cookie: renewedCookie.split(";")[0] };
    await pool.query("DELETE FROM owner_identities WHERE subject = 'linked-subject'");
    assert.equal((await call("/businesses", { headers: renewedHeaders })).status, 401);
    const unlinked = await begin();
    assert.equal((await call(unlinked.path, { headers: unlinked.headers })).headers.get("location"), "/owner/?signin=access");
    assert.equal((await call("/businesses", { headers })).status, 401);
  } finally {
    await new Promise((resolve) => owner.close(resolve));
    await pool.query("DROP TABLE owner_booking_audit, owner_booking_intents, owner_oidc_attempts, owner_sessions, owner_identities, owner_login_codes, owner_memberships, owner_accounts");
  }
});

integration("chat admission shares ceilings across pools and keeps confirmation available after model exhaustion", async () => {
  await pool.query(await readFile(new URL("../db/chat-admission.sql", import.meta.url), "utf8"));
  let calls = 0;
  let unavailable = false;
  const controlled = createApp({
    pool,
    clock: () => now,
    admitChat: () => {
      if (unavailable) throw new Error("fixture admission unavailable");
      return takeChatAdmission(secondPool, "requests", 5);
    },
    interpret: async (input) => {
      if (!await takeChatAdmission(secondPool, "model", 2)) throw new ChatQuotaExceeded();
      calls++;
      return interpret(input);
    },
  }).listen(0, "127.0.0.1");
  await once(controlled, "listening");
  const root = `http://127.0.0.1:${controlled.address().port}/chat`;
  const send = (sessionId, message, confirmationToken) => fetch(root, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, businessSlug: "demo", message, confirmationToken }),
  });

  try {
    const decisions = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      takeChatAdmission(i % 2 ? pool : secondPool, "requests", 3)));
    assert.equal(decisions.filter(Boolean).length, 3);
    await pool.query("TRUNCATE public.zyra_chat_admission");

    const sessionId = randomUUID();
    const quoteResponse = await send(sessionId, request());
    assert.equal(quoteResponse.status, 200);
    const { confirmationToken } = await quoteResponse.json();
    assert.ok(confirmationToken);

    assert.equal(await takeChatAdmission(pool, "model", 2), true);
    const exhausted = await send(randomUUID(), request());
    assert.equal(exhausted.status, 429);
    assert.equal(calls, 1);
    assert.equal((await send(sessionId, "confirm", confirmationToken)).status, 200);
    assert.equal((await pool.query("SELECT count(*)::int AS total FROM bookings")).rows[0].total, 1);
    assert.equal(calls, 1);

    unavailable = true;
    assert.equal((await send(randomUUID(), request())).status, 503);
    unavailable = false;
    assert.deepEqual(await Promise.all([
      takeChatAdmission(pool, "requests", 5), takeChatAdmission(secondPool, "requests", 5),
    ]), [true, true]);
    const rateLimited = await send(randomUUID(), request());
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get("retry-after"), "60");
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => controlled.close(resolve));
    await pool.query("DROP TABLE public.zyra_chat_admission");
  }
});

integration("an idle PostgreSQL connection loss is logged safely and the pool reconnects", async () => {
  const monitored = new pg.Pool({ connectionString: url, ssl: false, max: 1 });
  let received;
  const diagnostic = new Promise(resolve => { received = resolve; });
  observeDatabasePool(monitored, "fixture", received);
  let timeout;
  try {
    const { rows: [{ pid }] } = await monitored.query("SELECT pg_backend_pid() AS pid");
    const { rows: [{ stopped }] } = await admin.query("SELECT pg_terminate_backend($1) AS stopped", [pid]);
    assert.equal(stopped, true);
    const message = await Promise.race([
      diagnostic,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("missing idle pool diagnostic")), 5000); }),
    ]);
    assert.equal(message, "Idle PostgreSQL connection failed (fixture, 57P01)");
    const { rows: [{ pid: replacement }] } = await monitored.query("SELECT pg_backend_pid() AS pid");
    assert.notEqual(replacement, pid);
  } finally {
    clearTimeout(timeout);
    await monitored.end();
  }
});

integration("tenant model reservations preserve shared capacity when a single business exhausts its cap", async () => {
  for (const migration of ["chat-admission", "chat-tenant-model-admission"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  const limits = { model: 3, tenantModel: 2 };
  const observedBusinessIds = [];
  const controlled = createApp({
    pool, clock: () => now,
    interpret: async (input, businessId) => {
      if (!await takeModelAdmission(secondPool, limits, businessId)) throw new ChatQuotaExceeded();
      observedBusinessIds.push(businessId);
      return interpret(input);
    },
  }).listen(0, "127.0.0.1");
  await once(controlled, "listening");
  try {
    const decisions = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      takeModelAdmission(i % 2 ? pool : secondPool, limits, 1)));
    assert.equal(decisions.filter(Boolean).length, 2);
    assert.equal(await takeModelAdmission(pool, limits, 1), false);
    assert.equal(await takeModelAdmission(secondPool, limits, 2), true);
    assert.equal(await takeModelAdmission(pool, limits, 2), false);
    const shared = await pool.query("SELECT used FROM public.zyra_chat_admission WHERE bucket='model'");
    assert.deepEqual(shared.rows, [{ used: 3 }]);

    await pool.query("TRUNCATE public.zyra_chat_admission");
    await assert.rejects(takeModelAdmission(secondPool, limits, null), { code: "23502" });
    assert.equal((await pool.query("SELECT 1 FROM public.zyra_chat_admission")).rowCount, 0);

    await pool.query("TRUNCATE public.zyra_chat_tenant_model_admission");
    const first = session("demo", randomUUID(), controlled);
    assert.ok((await first.say(request())).confirmationToken);
    assert.equal((await session("demo", randomUUID(), controlled).say(request())).status, 200);
    assert.equal((await session("demo", randomUUID(), controlled).say(request())).status, 429);
    assert.equal((await session("other", randomUUID(), controlled).say(request())).status, 200);
    assert.equal((await first.say("confirm")).status, 200);
    assert.equal((await records()).length, 1);
    assert.deepEqual(observedBusinessIds, [1, 1, 2]);
  } finally {
    await new Promise(resolve => controlled.close(resolve));
    await pool.query("DROP TABLE public.zyra_chat_tenant_model_admission, public.zyra_chat_admission");
  }
});

integration("provider permissions, approval and booking writes share live tenant availability", async () => {
  for (const migration of ["owner-calendar", "owner-booking-changes", "provider-availability"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Owner'), ('Alex account'), ('Other staff'), ('Other owner');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (2, 1, 'staff'), (3, 1, 'staff'), (4, 2, 'owner');
  `);
  const app = createApp({ pool: secondPool, interpret, ownerDashboard: true, ownerBookingChanges: true,
    providerSchedules: true, clock: () => now }).listen(0, "127.0.0.1");
  await once(app, "listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const call = (cookie, path, method = "GET", body) => fetch(root + path, {
    method, headers: { Cookie: cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function login(account) {
    const result = await call("", "/session", "POST", { code: await issueOwnerCode(pool, account) });
    assert.equal(result.status, 204);
    return result.headers.get("set-cookie").split(";")[0];
  }
  const demo = "/businesses/demo";
  const alex = demo + "/schedules/1";
  const grants = demo + "/staff/2/permissions";
  const config = { providerId: 1, grant: true, edit_hours: true, manage_blocks: true, manage_leave: true, approve_own_leave: false };
  const search = (cookie, query) => call(cookie, demo + "/customers/search", "POST", { query });
  const current = async (cookie) => (await (await call(cookie, demo + "/schedules")).json()).providers.find(({ id }) => id === 1).availability;
  const update = (cookie, payload) => call(cookie, alex, "POST", payload);
  const hours = { mon: [["09:00", "12:00"], ["14:00", "16:00"]], tue: [["09:00", "17:00"]] };

  try {
    const [owner, staff, colleague, other] = await Promise.all([1, 2, 3, 4].map(login));
    assert.deepEqual((await (await call(staff, demo + "/schedules")).json()).providers, []);
    assert.equal((await update(staff, { action: "hours", hours, version: 0 })).status, 404);
    assert.equal((await call(other, demo + "/schedules")).status, 404);
    assert.equal((await call(owner, grants, "PUT", { ...config, providerId: 3 })).status, 404);
    assert.equal((await call(staff, grants, "PUT", config)).status, 404);
    assert.equal((await call(owner, grants, "PUT", config)).status, 204);
    assert.equal((await call(staff, demo + "/schedules/2", "POST", { action: "hours", hours, version: 0 })).status, 404);
    assert.equal((await update(staff, { action: "hours", hours, version: 0 })).status, 204);
    assert.equal((await update(staff, { action: "hours", hours: null, version: 0 })).status, 409);
    assert.equal((await session().say(request({ time: "13:00" }))).confirmationToken, undefined);
    assert.ok((await session().say(request({ time: "13:00", provider: "Robin" }))).confirmationToken);
    const first = session();
    assert.ok((await first.say(request())).confirmationToken);
    reference(await first.say("confirm"));
    assert.equal((await update(staff, { action: "hours", hours: { mon: [["11:00", "17:00"]] }, version: 1 })).status, 409);
    assert.equal((await records())[0].time, "10:00");

    assert.equal((await search(staff, "Jamie")).status, 404);
    assert.equal((await search(other, "Jamie")).status, 404);
    assert.equal((await call(owner, grants, "PUT", { can_search_customers: true, can_view_customer_contact: false })).status, 204);
    assert.deepEqual((await (await search(staff, "Jamie")).json()).customers, [{ id: 1, name: "Jamie Lee", phone: null }]);
    assert.deepEqual((await (await search(staff, "900111")).json()).customers, []);
    assert.equal((await call(staff, demo + "/bookings/1/contact")).status, 404);
    assert.equal((await search(colleague, "Jamie")).status, 404);
    assert.equal((await call(owner, grants, "PUT", { can_search_customers: true, can_view_customer_contact: true })).status, 204);
    assert.equal((await (await search(staff, "900111")).json()).customers[0].phone, "07700900111");
    assert.equal((await call(staff, demo + "/bookings/1/contact")).status, 200);
    assert.equal((await call(owner, grants, "PUT", { can_search_customers: false, can_view_customer_contact: false })).status, 204);
    assert.equal((await call(staff, demo + "/bookings/1/contact")).status, 404);

    const holiday = { action: "add", kind: "holiday", start: tuesday + "T00:00", end: "2027-01-06T00:00", version: 1 };
    assert.equal((await update(staff, holiday)).status, 204);
    const pending = (await current(staff)).blocks[0];
    assert.equal(pending.status, "pending");
    assert.equal((await update(staff, { action: "approve", blockId: pending.id, version: 2 })).status, 404);
    const tuesdayBooking = session();
    assert.ok((await tuesdayBooking.say(request({ date: tuesday, phone: "07700900112" }))).confirmationToken);
    reference(await tuesdayBooking.say("confirm"));
    const blocked = await update(owner, { action: "approve", blockId: pending.id, version: 2 });
    assert.equal(blocked.status, 409);
    assert.deepEqual((await blocked.json()).conflicts.map(({ id }) => id), [2]);
    assert.equal((await current(staff)).blocks[0].status, "pending");
    assert.equal((await records())[1].status, "booked");

    const change = demo + "/bookings/2/changes";
    const cancel = await call(owner, change, "POST", { action: "cancel", reason: "customer_request" });
    assert.equal(cancel.status, 201);
    assert.equal((await call(owner, change + "/confirm", "POST", { token: (await cancel.json()).token })).status, 200);
    assert.equal((await update(owner, { action: "approve", blockId: pending.id, version: 2 })).status, 204);
    assert.equal((await session().say(request({ date: tuesday }))).confirmationToken, undefined);
    const moveBlocked = await call(owner, demo + "/bookings/1/changes", "POST",
      { action: "reschedule", date: tuesday, time: "14:00", reason: "customer_request" });
    assert.equal(moveBlocked.status, 409);

    const ownerMove = await call(owner, demo + "/bookings/1/changes", "POST",
      { action: "reschedule", date: monday, time: "14:00", reason: "customer_request" });
    assert.equal(ownerMove.status, 201);
    assert.equal((await update(staff, { action: "add", kind: "blocked", start: monday + "T14:00", end: monday + "T15:00", version: 3 })).status, 204);
    assert.equal((await call(owner, demo + "/bookings/1/changes/confirm", "POST",
      { token: (await ownerMove.json()).token })).status, 409);
    assert.equal((await records())[0].time, "10:00");

    const race = session();
    assert.ok((await race.say(request({ time: "11:00", phone: "07700900113" }))).confirmationToken);
    const [scheduleWrite, confirm] = await Promise.all([
      update(staff, { action: "add", kind: "personal", start: monday + "T11:00", end: monday + "T12:00", version: 4 }),
      race.say("confirm"),
    ]);
    const booked = /reference is/.test(confirm.reply);
    assert.equal(scheduleWrite.status, booked ? 409 : 204);
    assert.equal((await records()).some(({ time, status }) => time === "11:00" && status === "booked"), booked);
    assert.equal((await call(owner, grants, "PUT", { ...config, edit_hours: false, approve_own_leave: true })).status, 204);
    const version = (await current(staff)).version;
    assert.equal((await update(staff, { action: "hours", hours: null, version })).status, 404);
    assert.equal((await update(staff, { action: "add", kind: "day_off",
      start: "2027-01-10T00:00", end: "2027-01-11T00:00", version })).status, 204);
    assert.equal((await current(staff)).blocks.find(({ kind }) => kind === "day_off").status, "approved");
    assert.equal((await call(owner, grants, "PUT", { providerId: 1, grant: false })).status, 204);
    assert.equal((await update(staff, { action: "hours", hours: null, version: 4 })).status, 404);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await pool.query(`DROP TABLE provider_schedule_grants, owner_booking_audit, owner_booking_intents,
      owner_sessions, owner_login_codes, owner_memberships, owner_accounts;
      ALTER TABLE providers DROP COLUMN availability, DROP CONSTRAINT providers_business_provider_key;`);
  }
});

integration("provider migration is additive, rolls back atomically and preserves baseline staging-shaped rows", async () => {
  const ownerSchema = await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8");
  const migration = await readFile(new URL("../db/provider-availability.sql", import.meta.url), "utf8");
  await pool.query(ownerSchema);
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Migration rehearsal');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner');
    INSERT INTO clients (business_id, name, phone) VALUES (1, 'Synthetic migration fixture', '07700900199');
    INSERT INTO bookings (business_id, provider_id, client_id, service, date, time, status)
    VALUES (1, 1, 1, 'Assessment', '${monday}', '10:00', 'booked'),
           (1, 1, 1, 'Assessment', '${monday}', '11:00', 'cancelled');
  `);
  const snapshot = async () => (await pool.query(`
    SELECT (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM bookings b) AS bookings,
           (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM clients c) AS clients,
           (SELECT jsonb_agg(to_jsonb(p) - 'availability' ORDER BY p.id) FROM providers p) AS providers,
           (SELECT jsonb_agg(to_jsonb(m) - 'can_search_customers' - 'can_view_customer_contact'
                             ORDER BY m.account_id, m.business_id) FROM owner_memberships m) AS members
  `)).rows[0];

  const before = await snapshot();
  const db = await pool.connect();
  try {
    await db.query("CREATE TABLE provider_schedule_grants (fixture int)");
    await assert.rejects(db.query(migration), { code: "42P07" });
    await db.query("ROLLBACK");
    assert.equal((await db.query(`SELECT count(*)::int AS added
      FROM information_schema.columns WHERE table_schema = current_schema()
      AND column_name IN ('availability', 'can_search_customers', 'can_view_customer_contact')`)).rows[0].added, 0);
    assert.deepEqual(await snapshot(), before);
    await db.query("DROP TABLE provider_schedule_grants");

    await db.query(migration);
    assert.deepEqual(await snapshot(), before);
    const providerDefaults = (await db.query("SELECT availability FROM providers ORDER BY id")).rows;
    assert.ok(providerDefaults.every(({ availability }) =>
      availability.hours === null && availability.version === 0 && availability.blocks.length === 0));
    assert.deepEqual((await db.query("SELECT can_search_customers, can_view_customer_contact FROM owner_memberships")).rows,
      [{ can_search_customers: false, can_view_customer_contact: false }]);
    assert.equal((await db.query("SELECT 1 FROM provider_schedule_grants")).rowCount, 0);

    await assert.rejects(db.query(migration), { code: "42701" });
    await db.query("ROLLBACK");
    assert.deepEqual(await snapshot(), before);
    assert.equal((await db.query("SELECT 1 FROM provider_schedule_grants")).rowCount, 0);
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    await db.query(`DROP TABLE IF EXISTS provider_schedule_grants;
      ALTER TABLE providers DROP COLUMN IF EXISTS availability, DROP CONSTRAINT IF EXISTS providers_business_provider_key;
      DROP TABLE owner_sessions, owner_login_codes, owner_memberships, owner_accounts;`);
    db.release();
  }
});

integration("published front desk replies and handover are tenant scoped and preserve explicit booking confirmation", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../db/front-desk-knowledge.sql", import.meta.url), "utf8"));
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Owner'), ('Staff'), ('Second owner');
    INSERT INTO owner_memberships VALUES (1, 1, 'owner'), (2, 1, 'staff'), (3, 2, 'owner');
  `);
  let modelCalls = 0;
  const app = createApp({ pool: secondPool, ownerDashboard: true, frontDesk: true, clock: () => now,
    interpret: (input) => { modelCalls++; return interpret(input); },
  }).listen(0, "127.0.0.1");
  await once(app, "listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const call = (cookie, path, method = "GET", body, site = "same-origin") => fetch(root + path, {
    method, headers: { Cookie: cookie, "Sec-Fetch-Site": site, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function login(account) {
    const result = await call("", "/session", "POST", { code: await issueOwnerCode(pool, account) });
    assert.equal(result.status, 204);
    return result.headers.get("set-cookie").split(";")[0];
  }
  const desk = "/businesses/demo/front-desk";
  const otherDesk = "/businesses/other/front-desk";
  const base = { enabled: true, version: 0, public_email: "help@example.test", public_phone: "07700900123",
    faqs: [{ question: "Where can I park?", aliases: ["Is there parking?"], answer: "Use the marked courtyard spaces." }] };
  const customer = session("demo", randomUUID(), app);
  const otherCustomer = session("other", randomUUID(), app);

  try {
    const [owner, staff, otherOwner] = await Promise.all([1, 2, 3].map(login));
    assert.deepEqual(await (await call(owner, desk)).json(), {
      enabled: false, faqs: [], public_email: "", public_phone: "", version: 0,
    });
    assert.equal((await call("", desk)).status, 401);
    assert.equal((await call(staff, desk)).status, 404);
    assert.equal((await call(staff, desk, "PUT", base)).status, 404);
    assert.equal((await call(otherOwner, desk, "PUT", base)).status, 404);
    assert.equal((await call(owner, desk, "PUT", base, "cross-site")).status, 403);
    const duplicate = { ...base, faqs: [base.faqs[0], { question: "IS THERE PARKING!", aliases: [], answer: "Duplicate" }] };
    assert.equal((await call(owner, desk, "PUT", duplicate)).status, 400);
    assert.equal((await call(owner, desk, "PUT", base)).status, 200);
    assert.equal((await call(owner, desk, "PUT", base)).status, 409);
    assert.equal((await call(otherOwner, otherDesk, "PUT", { ...base,
      public_email: "studio@example.test", public_phone: "", faqs: [{ ...base.faqs[0], answer: "Take the public garage." }],
    })).status, 200);

    assert.equal((await customer.say("Is there PARKING?!")).reply, base.faqs[0].answer);
    assert.equal((await otherCustomer.say("Where can I park?")).reply, "Take the public garage.");
    assert.match((await customer.say("Can I speak to a human?")).reply, /help@example\.test/);
    assert.match((await otherCustomer.say("Can I speak to someone?")).reply, /studio@example\.test/);
    assert.match((await customer.say("Where is the nearest station?")).reply, /don’t have a published answer/);
    assert.equal(modelCalls, 0);
    assert.equal((await records()).length, 0);
    assert.equal((await records("clients")).length, 0);
    assert.match((await customer.say("What services do you offer?")).reply, /Assessment/);

    const draft = await customer.say(request());
    assert.ok(draft.confirmationToken);
    const answer = await customer.say("Where can I park?");
    assert.equal(answer.confirmationToken, draft.confirmationToken);
    assert.equal((await records()).length, 0);
    reference(await customer.say("confirm"));

    const secondDraft = await otherCustomer.say(request({ time: "11:00" }));
    assert.ok(secondDraft.confirmationToken);
    const unproven = await otherCustomer.say("Where can I park?", "unproven");
    assert.equal(unproven.confirmationToken, undefined);
    assert.doesNotMatch((await otherCustomer.say("confirm", secondDraft.confirmationToken)).reply, /reference is/);
    assert.equal((await records()).length, 1);

    const competing = await Promise.all([false, true].map((enabled) =>
      call(owner, desk, "PUT", { ...base, version: 1, enabled })));
    assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await call(owner, desk, "PUT", { ...base, version: 2, enabled: false })).status, 200);
    assert.notEqual((await customer.say("Where can I park?")).reply, base.faqs[0].answer);
    assert.equal((await otherCustomer.say("Where can I park?")).reply, "Take the public garage.");
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await pool.query("DROP TABLE business_front_desk, owner_sessions, owner_login_codes, owner_memberships, owner_accounts");
  }
});

integration("entitled owners save a private business draft and explicitly activate a ready assistant", async () => {
  for (const migration of ["owner-calendar", "front-desk-knowledge", "business-onboarding"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  await pool.query(`
    INSERT INTO owner_accounts (label,business_setup_slots) VALUES ('New owner',1),('Existing staff',0);
    INSERT INTO owner_memberships VALUES (2,1,'staff');
  `);
  const app = createApp({ pool: secondPool, ownerDashboard: true, onboarding: true, frontDesk: true, clock: () => now, interpret })
    .listen(0, "127.0.0.1");
  await once(app, "listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const call = (cookie, route, method = "GET", body) => fetch(root + route, {
    method, headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function login(id) {
    const result = await call("", "/session", "POST", { code: await issueOwnerCode(pool, id) });
    assert.equal(result.status, 204);
    return result.headers.get("set-cookie").split(";")[0];
  }
  try {
    const owner = await login(1);
    const staff = await login(2);
    assert.deepEqual(await (await call(owner, "/setup")).json(), { remaining: 1 });
    const create = (cookie, slug) => call(cookie, "/setup/businesses", "POST", { slug, name: "Synthetic new business" });
    assert.equal((await create(staff, "unauthorized")).status, 403);
    assert.equal((await create(owner, "demo")).status, 409);
    const candidates = await Promise.all([create(owner, "new-business-a"), create(owner, "new-business-b")]);
    assert.deepEqual(candidates.map(({ status }) => status).sort(), [201, 403]);
    const { slug } = await candidates.find(({ status }) => status === 201).json();
    const base = "/businesses/" + slug;
    const setup = base + "/setup";
    const update = (payload) => call(owner, setup, "PUT", payload);
    const read = async () => (await call(owner, setup)).json();
    const widget = session(slug, randomUUID(), app);
    assert.equal((await widget.say("Hello")).status, 404);
    assert.equal((await call(staff, setup)).status, 404);
    assert.equal((await update({ action: "activate", version: 1, confirm: true })).status, 409);
    assert.equal((await update({ action: "settings", version: 1, timezone: "Mars/Base" })).status, 400);

    const settings = { action: "settings", version: 1, name: "Synthetic new business", accent: "#126450",
      timezone: "Europe/London", currency: "GBP", language: "en-GB",
      hours: { mon: [["09:00", "17:00"]], tue: [["09:00", "17:00"]] }, closures: [tuesday] };
    assert.equal((await update(settings)).status, 200);
    assert.equal((await update(settings)).status, 409);
    const service = { action: "service", version: 2, name: "Initial assessment", price: 4950, duration: 60,
      description: "Synthetic service", aliases: ["First review"], active: true };
    assert.equal((await update(service)).status, 200);
    assert.equal((await update({ ...service, version: 3, name: "Duplicate" })).status, 409);
    const serviceId = (await read()).services[0].id;
    const provider = { action: "provider", version: 3, name: "Onboarding Fixture", services: [serviceId], active: true };
    assert.equal((await update({ ...provider, services: [1] })).status, 404);
    assert.equal((await update(provider)).status, 200);
    assert.equal((await call(owner, base + "/front-desk", "PUT", { version: 0, enabled: true,
      public_email: "setup@example.test", public_phone: "", faqs: [{ question: "Where can I park?", aliases: [], answer: "Use the courtyard." }],
    })).status, 200);
    const preview = await read();
    assert.ok(Object.values(preview.checks).every(Boolean));
    assert.equal(preview.preview.faqs[0].answer, "Use the courtyard.");
    assert.equal((await records()).length, 0);
    assert.equal((await update({ action: "activate", version: 4 })).status, 400);
    assert.equal((await update({ action: "activate", version: 4, confirm: true })).status, 200);
    assert.equal((await update({ ...settings, version: 5, closures: [...settings.closures, monday] })).status, 409);
    assert.equal((await update({ ...settings, version: 5, hours: { mon: [["10:00","17:00"]] } })).status, 409);
    assert.equal((await update({ ...settings, version: 5, timezone: "America/New_York" })).status, 409);
    assert.equal((await update({ ...settings, version: 5, accent: "#264b50",
      hours: { ...settings.hours, mon: [["08:00","18:00"]] } })).status, 200);
    assert.equal((await update({ ...service, version: 6, id: serviceId, price: 6000 })).status, 409);
    assert.equal((await update({ ...service, version: 6, name: "New consultation", aliases: [], active: false })).status, 200);
    const readyDraft = await read();
    const newService = readyDraft.services.find(({name}) => name === "New consultation");
    const eligibleProvider = readyDraft.providers[0].id;
    assert.equal((await update({ ...service, id: newService.id, version: 7, name: newService.name, aliases: [] })).status, 409);
    assert.equal((await update({ ...provider, id: eligibleProvider, version: 7, services: [newService.id] })).status, 409);
    assert.equal((await update({ ...provider, id: eligibleProvider, version: 7, services: [serviceId,newService.id] })).status, 200);
    assert.equal((await update({ ...service, id: newService.id, version: 8, name: newService.name, aliases: [] })).status, 200);
    assert.equal((await widget.say("Where can I park?")).reply, "Use the courtyard.");
    const requestFor = (date) => request({ provider: "Onboarding Fixture", service: "First review", date });
    assert.match((await widget.say(`Are you open on ${tuesday}?`)).reply, /closed on Tuesday/);
    assert.equal((await widget.say(requestFor(tuesday))).confirmationToken, undefined);
    const quote = await widget.say(requestFor(monday));
    assert.ok(quote.confirmationToken, quote.reply);
    assert.match(quote.reply, /Initial assessment/);
    reference(await widget.say("confirm"));
    const [booking] = await records();
    assert.equal(booking.service, "Initial assessment");
    assert.equal(booking.business_id, preview.business.id);
    assert.match((await session("demo", randomUUID(), app).say("What services do you offer?")).reply, /Assessment/);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await pool.query(`DROP TABLE business_front_desk, owner_sessions, owner_login_codes, owner_memberships, owner_accounts;
      ALTER TABLE businesses DROP COLUMN assistant_active, DROP COLUMN setup_version, DROP COLUMN setup_activated_at,
        DROP COLUMN brand_accent, DROP COLUMN closure_dates;
      ALTER TABLE services DROP COLUMN aliases;`);
  }
});

integration("communication preferences separate purpose, retain consent evidence and default to no marketing", async () => {
  const { preferenceAllows } = await import("../communication-preferences.js");
  for (const migration of ["owner-calendar", "communication-preferences"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Owner'),('Staff'),('Another owner');
    INSERT INTO owner_memberships VALUES (1,1,'owner'),(2,1,'staff'),(3,2,'owner');
    INSERT INTO clients (business_id,name,phone) VALUES (1,'Synthetic customer','07700900124'),(2,'Other tenant','07700900124');
    INSERT INTO bookings (business_id,client_id,provider_id,service,date,time,status,booking_starts_at,booking_ends_at,booking_timezone)
    VALUES (1,1,1,'Fixture reminder','2028-02-01','10:00','booked',now() + interval '1 day',now() + interval '25 hours','Europe/London'),
           (2,2,3,'Other fixture','2028-02-01','10:00','booked',now() + interval '1 day',now() + interval '25 hours','America/New_York');
  `);
  const app = createApp({ pool, ownerDashboard: true, communications: true }).listen(0, "127.0.0.1");
  await once(app, "listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const call = (cookie, route, method = "GET", body, site = "same-origin") => fetch(root + route, {
    method, headers: { Cookie: cookie, "Sec-Fetch-Site": site, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function login(account) {
    const response = await call("", "/session", "POST", { code: await issueOwnerCode(pool, account) });
    return response.headers.get("set-cookie").split(";")[0];
  }
  try {
    const [owner, staff, otherOwner] = await Promise.all([1, 2, 3].map(login));
    const route = "/businesses/demo/customers/1/communication";
    const operation = { channel: "sms", purpose: "appointment", decision: "allow",
      source: "customer_service", destination: "+447700900124" };
    const marketing = { ...operation, purpose: "marketing", source: "customer_written",
      evidence: "case-42", noticeVersion: "notice-v1", explicitConsent: true };
    const initial = await (await call(owner, route)).json();
    assert.deepEqual(initial.preferences, []);
    assert.equal(initial.upcoming.service, "Fixture reminder");
    assert.equal(initial.timezone, "Europe/London");
    assert.equal(preferenceAllows(undefined, marketing), false);
    assert.equal((await call(staff, route, "POST", operation)).status, 404);
    assert.equal((await call(otherOwner, route)).status, 404);
    assert.equal((await call(owner, route.replace("/1/", "/2/"), "POST", operation)).status, 404);
    assert.equal((await call(owner, route, "POST", operation, "cross-site")).status, 403);
    assert.equal((await call(owner, route, "POST", { ...marketing, explicitConsent: false })).status, 400);
    assert.equal((await call(owner, route, "POST", { ...marketing, source: "customer_service" })).status, 400);
    assert.equal((await call(owner, route, "POST", operation)).status, 204);
    const [operational] = (await (await call(owner, route)).json()).preferences;
    assert.equal(preferenceAllows(operational, operation), true);
    assert.equal(preferenceAllows(operational, marketing), false);
    assert.equal((await call(owner, route, "POST", marketing)).status, 204);
    let preferences = (await (await call(owner, route)).json()).preferences;
    assert.equal(preferenceAllows(preferences.find(({ purpose }) => purpose === "marketing"), marketing), true);
    assert.equal(preferenceAllows(preferences.find(({ purpose }) => purpose === "marketing"), { ...marketing, destination: "+447700900125" }), false);
    assert.equal((await call(owner, route, "POST", { channel: "sms", purpose: "marketing", decision: "opt_out",
      source: "customer_service" })).status, 204);
    preferences = (await (await call(owner, route)).json()).preferences;
    assert.equal(preferenceAllows(preferences.find(({ purpose }) => purpose === "marketing"), marketing), false);
    assert.equal(preferenceAllows(preferences.find(({ purpose }) => purpose === "appointment"), operation), true);
    assert.equal((await records("customer_communication_events")).length, 3);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await pool.query(`DROP TABLE customer_communication_events, owner_sessions, owner_login_codes, owner_memberships, owner_accounts;
      ALTER TABLE clients DROP CONSTRAINT clients_business_client_key;`);
  }
});

integration("communication outbox serializes simulated delivery, retries and suppresses obsolete or opted-out jobs", async () => {
  const { defaultCommunicationSettings, runCommunicationBatch, pruneCommunicationHistory } = await import("../communication-engine.js");
  for (const migration of ["owner-calendar", "communication-preferences", "communication-engine"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Messaging owner'),('Messaging staff');
    INSERT INTO owner_memberships VALUES (1,1,'owner'),(2,1,'staff');
    INSERT INTO clients (business_id,name,phone) VALUES
      (1,'Synthetic recipient','07700900124'),(1,'Shared address fixture','07700900124');
  `);
  const app = createApp({ pool, ownerDashboard: true, communications: true, simulation: true })
    .listen(0, "127.0.0.1");
  await once(app, "listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const path = "/businesses/demo/communications";
  const call = (cookie, route, method = "GET", body) => fetch(root + route, {
    method, headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function login(account) {
    const result = await call("", "/session", "POST", { code: await issueOwnerCode(pool, account) });
    assert.equal(result.status, 204);
    return result.headers.get("set-cookie").split(";")[0];
  }
  const prefPath = (client) => `/businesses/demo/customers/${client}/communication`;
  const address = "+447700900124";
  const service = { channel: "sms", purpose: "appointment", decision: "allow", destination: address, source: "customer_service" };
  const marketing = { ...service, purpose: "marketing", source: "customer_written", evidence: "fixture-42",
    noticeVersion: "v1", explicitConsent: true };
  const captured = [];
  const adapter = { async send(message) { captured.push(message); return { status: "simulated" }; } };

  try {
    const owner = await login(1);
    const staff = await login(2);
    const settings = defaultCommunicationSettings();
    settings.start_hour = 0;
    settings.end_hour = 24;
    Object.values(settings.rules).forEach((rule) => { rule.enabled = true; });
    assert.equal((await call(staff, path, "PUT", settings)).status, 404);
    assert.equal((await call(owner, "/businesses/other/communications")).status, 404);
    assert.equal((await call(owner, path, "PUT", settings)).status, 200);
    assert.equal((await call(owner, path, "PUT", settings)).status, 409);
    assert.equal((await call(owner, prefPath(1), "POST", service)).status, 204);
    assert.equal((await call(owner, prefPath(1), "POST", marketing)).status, 204);

    await pool.query(`
      INSERT INTO bookings (business_id,client_id,provider_id,service,date,time,status,
                            booking_starts_at,booking_ends_at,booking_timezone)
      VALUES (1,1,1,'Synthetic notice',current_date::text,'12:00','booked',
              now()+interval '2 days',now()+interval '49 hours','Europe/London')
    `);
    const jobs = () => records("communication_jobs");
    assert.deepEqual((await jobs()).map(({ kind }) => kind).sort(), ["confirmation", "reminder"]);
    const firstNow = Date.now() + 1000;
    await Promise.all([runCommunicationBatch(pool, {adapter, now:firstNow}), runCommunicationBatch(secondPool, {adapter, now:firstNow})]);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].purpose, "appointment");
    assert.match(captured[0].text, /Europe\/London/);
    assert.doesNotMatch(captured[0].text, /07700900124/);

    await secondPool.query(`
      UPDATE bookings SET booking_starts_at=booking_starts_at+interval '1 day',
                          booking_ends_at=booking_ends_at+interval '1 day' WHERE id=1
    `);
    assert.equal((await jobs()).filter(({ state }) => state === "obsolete").length, 1);
    const attempts = [];
    const flaky = { async send(message) {
      attempts.push(message.idempotencyKey);
      if (attempts.length === 1) throw new Error("synthetic provider failure");
      return adapter.send(message);
    }};
    const retryNow = Date.now() + 2000;
    assert.deepEqual(await runCommunicationBatch(pool, {adapter:flaky,now:retryNow}), ["retry"]);
    assert.deepEqual(await runCommunicationBatch(pool, {adapter:flaky,now:retryNow+30000}), []);
    assert.deepEqual(await runCommunicationBatch(pool, {adapter:flaky,now:retryNow+120000}), ["simulated"]);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);

    await pool.query("UPDATE bookings SET status='cancelled' WHERE id=1");
    assert.deepEqual(await runCommunicationBatch(pool, {adapter,now:Date.now()+2000}), ["simulated"]);
    assert.match(captured.at(-1).text, /cancelled/);
    assert.equal((await jobs()).filter(({ kind, state }) => kind === "reminder" && state === "queued").length, 0);

    assert.equal((await call(owner, prefPath(2), "POST", marketing)).status, 204);
    assert.equal((await call(owner, prefPath(1), "POST", marketing)).status, 204);
    const requestId = randomUUID();
    const localTime = new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/London",dateStyle:"short",timeStyle:"short"})
      .format(Date.now()+2*86400000).replace(" ","T");
    const campaign = { requestId, localTime, confirm: true };
    const queued = await call(owner, path + "/campaigns", "POST", campaign);
    assert.equal(queued.status, 201);
    assert.deepEqual(await queued.json(), { queued: 1 });
    const repeat = await call(owner, path + "/campaigns", "POST", campaign);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), { queued: 1 });
    assert.equal((await call(owner, prefPath(2), "POST", { ...marketing, decision: "opt_out" })).status, 204);
    const count = captured.length;
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:Date.now()+2*86400000+120000}), ["suppressed"]);
    assert.equal(captured.length, count);
    const result = await (await call(owner,path)).json();
    assert.equal(result.history.filter(({ kind }) => kind === "campaign").length,1);
    assert.doesNotMatch(JSON.stringify(result.history), /447700900124|Synthetic notice/);

    await pool.query("UPDATE communication_jobs SET finished_at=now()-interval '31 days' WHERE state<>'queued'");
    assert.ok(await pruneCommunicationHistory(pool) > 0);
    assert.equal((await jobs()).length, 0);
    assert.equal((await pool.query("SELECT 1 FROM communication_campaign_requests")).rowCount, 1);
    assert.equal((await records("customer_communication_events")).length, 5);
    assert.equal((await call(owner, path + "/campaigns", "POST", campaign)).status, 200);
    assert.equal((await jobs()).length, 0);

    const secondAddress = "+447700900125";
    await pool.query("INSERT INTO clients (business_id,name,phone) VALUES (1,'Follow-up fixture','07700900125')");
    assert.equal((await call(owner, prefPath(3), "POST", { ...service, destination: secondAddress })).status, 204);
    assert.equal((await call(owner, prefPath(3), "POST", { ...marketing, destination: secondAddress })).status, 204);
    const { rows: [futureBooking] } = await pool.query(`
      INSERT INTO bookings (business_id,client_id,provider_id,service,date,time,status,
                            booking_starts_at,booking_ends_at,booking_timezone)
      VALUES (1,3,1,'Follow-up service',current_date::text,'12:00','booked',
              now()+interval '2 days',now()+interval '49 hours','Europe/London') RETURNING booking_ends_at
    `);
    const cutoff = +futureBooking.booking_ends_at;
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:Date.now()+1000}), ["simulated"]);
    const scheduled = await jobs();
    const reminder = scheduled.find(({ kind }) => kind === "reminder");
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:+reminder.due_at+1000}), ["simulated"]);
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:cutoff+1000}), []);
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:cutoff+43200*60000+1000}), []);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await pool.query(`DROP TRIGGER zyra_enqueue_booking_communications ON bookings;
      DROP TRIGGER zyra_booking_communication_revision ON bookings;
      DROP FUNCTION zyra_enqueue_booking_communications(), zyra_booking_communication_revision();
      DROP TABLE communication_attempts,communication_jobs,communication_campaign_requests,business_communication_settings,
        customer_communication_events,owner_sessions,owner_login_codes,owner_memberships,owner_accounts;
      ALTER TABLE bookings DROP COLUMN communication_revision;
      ALTER TABLE clients DROP CONSTRAINT clients_business_client_key;`);
  }
});

integration("attendance permissions, transitions and completion-triggered messaging remain tenant scoped and atomic", async () => {
  const { defaultCommunicationSettings, runCommunicationBatch } = await import("../communication-engine.js");
  for (const migration of ["owner-calendar", "owner-booking-changes", "provider-availability",
    "communication-preferences", "communication-engine"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }

  await pool.query(`
    INSERT INTO clients (id,business_id,name) VALUES (-1,1,'Legacy communication fixture');
    INSERT INTO bookings (id,business_id,client_id) VALUES (-1,1,-1);
    INSERT INTO communication_jobs
      (business_id,client_id,booking_id,revision,kind,channel,due_at,expires_at,state)
    SELECT 1,-1,-1,0,kind,channel,now(),now()+interval '1 hour',state
    FROM (VALUES ('follow_up','sms','queued'), ('rebooking','sms','queued'),
      ('reminder','sms','queued'), ('follow_up','email','simulated')) AS fixture(kind,channel,state)
  `);
  await pool.query(await readFile(new URL("../db/appointment-attendance.sql", import.meta.url), "utf8"));
  const { rows: migratedJobs } = await pool.query(`
    SELECT kind,channel,state,result_code,finished_at IS NOT NULL AS finished
    FROM communication_jobs WHERE booking_id=-1 ORDER BY kind,channel
  `);
  assert.deepEqual(migratedJobs, [
    { kind: "follow_up", channel: "email", state: "simulated", result_code: null, finished: false },
    { kind: "follow_up", channel: "sms", state: "obsolete", result_code: "completion_required", finished: true },
    { kind: "rebooking", channel: "sms", state: "obsolete", result_code: "completion_required", finished: true },
    { kind: "reminder", channel: "sms", state: "queued", result_code: null, finished: false },
  ]);
  await pool.query("DELETE FROM bookings WHERE id=-1; DELETE FROM clients WHERE id=-1");

  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Owner'),('Assigned provider'),('Other staff'),('Other tenant');
    INSERT INTO owner_memberships VALUES (1,1,'owner'),(2,1,'staff'),(3,1,'staff'),(4,2,'owner');
    INSERT INTO clients (business_id,name,phone) VALUES
      (1,'Synthetic attendance','07700900131'),(1,'Synthetic no-show','07700900132'),
      (1,'Synthetic cancellation','07700900133'),(1,'Another provider customer','07700900134');
  `);
  const settings = defaultCommunicationSettings();
  settings.start_hour = 0;
  settings.end_hour = 24;
  for (const kind of ["follow_up", "rebooking", "no_show"]) Object.assign(settings.rules[kind], {enabled:true,minutes:0});
  await pool.query(`INSERT INTO business_communication_settings VALUES (1,'sms',$1,0,24,30,1)`, [JSON.stringify(settings.rules)]);
  const start = Date.parse("2027-01-04T10:00Z");
  let clockNow = start - 3 * 3600000;
  await pool.query(`
    INSERT INTO bookings (business_id,client_id,provider_id,service,date,time,status,booking_starts_at,booking_ends_at,booking_timezone)
    VALUES (1,1,1,'Assessment','2027-01-04','10:00','booked',$1,$2,'Europe/London'),
           (1,2,1,'Assessment','2027-01-04','09:00','booked',$3,$1,'Europe/London'),
           (1,3,1,'Assessment','2027-01-04','13:00','cancelled',$4,$5,'Europe/London'),
           (1,4,2,'Assessment','2027-01-04','10:00','booked',$1,$2,'Europe/London')
  `, [new Date(start),new Date(start+3600000),new Date(start-3600000),new Date(start+10800000),new Date(start+14400000)]);
  const app = createApp({ pool:secondPool, ownerDashboard:true, ownerBookingChanges:true,
    providerSchedules:true, attendance:true, communications:true, clock:() => clockNow }).listen(0,"127.0.0.1");
  await once(app,"listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const call = (cookie,path,method="GET",body) => fetch(root+path, {method,headers:{
    Cookie:cookie,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json",
  },...(body ? {body:JSON.stringify(body)} : {})});
  const login = async (id) => {
    const result=await call("","/session","POST",{code:await issueOwnerCode(pool,id)});
    return result.headers.get("set-cookie").split(";")[0];
  };
  const path = (booking, slug = "demo") => `/businesses/${slug}/bookings/${booking}/attendance`;
  const transition = (cookie,booking,state,version) => call(cookie,path(booking),"POST",{state,version});
  const jobs = () => records("communication_jobs");
  const captured = [];
  const adapter = {async send(message) { captured.push(message); return {status:"simulated"}; }};
  try {
    const [owner,provider,staff,other] = await Promise.all([1,2,3,4].map(login));
    const grant = {providerId:1,grant:true,edit_hours:false,manage_blocks:false,manage_leave:false,
      approve_own_leave:false,manage_attendance:true};
    assert.equal((await call(provider,path(1))).status,404);
    assert.equal((await call(staff,"/businesses/demo/staff/3/permissions","PUT",grant)).status,404);
    assert.equal((await call(owner,"/businesses/demo/staff/2/permissions","PUT",grant)).status,204);
    assert.equal((await call(provider,path(4))).status,404);
    assert.equal((await call(other,path(1))).status,404);
    assert.equal((await call(owner,path(1,"other"))).status,404);
    assert.equal((await call("",path(1))).status,401);
    assert.deepEqual((await (await call(provider,path(1))).json()).actions,[]);
    assert.equal((await transition(provider,1,"arrived",0)).status,409);
    assert.equal((await transition(owner,3,"arrived",0)).status,409);
    assert.equal((await jobs()).length,0);

    clockNow = start - 3600000;
    assert.equal((await transition(provider,1,"no_show",0)).status,409);
    const cancellation = await call(owner,"/businesses/demo/bookings/1/changes","POST",{action:"cancel",reason:"customer_request"});
    assert.equal(cancellation.status,201);
    const cancellationToken = (await cancellation.json()).token;
    const calendar = await (await call(provider,`/businesses/demo/calendar?start=${monday}&end=${tuesday}&cancelled=true`)).json();
    assert.equal(calendar.bookings.find(({id})=>id===1).attendance_allowed,true);
    assert.equal(calendar.bookings.find(({id})=>id===4).attendance_allowed,false);
    assert.equal(calendar.bookings.find(({id})=>id===3).attendance_state,"cancelled");
    assert.equal((await transition(provider,1,"completed",0)).status,409);
    const concurrent = await Promise.all([transition(owner,1,"arrived",0),transition(provider,1,"arrived",0)]);
    assert.deepEqual(concurrent.map(({status})=>status).sort(),[200,409]);
    assert.equal((await call(owner,"/businesses/demo/bookings/1/changes/confirm","POST",{token:cancellationToken})).status,409);
    clockNow = start + 60000;
    assert.equal((await transition(provider,1,"in_progress",1)).status,200);
    assert.equal((await call(owner,"/businesses/demo/bookings/1/changes","POST",{action:"cancel",reason:"customer_request"})).status,409);
    await pool.query("ALTER TABLE appointment_attendance_audit ADD CONSTRAINT fixture_reject_completion CHECK (to_state<>'completed')");
    assert.equal((await transition(provider,1,"completed",2)).status,500);
    assert.equal((await records())[0].attendance_state,"in_progress");
    assert.equal((await jobs()).length,0);
    await pool.query("ALTER TABLE appointment_attendance_audit DROP CONSTRAINT fixture_reject_completion");
    assert.equal((await transition(provider,1,"completed",2)).status,200);
    assert.equal((await transition(provider,1,"completed",2)).status,409);
    const {history} = await (await call(provider,path(1))).json();
    assert.deepEqual(history.map(({to_state})=>to_state),["completed","in_progress","arrived"]);
    assert.deepEqual((await jobs()).map(({kind})=>kind).sort(),["follow_up","rebooking"]);
    assert.ok((await jobs()).every(({due_at})=>+due_at===clockNow));

    assert.equal((await transition(provider,2,"no_show",0)).status,200);
    assert.equal((await transition(provider,2,"arrived",1)).status,409);
    assert.deepEqual((await jobs()).filter(({booking_id})=>booking_id===2).map(({kind})=>kind),["no_show"]);
    assert.equal((await jobs()).some(({booking_id})=>booking_id===3),false);
    assert.equal((await jobs()).some(({booking_id})=>booking_id===4),false);
    const rollup = await (await call(owner,"/businesses/demo/overview")).json();
    assert.equal(rollup.attendance_enabled,true);
    assert.deepEqual(rollup.attendance,{scheduled:1,completed:1,no_show:1,cancelled:1});
    assert.equal(rollup.today_total,4);

    const consent = {channel:"sms",purpose:"marketing",decision:"allow",source:"customer_written",
      destination:"+447700900131",evidence:"attendance-fixture",noticeVersion:"v1",explicitConsent:true};
    assert.equal((await call(owner,"/businesses/demo/customers/1/communication","POST",consent)).status,204);
    const outcomes = await runCommunicationBatch(pool,{adapter,now:clockNow});
    assert.deepEqual(outcomes.sort(),["simulated","simulated","suppressed"]);
    assert.equal(captured.length,2);
    assert.ok(captured.every(({purpose})=>purpose==="marketing"));
    assert.equal((await jobs()).find(({kind})=>kind==="no_show").state,"suppressed");
    assert.equal((await call(owner,"/businesses/demo/staff/2/permissions","PUT",{...grant,manage_attendance:false})).status,204);
    assert.equal((await call(provider,path(1))).status,404);
    assert.equal((await records("appointment_attendance_audit")).length,4);
    assert.equal((await call(owner,"/businesses/demo/customers/2/communication","POST",
      {...consent,destination:"+447700900132"})).status,204);
    const { rows:[missed] } = await pool.query(`
      INSERT INTO bookings (business_id,client_id,provider_id,service,date,time,status,booking_starts_at,booking_ends_at,booking_timezone)
      VALUES (1,2,1,'Assessment','2027-01-04','08:00','booked',$1,$2,'Europe/London') RETURNING id
    `,[new Date(start-7200000),new Date(start-3600000)]);
    assert.equal((await transition(owner,missed.id,"no_show",0)).status,200);
    assert.deepEqual(await runCommunicationBatch(pool,{adapter,now:clockNow}),["simulated"]);
    assert.match(captured.at(-1).text,/missed your appointment/);
    assert.equal(captured.at(-1).purpose,"marketing");
  } finally {
    await new Promise((resolve)=>app.close(resolve));
    await pool.query(`DROP TRIGGER zyra_enqueue_attendance_communications ON bookings;
      DROP TRIGGER zyra_enqueue_booking_communications ON bookings;
      DROP TRIGGER zyra_booking_communication_revision ON bookings;
      DROP TABLE appointment_attendance_audit, communication_attempts, communication_jobs,
        communication_campaign_requests,business_communication_settings,customer_communication_events,
        provider_schedule_grants,owner_booking_audit,owner_booking_intents,owner_sessions,owner_login_codes,owner_memberships,owner_accounts;
      DROP FUNCTION zyra_enqueue_attendance_communications(),zyra_require_communication_attendance(),
        zyra_enqueue_booking_communications(),zyra_booking_communication_revision();
      ALTER TABLE bookings DROP CONSTRAINT cancelled_booking_has_no_attendance,
        DROP COLUMN attendance_state,DROP COLUMN attendance_version,DROP COLUMN attendance_changed_at,DROP COLUMN communication_revision;
      ALTER TABLE providers DROP COLUMN availability,DROP CONSTRAINT providers_business_provider_key;
      ALTER TABLE clients DROP CONSTRAINT clients_business_client_key;`);
  }
});

integration("owner overview uses tenant-local windows and real booking and customer counts", async () => {
  await pool.query(await readFile(new URL("../db/owner-calendar.sql", import.meta.url), "utf8"));
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('London owner'),('Staff'),('New York owner');
    INSERT INTO owner_memberships VALUES (1,1,'owner'),(2,1,'staff'),(3,2,'owner');
    INSERT INTO clients (business_id,name,phone) VALUES
      (1,'Private one','07700900140'),(1,'Private two','07700900141'),(2,'Other private','07700900142');
    INSERT INTO bookings(business_id,client_id,provider_id,service,date,time,status)
    VALUES (1,1,1,'Prior appointment','2026-12-18','10:00','booked'),
           (1,1,1,'Repeated appointment','2026-12-20','10:00','booked'),
           (1,2,1,'Prior cancellation','2026-12-20','10:00','cancelled'),
           (1,2,1,'Legacy today','2027-01-04','10:30','booked'),
           (2,3,3,'New York today','2027-01-03','21:30','booked');
    INSERT INTO bookings(business_id,client_id,provider_id,service,date,time,status,booking_starts_at,booking_ends_at,booking_timezone)
    VALUES (1,2,1,'Upcoming fixture','2027-01-04','10:00','booked','2027-01-04T10:00Z','2027-01-04T11:00Z','Europe/London'),
           (1,2,1,'Cancelled fixture','2027-01-04','11:00','cancelled','2027-01-04T11:00Z','2027-01-04T12:00Z','Europe/London'),
           (1,2,1,'Outside horizon','2027-01-11','10:00','booked','2027-01-11T10:00Z','2027-01-11T11:00Z','Europe/London');
  `);
  const app = createApp({ pool, ownerDashboard:true, clock:()=>Date.parse("2027-01-04T02:30Z") }).listen(0,"127.0.0.1");
  await once(app,"listening");
  const root = `http://127.0.0.1:${app.address().port}/owner/api`;
  const get = (slug,cookie) => fetch(root+`/businesses/${slug}/overview`,{headers:{Cookie:cookie}});
  async function login(account) {
    const response = await fetch(root+"/session",{method:"POST",headers:{"Sec-Fetch-Site":"same-origin","Content-Type":"application/json"},
      body:JSON.stringify({code:await issueOwnerCode(pool,account)})});
    return response.headers.get("set-cookie").split(";")[0];
  }
  try {
    const [owner,staff,other] = await Promise.all([1,2,3].map(login));
    const response = await get("demo",owner);
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"no-store");
    const data = await response.json();
    assert.equal(data.today,"2027-01-04");
    assert.equal(data.today_total,3);
    assert.deepEqual(data.attendance,{scheduled:2,cancelled:1});
    assert.equal(data.attendance_enabled,false);
    assert.equal(data.recent_customers,1);
    assert.deepEqual(data.upcoming.map(({service})=>service),["Upcoming fixture"]);
    assert.doesNotMatch(JSON.stringify(data), /Private|07700900140|New York today|client_id/);
    assert.equal((await (await get("other",other)).json()).today,"2027-01-03");
    assert.equal((await get("demo",staff)).status,404);
    assert.equal((await get("demo",other)).status,404);
    assert.equal((await get("demo","")).status,401);
    await pool.query("DELETE FROM owner_memberships WHERE account_id=1");
    assert.equal((await get("demo",owner)).status,404);
  } finally {
    await new Promise((resolve)=>app.close(resolve));
    await pool.query("DROP TABLE owner_sessions,owner_login_codes,owner_memberships,owner_accounts");
  }
});

integration("booking enquiries preserve intent and reference-based management keeps private details out of chat", async () => {
  const modelMessages = [];
  const app = createApp({ pool, clock: () => now, interpret(input) {
    modelMessages.push(input.message);
    return interpret(input);
  }}).listen(0, "127.0.0.1");
  await once(app, "listening");
  try {
    const booked = session("demo", randomUUID(), app);
    const quote = await booked.say(request() + "; notes=private side entrance");
    assert.ok(quote.confirmationToken);
    assert.match(quote.reply, /phone ending in 0111/);
    assert.doesNotMatch(quote.reply, /07700900111/);
    assert.match(modelMessages[0], /2027-01-04/);
    assert.doesNotMatch(modelMessages[0], /07700900111/);
    const ref = reference(await booked.say("confirm"));

    const question = await booked.say("How do I cancel my appointment?");
    assert.match(question.reply, /booking reference/);
    assert.equal(question.confirmationToken, undefined);
    assert.equal((await records())[0].status, "booked");

    const returning = session("demo", randomUUID(), app);
    const policy = await returning.say("What happens if I cancel " + ref + "?");
    assert.equal(policy.confirmationToken, undefined);
    assert.doesNotMatch(policy.reply, /Jamie Lee|private side entrance|10am/);
    const conflict = await returning.say("cancel on " + tuesday);
    assert.equal(conflict.confirmationToken, undefined);
    const mismatched = await returning.say(ref);
    assert.match(mismatched.reply, /doesn’t match/);
    assert.equal(mismatched.confirmationToken, undefined);
    assert.equal((await records())[0].status, "booked");
    const moved = await returning.say("reschedule " + ref + "; date=" + tuesday + "; time=14:00");
    assert.ok(moved.confirmationToken);
    assert.doesNotMatch(moved.reply, /Jamie Lee|07700900111|private side entrance/);
    const confirmed = await returning.say("confirm");
    assert.match(confirmed.reply, /rescheduled/);
    assert.doesNotMatch(confirmed.reply, /Jamie Lee|07700900111/);
    const [appointment] = await records();
    assert.equal(appointment.date, tuesday);
    assert.equal(appointment.notes, "private side entrance");
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

integration("human follow-up requires explicit consent, stays tenant scoped and discards resolved contact data", async () => {
  const { expireHumanFollowUps } = await import("../human-follow-up.js");
  for (const migration of ["owner-calendar", "front-desk-knowledge", "human-follow-up"]) {
    await pool.query(await readFile(new URL(`../db/${migration}.sql`, import.meta.url), "utf8"));
  }
  await pool.query(`
    INSERT INTO owner_accounts (label) VALUES ('Owner'),('Staff'),('Other owner');
    INSERT INTO owner_memberships VALUES (1,1,'owner'),(2,1,'staff'),(3,2,'owner');
    INSERT INTO business_front_desk (business_id,enabled,faqs,public_email,version)
    VALUES (1,true,'[{"question":"Is there car parking?","aliases":[],"answer":"Use the courtyard."}]',
      'team@example.test',1);
  `);
  let modelCalls = 0;
  const app = createApp({ pool, ownerDashboard: true, frontDesk: true, humanFollowUp: true, clock: () => now,
    interpret: (input) => { modelCalls++; return interpret(input); } }).listen(0,"127.0.0.1");
  await once(app,"listening");
  const base = `http://127.0.0.1:${app.address().port}`;
  const ownerApi = (route,cookie="",method="GET",body) => fetch(base+"/owner/api"+route,{method,
    headers:{Cookie:cookie,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json"},
    ...(body ? {body:JSON.stringify(body)} : {})});
  const login = async (id) => (await ownerApi("/session","","POST",{code:await issueOwnerCode(pool,id)}))
    .headers.get("set-cookie").split(";")[0];
  const sessionId = randomUUID();
  const chat = (payload, slug="demo") => fetch(base+"/chat",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({businessSlug:slug,sessionId,widget:true,...payload})});
  const inbox = "/businesses/demo/follow-up";
  const followUp = { requestId:randomUUID(), notice:"human-follow-up-v1", consent:true,
    email:"synthetic@example.test", summary:"A person can help with this fixture." };
  try {
    const [owner,staff,other] = await Promise.all([1,2,3].map(login));
    assert.equal((await ownerApi(inbox,staff)).status,404);
    assert.equal((await ownerApi(inbox,other)).status,404);
    assert.equal((await chat({followUp})).status,409);
    assert.equal((await ownerApi(inbox,owner,"PUT",{accepting:true})).status,204);
    const faq = await (await chat({message:"Where can I park my car?"})).json();
    assert.equal(faq.reply,"Use the courtyard.");
    assert.equal(faq.followUpNotice,"human-follow-up-v1");
    assert.equal((await chat({followUp:{...followUp,consent:false}})).status,400);
    assert.equal((await chat({followUp},"other")).status,409);
    assert.ok((await chat({followUp})).ok);
    assert.ok((await chat({followUp})).ok);
    assert.equal((await pool.query("SELECT 1 FROM human_follow_up_requests")).rowCount,1);
    assert.equal(modelCalls,0);
    assert.equal((await records("clients")).length,0);
    let state = await (await ownerApi(inbox,owner)).json();
    assert.equal(state.requests[0].email,"synthetic@example.test");
    assert.equal((await ownerApi(inbox + "/" + followUp.requestId + "/resolve",staff,"POST")).status,404);
    assert.equal((await ownerApi(inbox + "/" + followUp.requestId + "/resolve",owner,"POST")).status,204);
    state = await (await ownerApi(inbox,owner)).json();
    assert.deepEqual(state.requests,[]);
    assert.deepEqual((await pool.query("SELECT email,summary,resolved_by FROM human_follow_up_requests")).rows,
      [{email:null,summary:null,resolved_by:"1"}]);
    await pool.query("UPDATE human_follow_up_requests SET expires_at=now()-interval '1 second'");
    await expireHumanFollowUps(pool);
    assert.equal((await pool.query("SELECT 1 FROM human_follow_up_requests")).rowCount,0);
  } finally {
    await new Promise((resolve)=>app.close(resolve));
    await pool.query("DROP TABLE human_follow_up_requests,business_front_desk,owner_sessions,owner_login_codes,owner_memberships,owner_accounts");
  }
});
