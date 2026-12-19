import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { calendar, futureAppointment, loadCatalog, suggestTimes, validDate } from "./booking-calendar.js";
import {
  extractDateFromText, extractTimeFromText, formatCustomerDate,
  formatTimeForHumans, normalizeTimeInput, resolveRelativeDateToIso,
} from "./booking-dates.js";

const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const sessionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const cancelled = (status) => ["cancelled", "canceled"].includes(folded(status));
const confirmation = /^(?:yes(?:,? please|,? confirm)?|confirm(?: (?:it|booking|appointment|reschedule|cancellation))?)[.!]?$/i;
const decline = /^(?:no(?:,? thanks)?|never mind|nevermind|start over|stop|(?:do not|don[’']t) book(?: it)?)[.!]?$/i;
const repeat = /\b(?:same again|same as last time|book again|rebook)\b/i;
const nextAvailable = /\b(?:next|first|earliest) available\b/i;
const clean = (value) => typeof value === "string" ? value.trim() : "";
const folded = (value) => clean(value).toLowerCase();

function phoneNumber(value) {
  const phone = clean(value).replace(/[\s().-]/g, "");
  return /^\+?\d{7,15}$/.test(phone) ? phone : "";
}

function customerName(value) {
  const name = clean(value).normalize("NFC").replace(/\s+/g, " ");
  if (name.length > 100 || !/^\p{L}[\p{L}\p{M} .’'-]*$/u.test(name) ||
      /^(?:new (?:client|customer)|unknown|none|null|n\/?a|test|customer|client|guest|anonymous|yes|no|confirm|please|thanks|today|tomorrow|(?:next )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday))$/i.test(name)) return "";
  return name;
}

const unique = (items, name) => {
  const matches = items.filter((item) => folded(item.name) === folded(name));
  return matches.length === 1 ? matches[0] : undefined;
};

function mentioned(items, input) {
  return [...items].sort((a, b) => b.name.length - a.name.length).find(({ name }) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?:^|[^\\p{L}\\p{N}])" + escaped + "(?=$|[^\\p{L}\\p{N}])", "iu").test(input);
  });
}

async function findClient(db, business, draft) {
  const { rows } = await db.query(
    `SELECT id FROM clients WHERE business_id = $1 AND
      regexp_replace(phone, '[^0-9+]', '', 'g') = $2
      AND lower(regexp_replace(trim(name), '[[:space:]]+', ' ', 'g')) = lower($3)`,
    [business.id, draft.phone, draft.name]
  );
  if (rows.length > 1) return { ambiguous: true };
  return { clientId: rows[0]?.id };
}

async function getAppointment(db, business, reference) {
  if (!reference) return;
  const { rows: [row] } = await db.query(
    `SELECT b.id, b.client_id, b.provider_id, b.service, b.date::text AS date,
      left(b.time::text, 5) AS time, b.notes, b.status, b.zyra_reference,
      b.booking_starts_at::text, b.booking_timezone, b.updated_at::text AS version, c.name, c.phone, p.name AS provider
      FROM bookings b JOIN clients c ON c.id = b.client_id AND c.business_id = b.business_id
      LEFT JOIN providers p ON p.id = b.provider_id AND p.business_id = b.business_id
      WHERE b.business_id = $1 AND b.zyra_reference = $2`,
    [business.id, reference]
  );
  return row;
}

function describe(draft, business) {
  const date = formatCustomerDate(draft.date, business.locale);
  return `${draft.service}${draft.provider ? " with " + draft.provider : ""} on ${date} at ${formatTimeForHumans(draft.time)} (${draft.booking_timezone || business.timezone})`;
}

function priceOf(service, business) {
  if (service?.price_cents == null || !Number.isSafeInteger(Number(service.price_cents)) ||
      Number(service.price_cents) < 0 || !Number.isInteger(Number(service.duration_minutes)) ||
      Number(service.duration_minutes) <= 0 || Number(service.duration_minutes) > 1440 ||
      !/^[A-Z]{3}$/.test(business.booking_currency || "")) return null;
  const formatter = new Intl.NumberFormat(business.locale, {
    style: "currency", currency: business.booking_currency, currencyDisplay: "code",
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  return formatter.format(Number(service.price_cents) / 100);
}

function quote(draft, business, service, provider, previous) {
  return {
    ...draft,
    provider: provider.name,
    providerId: provider.id,
    serviceId: service.id,
    duration: Number(service.duration_minutes),
    price: priceOf(service, business),
    timezone: business.timezone,
    previous,
  };
}

function reply(text) {
  return { reply: text };
}

function showQuote(state, details, business) {
  const confirmationToken = randomUUID();
  state.pending = { token: confirmationToken, details, until: Date.now() + 15 * 60000 };
  if (details.action === "cancel") {
    return { reply: `Cancel ${describe(details.previous, business)}? Reply “confirm” to cancel it.`, confirmationToken };
  }
  const verb = details.action === "reschedule"
    ? `Move your appointment from ${describe(details.previous, business)} to`
    : "Book";
  const contact = `${details.name}, ${details.phone}`;
  const notes = details.notes ? ` Notes: ${details.notes}.` : "";
  return {
    reply: `${verb} ${describe(details, business)} for ${contact}. Duration: ${details.duration} minutes. Price: ${details.price}.${notes} Reply “confirm” to proceed.`,
    confirmationToken,
  };
}

async function checkAvailability(db, business, draft, catalog, identity, previous, now) {
  const service = unique(catalog.services, draft.service);
  if (!priceOf(service, business)) return { error: "That service is unavailable for online booking. Please choose another service." };
  const eligible = catalog.providers.filter((provider) => provider.services.includes(service.name));
  const providers = draft.provider ? eligible.filter(({ name }) => folded(name) === folded(draft.provider)) : eligible;
  if (!providers.length) {
    const choices = eligible.map(({ name }) => name).join(", ");
    return { error: choices
      ? `That provider doesn't offer ${service.name}. You can choose ${choices}, or ask for any provider.`
      : "There are no available providers for that service." };
  }
  if (draft.provider && providers.length !== 1) return { error: "Please choose any provider. That name matches multiple providers." };
  const available = await calendar(db, {
    business, service, date: draft.date, providers, clientId: identity.clientId, excludeId: previous?.id, now,
  });
  return { available, service };
}

function slotUnavailable(state, available, requested) {
  const suggestions = suggestTimes(available, requested);
  delete state.draft.time;
  if (!suggestions.length) return reply("There are no suitable times on that date. What other date works for you?");
  return reply(`That time is unavailable. Available times include ${suggestions.map(({ time, provider }) => `${formatTimeForHumans(time)} with ${provider.name}`).join(", ")}. Which time would you like?`);
}

async function commit(db, business, state, token, now, message) {
  const requestedAction = /\bcancellation\b/i.test(message) ? "cancel"
    : /\breschedule\b/i.test(message) ? "reschedule"
      : /\bbooking\b/i.test(message) ? "book" : null;
  if (token && token === state.completed?.token) {
    const saved = state.completed;
    if (requestedAction && requestedAction !== saved.action) return reply("That confirmation names a different action.");
    const current = await getAppointment(db, business, saved.reference);
    return isDeepStrictEqual(current, saved.appointment)
      ? reply(saved.reply)
      : reply("That confirmation was already processed. The appointment has since changed.");
  }
  const pending = state.pending;
  if (!pending || pending.token !== token || pending.until <= Date.now()) {
    return reply("Please use the latest booking summary to confirm, or tell me the details you’d like to book.");
  }
  const details = pending.details;
  if (requestedAction && requestedAction !== details.action) {
    return { ...reply("That confirmation names a different action. Check the summary and reply “confirm” to proceed."), httpStatus: 409 };
  }
  delete state.pending;
  const previous = await getAppointment(db, business, details.reference);
  if (details.previous && (!previous || !isDeepStrictEqual(previous, details.previous) || !futureAppointment(previous, business.timezone, now))) {
    delete state.draft;
    return reply("The original appointment has changed. Please start again with its booking reference.");
  }
  let reference = details.reference;
  let result;
  if (details.action === "cancel") {
    result = await db.query(
      `UPDATE bookings SET status = 'cancelled', updated_at = clock_timestamp()
       WHERE business_id = $1 AND id = $2 AND client_id = $3 AND lower(trim(coalesce(status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
       RETURNING id`,
      [business.id, previous.id, previous.client_id]
    );
  } else {
    const identity = previous ? { clientId: previous.client_id } : await findClient(db, business, details);
    if (identity.ambiguous) return reply("Please contact the business to verify your customer details.");
    // Preserve the exact provider shown in the quote even when the draft allowed any provider.
    const { available, service, error } = await checkAvailability(db, business, details, await loadCatalog(db, business.id), identity, previous, now);
    if (error) return reply(error);
    const provider = available(details.time)[0];
    if (!provider || String(provider.id) !== String(details.providerId)) {
      return slotUnavailable(state, available, details.time);
    }
    const refreshed = quote(details, business, service, provider, previous);
    if (details.serviceId !== refreshed.serviceId || details.price !== refreshed.price ||
        details.duration !== refreshed.duration || details.timezone !== refreshed.timezone) {
      return showQuote(state, refreshed, business);
    }
    let clientId = identity.clientId;
    if (!clientId) {
      const { rows: [client] } = await db.query(
        "INSERT INTO clients (business_id, name, phone, notes) VALUES ($1, $2, $3, '') ON CONFLICT DO NOTHING RETURNING id",
        [business.id, details.name, details.phone]
      );
      if (!client) return reply("Please contact the business to verify your customer details.");
      clientId = client.id;
    }
    const values = [business.id, clientId, provider.id, service.name, details.date, details.time, details.notes, details.duration, Number(service.price_cents), business.booking_currency, ...available.interval(details.time), business.timezone];
    if (previous) {
      result = await db.query(
        `UPDATE bookings SET provider_id = $3, service = $4, date = $5, time = $6,
           notes = $7, booking_duration_minutes = $8, booking_price_cents = $9,
           booking_price_currency = $10, booking_starts_at = $11, booking_ends_at = $12,
           booking_timezone = $13, updated_at = clock_timestamp()
         WHERE business_id = $1 AND client_id = $2 AND id = $14 AND lower(trim(coalesce(status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
         RETURNING id`,
        [...values, previous.id]
      );
    } else {
      reference = randomUUID();
      result = await db.query(
        `INSERT INTO bookings (business_id, client_id, provider_id, service, date, time, notes,
           booking_duration_minutes, booking_price_cents, booking_price_currency, booking_starts_at, booking_ends_at,
           booking_timezone, zyra_reference, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'booked') RETURNING id`,
        [...values, reference]
      );
    }
  }
  if (result.rowCount !== 1) throw new Error("Expected one booking write");
  const response = details.action === "cancel"
    ? "Your appointment has been cancelled."
    : `Your appointment is ${previous ? "rescheduled" : "booked"} for ${describe(details, business)} under ${details.name}. Your booking reference is ${reference}. Keep it private and use it to manage this booking.`;
  if (details.action === "book" && state.lastReference && state.lastReference !== reference) {
    state.multipleBookings = true;
  }
  if (details.action !== "cancel") state.lastReference = reference;
  state.completed = {
    token, action: details.action, reference, reply: response,
    appointment: await getAppointment(db, business, reference),
  };
  delete state.draft;
  const outcome = reply(response);
  if (details.action === "book") {
    const { name, phone, service, date, time, notes } = details;
    outcome.notification = { name, phone, service, date, time, notes };
  }
  return outcome;
}

function hasIdentityEvidence(value, message) {
  const text = folded(message.normalize("NFC").replace(/\s+/g, " "));
  const start = text.indexOf(folded(value));
  return value && start >= 0 && !/[\p{L}\p{M}]/u.test(text[start - 1] || "") &&
    !/[\p{L}\p{M}]/u.test(text[start + value.length] || "");
}

function updateNotes(draft, message, extractedNotes, timezone) {
  if (/^\s*(?:please\s+)?(?:clear|remove)(?: the| my)? (?:booking )?notes[.!]?\s*$/i.test(message)) {
    draft.notes = "";
    return;
  }
  const notes = clean(extractedNotes).slice(0, 500);
  const normalized = folded(notes).replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  const city = timezone.split("/").at(-1).replaceAll("_", " ").toLowerCase();
  const zoneOnly = [folded(timezone), city, city + " time", "local time", "business local time"].includes(normalized) ||
    /^(?:utc(?:[+-][\d:]+)?|gmt(?:[+-][\d:]+)?|[ecmp][sd]t|(?:eastern|central|mountain|pacific)(?: (?:standard|daylight))? time)$/.test(normalized);
  if (normalized && !zoneOnly && folded(message).replace(/\s+/g, " ").includes(normalized)) draft.notes = notes;
}

function updateDraft(draft, message, extracted, catalog, business, now) {
  const { services, providers } = catalog;
  let selectionText = message;
  for (const field of [extracted.name, extracted.notes]) {
    if (clean(field)) selectionText = selectionText.replace(clean(field), "");
  }
  const service = unique(services, extracted.service) || mentioned(services, selectionText);
  const provider = unique(providers, extracted.provider) || mentioned(providers, selectionText);
  const date = extracted.date || extractDateFromText(message);
  const time = extracted.time || extractTimeFromText(message) || message.match(/\b\d{1,2}:\d{2}\b/)?.[0];
  if (service) draft.service = service.name;
  else if (clean(extracted.service)) delete draft.service;
  if (/^(?:any|no preference)$/i.test(clean(extracted.provider)) ||
      /\b(?:any provider|anyone|no preference)\b/i.test(message)) {
    delete draft.provider;
  } else if (provider) {
    draft.provider = provider.name;
  } else if (clean(extracted.provider)) {
    draft.provider = clean(extracted.provider).slice(0, 150);
  }
  if (date) {
    const resolved = resolveRelativeDateToIso(date, business.timezone, business.locale, new Date(now));
    draft.date = validDate(resolved) ? resolved : undefined;
  }
  if (time) draft.time = normalizeTimeInput(time);
  updateNotes(draft, message, extracted.notes, business.timezone);
  if (draft.action !== "book") return;
  const name = customerName(extracted.name);
  const validPhone = phoneNumber(extracted.phone);
  const contactText = message.replace(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/g, " ");
  const phonesInMessage = contactText.match(/\+?\d[\d ().-]{5,}\d/g) || [];
  const phone = phonesInMessage.map(phoneNumber).find((value) => value && value === validPhone) ||
    (phonesInMessage.length === 1 ? phoneNumber(phonesInMessage[0]) : "");
  // A changed number requires the customer to supply the name for that number.
  if (phone && draft.phone && phone !== draft.phone) delete draft.name;
  if (phone) draft.phone = phone;
  else if (clean(extracted.phone)) {
    delete draft.phone;
    delete draft.name;
  }
  if (hasIdentityEvidence(name, message)) draft.name = name;
  else if (clean(extracted.name)) delete draft.name;
}

async function processTurn(db, business, state, message, token, interpret, now) {
  if (confirmation.test(message)) return commit(db, business, state, token, now, message);
  delete state.pending;
  if (decline.test(message)) {
    delete state.draft;
    return reply("Okay. No changes were made.");
  }

  if (/\b(?:do not|don[’']t|never)\s+(?:cancel|reschedule|rearrange|move|change)\b/i.test(message)) {
    delete state.draft;
    return reply("Okay. No changes were made.");
  }
  if (/^(?:what(?: are| time)?|when|are you|do you)\b.*\b(?:hours|open|close)\b/i.test(message)) {
    const hours = Object.entries(business.booking_hours || {})
      .filter(([, periods]) => Array.isArray(periods) && periods.length)
      .map(([day, periods]) => `${day}: ${periods.filter(Array.isArray).map((period) => period.join(" to ")).join(", ")}`)
      .join("; ");
    return reply(hours ? `Opening hours (${business.timezone}): ${hours}.` : "Please contact the business for opening hours.");
  }
  const references = [...new Set((message.match(new RegExp(uuid.source, "gi")) || []).map(folded))];
  if (references.length > 1) return reply("Please provide only the booking reference for the appointment you want to manage.");
  const catalog = await loadCatalog(db, business.id);
  const managing = /\b(?:cancel|reschedule|rearrange|move|change my (?:booking|appointment))\b/i.exec(message);
  const sameAgain = repeat.test(message);
  const [suppliedReference] = references;
  const action = managing ? managing[0].toLowerCase() === "cancel" ? "cancel" : "reschedule" : "book";
  if (managing && state.draft?.action !== action) state.draft = { action, notes: "" };
  if (!managing && /^book\b/i.test(message) && state.draft?.action !== "book") delete state.draft;
  if (sameAgain) state.draft = { action: "book", notes: "", repeat: true };
  if (suppliedReference && state.draft?.reference && folded(suppliedReference) !== folded(state.draft.reference)) {
    state.draft = { action: state.draft.action, notes: "" };
  }
  const draft = state.draft || { action: "book", notes: "" };

  const latest = suppliedReference ? message.replace(new RegExp(uuid.source, "gi"), "").trim() : message;
  const destination = managing && draft.action === "reschedule" && /\s+to\s+/i.test(latest)
    ? latest.split(/\s+to\s+/i).at(-1) : latest;
  let extracted;
  try {
    if (latest && draft.action !== "cancel") extracted = await interpret({
      message: destination, action: draft.action, knownFields: Object.keys(draft),
      services: catalog.services.map(({ name }) => name),
      providers: catalog.providers.map(({ name }) => name),
      timezone: business.timezone, locale: business.locale,
    });
  } catch {
    return { ...reply("I couldn’t read that message. Please send it again."), httpStatus: 503 };
  }

  if ((draft.action !== "book" || draft.repeat) && (suppliedReference || !draft.reference)) {
    const targetSpecified = draft.action === "cancel" && (extractDateFromText(latest) || extractTimeFromText(latest));
    const reference = suppliedReference || (!state.multipleBookings && !targetSpecified ? state.lastReference : undefined);
    state.draft = draft;
    if (!reference) {
      updateDraft(draft, destination, extracted || {}, catalog, business, now);
      return reply("Please enter the booking reference from your confirmation.");
    }
    const appointment = await getAppointment(db, business, reference);
    if (!appointment || (!draft.repeat && cancelled(appointment.status))) {
      delete draft.reference;
      return reply("I couldn’t verify an active appointment with that reference. Please check the reference.");
    }
    Object.assign(draft, {
      reference: draft.repeat ? undefined : reference,
      repeat: false,
      service: appointment.service,
      provider: appointment.provider || undefined,
      name: customerName(appointment.name),
      phone: phoneNumber(appointment.phone),
      notes: draft.action === "reschedule" ? appointment.notes || "" : "",
      date: draft.date || (draft.action === "book" ? undefined : appointment.date),
    });
  }
  const previous = await getAppointment(db, business, draft.reference);
  if (draft.action !== "book" && (!futureAppointment(previous, business.timezone, now) || cancelled(previous?.status))) {
    delete state.draft;
    return reply("The original appointment is no longer active.");
  }
  if (draft.action === "cancel") return showQuote(state, { ...draft, previous }, business);
  if (draft.action === "reschedule" && (!draft.name || !draft.phone)) {
    return reply("Please contact the business to verify the customer details on this appointment.");
  }

  if (!state.draft && /\b(?:services?|price|cost|offer|who|hours|open|close)\b/i.test(message) &&
      !nextAvailable.test(message) && !/\b(?:book|schedule)\b/i.test(message)) {
    const service = unique(catalog.services, extracted?.service) || mentioned(catalog.services, message);
    const provider = mentioned(catalog.providers, message);
    const services = service ? [service] : catalog.services.filter(({ name }) => !provider || provider.services.includes(name));
    const list = services.map((item) => {
      const staff = catalog.providers.filter(({ services }) => services.includes(item.name)).map(({ name }) => name);
      return `${item.name}: ${priceOf(item, business) || "price unavailable"}, ${item.duration_minutes} minutes${staff.length ? " with " + staff.join(", ") : ""}.`;
    });
    return reply(list.join(" ") || "No matching services are available.");
  }

  updateDraft(draft, destination, extracted || {}, catalog, business, now);
  if (!state.draft && !draft.service && !draft.date && !draft.time && !draft.provider && !draft.name &&
      !draft.phone && !/\b(?:book|appointment|schedule)\b/i.test(message)) {
    return reply(`Welcome to ${business.name}. I can help you book, reschedule or cancel an appointment, or check services and opening hours.`);
  }
  state.draft = draft;
  if (nextAvailable.test(message)) draft.nextAvailable = true;
  if (draft.time) delete draft.nextAvailable;
  const missing = [];
  if (!draft.service) missing.push("service");
  if (!draft.date && !draft.nextAvailable) missing.push("appointment date");
  if (!draft.time && !draft.nextAvailable) missing.push("appointment time");
  if (!draft.name) missing.push("name");
  if (!draft.phone) missing.push("phone number");
  if (missing.length) return reply(`Please provide your ${missing.join(", ")}.`);

  const identity = previous ? { clientId: previous.client_id } : await findClient(db, business, draft);
  if (identity.ambiguous) return reply("Please contact the business to verify your customer details.");
  if (draft.nextAvailable) {
    const initial = draft.date || resolveRelativeDateToIso("today", business.timezone, business.locale, new Date(now));
    for (let days = 0; days < (draft.date ? 1 : 14); days++) {
      const date = new Date(Date.parse(initial) + days * 86400000).toISOString().slice(0, 10);
      const { available, error } = await checkAvailability(db, business, { ...draft, date }, catalog, identity, previous, now);
      if (error) return reply(error);
      const [suggestion] = suggestTimes(available);
      if (suggestion) {
        draft.date = date;
        draft.time = suggestion.time;
        delete draft.nextAvailable;
        break;
      }
    }
    if (!draft.time) return reply("I couldn’t find a suitable opening in the search period. What date would you like to check?");
  }

  const { available, service, error } = await checkAvailability(db, business, draft, catalog, identity, previous, now);
  if (error) return reply(error);
  const [provider] = available(draft.time);
  if (!provider) return slotUnavailable(state, available, draft.time);
  return showQuote(state, quote(draft, business, service, provider, previous), business);
}

export function createBookingChat({ pool, interpret, notify, clock = Date.now }) {
  // Bound local pool pressure while model requests hold a database connection.
  const active = new Set();
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    const message = clean(req.body?.message);
    const slug = clean(req.body?.businessSlug) || "demo";
    const sessionId = clean(req.body?.sessionId);
    if (!message || message.length > 3000 || slug.length > 150 || !sessionPattern.test(sessionId)) {
      return res.status(400).json(reply("Please provide a valid chat session and a message of up to 3,000 characters."));
    }

    const key = JSON.stringify([slug, folded(sessionId)]);
    if (active.has(key) || active.size >= 8) {
      return res.status(429).set("Retry-After", "2").json(reply("The chat is busy. Please try again shortly."));
    }
    active.add(key);
    let db;
    let outcome;
    try {
      db = await pool.connect();
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await db.query("SET LOCAL DateStyle = 'ISO, YMD'");
      await db.query("SET LOCAL TIME ZONE 'UTC'");
      // Same-session turns are ordered across workers. Only confirmation turns lock the business.
      const fields = "id, name, timezone, locale, booking_hours, booking_currency";
      const lookup = await db.query(`SELECT ${fields} FROM businesses WHERE slug = $1`, [slug]);
      let business = lookup.rows[0];
      if (!business) {
        await db.query("ROLLBACK");
        return res.status(404).json(reply("I couldn’t find this business."));
      }
      const { rows: [session] } = await db.query(
        `INSERT INTO zyra_chat_sessions (business_slug, session_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + interval '30 minutes')
         ON CONFLICT (business_slug, session_id) DO UPDATE
         SET state = CASE WHEN zyra_chat_sessions.expires_at > clock_timestamp()
           THEN zyra_chat_sessions.state ELSE '{}'::jsonb END
         RETURNING state`,
        [slug, sessionId]
      );
      // A retired slug may be reassigned, so a session must belong to the same business ID.
      const state = session.state.businessId === String(business.id)
        ? session.state : { businessId: String(business.id) };
      const token = clean(req.body.confirmationToken);
      if (confirmation.test(message) && token && token === state.pending?.token && state.pending.until > Date.now()) {
        const locked = await db.query(
          `SELECT ${fields} FROM businesses WHERE id = $1 AND slug = $2 FOR UPDATE`,
          [business.id, slug]
        );
        if (!locked.rows[0]) {
          await db.query("ROLLBACK");
          return res.status(404).json(reply("I couldn’t find this business."));
        }
        business = locked.rows[0];
      }
      business.timezone ||= "Europe/London";
      business.locale ||= "en-GB";
      outcome = await processTurn(db, business, state, message, token, interpret, clock());
      await db.query(
        `UPDATE zyra_chat_sessions SET state = $3, expires_at = clock_timestamp() + interval '30 minutes'
         WHERE business_slug = $1 AND session_id = $2`,
        [slug, sessionId, JSON.stringify(state)]
      );
      await db.query("COMMIT");
    } catch (error) {
      if (db) await db.query("ROLLBACK").catch(() => {});
      if (process.env.NODE_ENV !== "test") console.error("Booking transaction failed", error?.code || "internal");
      return res.status(500).json(reply("Something went wrong. Please try again."));
    } finally {
      active.delete(key);
      db?.release();
    }
    const { notification, httpStatus = 200, ...response } = outcome;
    res.status(httpStatus).json(response);
    if (notification && notify) await Promise.resolve().then(() => notify(notification)).catch(() => {
      console.error("Booking notification failed after calendar commit.");
    });
  };
}
