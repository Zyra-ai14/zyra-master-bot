import { followUpNotice, recordHumanFollowUp } from "./human-follow-up.js";
import { frontDeskAnswer, readPublicFrontDesk } from "./front-desk.js";
import { ChatQuotaExceeded } from "./chat-admission.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  checkAvailability, commitBookingChange, findClient, getAppointment, loadBookingBusiness, priceOf, quote, unique,
} from "./booking-mutations.js";
import { futureAppointment, loadCatalog, suggestTimes, validDate, wallTime } from "./booking-calendar.js";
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
const catalogInquiry = /\b(?:services?|price|cost|offer|who|hours|open|close)\b/i;
const dayNames = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const clean = (value) => typeof value === "string" ? value.trim() : "";
const folded = (value) => clean(value).toLowerCase();

function phoneNumber(value) {
  const phone = clean(value).replace(/[\s().-]/g, "");
  return /^\+?\d{7,15}$/.test(phone) ? phone : "";
}

function maskPhoneSpans(message) {
  // Preserve recognized date literals. Keep phone-like strings out of model input.
  return message.replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[./-]\d{1,2}[./-]\d{4}\b|\+?\d[\d ().-]{5,}\d/g, (value) => {
    if (/^(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})$/.test(value)) return value;
    return value.replace(/\D/g, "").length >= 7 ? "[phone removed]" : value;
  });
}

function customerName(value) {
  const name = clean(value).normalize("NFC").replace(/\s+/g, " ");
  if (name.length > 100 || !/^\p{L}[\p{L}\p{M} .’'-]*$/u.test(name) ||
      /^(?:new (?:client|customer)|unknown|none|null|n\/?a|test|customer|client|guest|anonymous|yes|no|confirm|please|thanks|today|tomorrow|(?:next )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday))$/i.test(name)) return "";
  return name;
}

function mentioned(items, input) {
  const terms = items.flatMap((item) => [item.name, ...(item.aliases ?? [])].map((label) => ({ item, label })));
  return terms.sort((a, b) => b.label.length - a.label.length).find(({ label }) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?:^|[^\\p{L}\\p{N}])" + escaped + "(?=$|[^\\p{L}\\p{N}])", "iu").test(input);
  })?.item;
}

function describe(draft, business) {
  const date = formatCustomerDate(draft.date, business.locale);
  return `${draft.service}${draft.provider ? " with " + draft.provider : ""} on ${date} at ${formatTimeForHumans(draft.time)} (${draft.booking_timezone || business.timezone})`;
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
  const contact = details.referenceContact ? "the customer on the original appointment" :
    `${details.name}, phone ending in ${details.phone.slice(-4)}`;
  const visibleNotes = !details.referenceContact && details.notes ? maskPhoneSpans(details.notes) : "";
  const notes = visibleNotes ? ` Notes: ${visibleNotes}${/[.!?]$/.test(visibleNotes) ? "" : "."}` : "";
  return {
    reply: `${verb} ${describe(details, business)} for ${contact}. Duration: ${details.duration} minutes. Price: ${details.price}.${notes} Reply “confirm” to proceed.`,
    confirmationToken,
  };
}

function slotUnavailable(state, available, requested) {
  const suggestions = suggestTimes(available, requested);
  delete state.draft.time;
  if (!suggestions.length) return reply("There are no suitable times on that date. What other date works for you?");
  return reply(`That time is unavailable. Available times include ${suggestions.map(({ time, provider }) => `${formatTimeForHumans(time)} with ${provider.name}`).join(", ")}. Which time would you like?`);
}

async function commit(db, business, slug, state, token, clock, message) {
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
  const result = await commitBookingChange(db, { id: business.id, slug }, details, clock, pending.until);
  switch (result.kind) {
    case "expired":
      return reply("Please use the latest booking summary to confirm, or tell me the details you’d like to book.");
    case "missing-business":
      return { ...reply("I couldn’t find this business."), httpStatus: 404 };
    case "appointment-changed":
      delete state.draft;
      return reply("The original appointment has changed. Please start again with its booking reference.");
    case "identity-conflict":
      return reply("Please contact the business to verify your customer details.");
    case "unavailable":
      return reply(result.error);
    case "slot-conflict":
      return slotUnavailable(state, result.available, details.time);
    case "quote-changed":
      return showQuote(state, result.details, result.business);
    case "saved":
      break;
    default:
      throw new Error("Unexpected booking mutation result");
  }
  const { reference, business: confirmedBusiness } = result;
  const response = details.action === "cancel"
    ? "Your appointment has been cancelled."
    : `Your appointment is ${details.action === "reschedule" ? "rescheduled" : "booked"} for ${describe(details, confirmedBusiness)}${details.referenceContact ? "" : " under " + details.name}. Your booking reference is ${reference}. Keep it private and use it to manage this booking.`;
  if (details.action === "book" && state.lastReference && state.lastReference !== reference) {
    state.multipleBookings = true;
  }
  if (details.action !== "cancel") state.lastReference = reference;
  state.completed = {
    token, action: details.action, reference, reply: response,
    appointment: await getAppointment(db, confirmedBusiness, reference),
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
  const contactText = message.replace(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/g, " ");
  const phonesInMessage = contactText.match(/\+?\d[\d ().-]{5,}\d/g) || [];
  const phone = phonesInMessage.length === 1 ? phoneNumber(phonesInMessage[0]) : "";
  // A changed number requires the customer to supply the name for that number.
  if (phone && draft.phone && phone !== draft.phone) delete draft.name;
  if (phone) draft.phone = phone;
  else if (phonesInMessage.length || clean(extracted.phone)) {
    delete draft.phone;
    delete draft.name;
  }
  if (hasIdentityEvidence(name, message)) draft.name = name;
  else if (clean(extracted.name)) delete draft.name;
}

async function processTurn(db, business, slug, state, message, token, interpret, clock, frontDesk) {
  if (confirmation.test(message)) return commit(db, business, slug, state, token, clock, message);
  const now = clock();
  if (decline.test(message)) {
    delete state.pending;
    delete state.draft;
    return reply("Okay. No changes were made.");
  }

  if (/\b(?:do not|don[’']t|never)\s+(?:cancel|reschedule|rearrange|move|change)\b/i.test(message)) {
    delete state.pending;
    delete state.draft;
    return reply("Okay. No changes were made.");
  }
  const informationalReply = (answer) => {
    const pending = state.pending;
    if (!pending || pending.until <= Date.now() || token !== pending.token) {
      delete state.pending;
      return reply(answer);
    }
    return { ...reply(answer), confirmationToken: pending.token };
  };
  if (/^(?:what(?: are| time)?|when|are you|do you)\b.*\b(?:hours|open|close)\b/i.test(message)) {
    const hours = Object.entries(dayNames).map(([day, label]) => [label, business.booking_hours?.[day]])
      .filter(([, periods]) => Array.isArray(periods) && periods.length)
      .map(([day, periods]) => `${day}: ${periods.filter(Array.isArray).map((period) => period.join(" to ")).join(", ")}`)
      .join("\n");
    const requested = extractDateFromText(message);
    const day = requested && resolveRelativeDateToIso(requested, business.timezone, business.locale, new Date(now));
    if (day && business.closure_dates?.includes(day)) {
      return informationalReply(`The business is closed on ${formatCustomerDate(day, business.locale)}.`);
    }
    const today = wallTime(now, business.timezone).slice(0, 10);
    const upcoming = (business.closure_dates ?? []).filter((date) => date >= today).slice(0, 3);
    const closures = upcoming.length ? "\n\nUpcoming closures: " + upcoming.map((date) => formatCustomerDate(date, business.locale)).join("; ") + "." : "";
    return informationalReply(hours ? `Opening hours (${business.timezone}):\n${hours}${closures}` : "Please contact the business for opening hours.");
  }
  if (frontDesk) {
    const bookingIntent = nextAvailable.test(message) || repeat.test(message) ||
      /\b(?:book(?:ing)?|appointment|schedule|reschedule|rearrange|cancel|move|availability|available|slot)\b/i.test(message) ||
      Boolean(extractTimeFromText(message) || extractDateFromText(message));
    const desk = await readPublicFrontDesk(db, business.id);
    const answer = frontDeskAnswer(desk, message, { bookingIntent, bookingReference: uuid.test(message),
      catalogInquiry: !state.draft && catalogInquiry.test(message) });
    if (answer) return informationalReply(answer);
  }
  const managementQuestion = /^(?:how (?:do|can|should) (?:i|we)|what (?:if|happens if)|can you explain|do you charge)\b.*\b(?:cancel|cancellation|reschedule|rescheduling|rearrange|move (?:my|an|a|the) appointment)\b/i;
  if (managementQuestion.test(message)) {
    return informationalReply("To cancel or move an appointment, say what you’d like to do and include the booking reference. I’ll show you the change before you confirm.");
  }
  delete state.pending;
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
      message: maskPhoneSpans(destination), action: draft.action, knownFields: Object.keys(draft),
      services: catalog.services.map(({ name }) => name),
      providers: catalog.providers.map(({ name }) => name),
      timezone: business.timezone, locale: business.locale,
    }, business.id);
  } catch (error) {
    if (error instanceof ChatQuotaExceeded) {
      return { ...reply("The chat is temporarily unavailable. Please try again later."), httpStatus: 429 };
    }
    return { ...reply("I couldn’t read that message. Please send it again."), httpStatus: 503 };
  }

  if ((draft.action !== "book" || draft.repeat) && (suppliedReference || !draft.reference)) {
    if (draft.action === "cancel") {
      const date = extractDateFromText(latest);
      const time = extractTimeFromText(latest);
      if (date) draft.targetDate = date;
      if (time) draft.targetTime = time;
    }
    const targetSpecified = draft.action === "cancel" && Boolean(draft.targetDate || draft.targetTime);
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
    if (targetSpecified) {
      const zone = appointment.booking_timezone || business.timezone;
      const dateMatches = !draft.targetDate ||
        resolveRelativeDateToIso(draft.targetDate, zone, business.locale, new Date(now)) === appointment.date;
      const timeMatches = !draft.targetTime || normalizeTimeInput(draft.targetTime) === normalizeTimeInput(appointment.time);
      if (!dateMatches || !timeMatches) {
        delete state.draft;
        return reply("The date or time you gave doesn’t match that booking reference. Please check both and ask to cancel again.");
      }
    }
    Object.assign(draft, {
      reference: draft.repeat ? undefined : reference,
      repeat: false,
      referenceContact: true,
      service: appointment.service,
      provider: appointment.provider || undefined,
      name: customerName(appointment.name),
      phone: phoneNumber(appointment.phone),
      notes: draft.action === "reschedule" ? appointment.notes || "" : "",
      date: draft.date || (draft.action === "book" ? undefined : appointment.date),
    });
  }
  const previous = await getAppointment(db, business, draft.reference);
  if (draft.action !== "book" && (!futureAppointment(previous, business.timezone, now) || cancelled(previous?.status) || previous?.attendance_state !== "scheduled")) {
    delete state.draft;
    return reply("The original appointment is no longer active.");
  }
  if (draft.action === "cancel") return showQuote(state, { ...draft, previous }, business);
  if (draft.action === "reschedule" && (!draft.name || !draft.phone)) {
    return reply("Please contact the business to verify the customer details on this appointment.");
  }

  if (!state.draft && catalogInquiry.test(message) &&
      !nextAvailable.test(message) && !/\b(?:book|schedule)\b/i.test(message)) {
    const service = unique(catalog.services, extracted?.service) || mentioned(catalog.services, message);
    const provider = mentioned(catalog.providers, message);
    const services = service ? [service] : catalog.services.filter(({ name }) => !provider || provider.services.includes(name));
    const list = services.map((item) => {
      const staff = catalog.providers.filter(({ services }) => services.includes(item.name)).map(({ name }) => name);
      return `${item.name}: ${priceOf(item, business) || "price unavailable"}, ${item.duration_minutes} minutes${staff.length ? " with " + staff.join(", ") : ""}.`;
    });
    return reply(list.length > 1 ? list.map((item) => "• " + item).join("\n") : list[0] || "I couldn’t find a matching service.");
  }

  updateDraft(draft, destination, extracted || {}, catalog, business, now);
  if (!state.draft && !draft.service && !draft.date && !draft.time && !draft.provider && !draft.name &&
      !draft.phone && !/\b(?:book|appointment|schedule)\b/i.test(message)) {
    return reply(`Hi! I’m the assistant for ${business.name}. I can help with appointments, services and opening hours. What can I help you with?`);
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
  if (missing.length) return reply(`To continue, I’ll need your ${missing.join(", ")}.`);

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

export function createBookingChat({ pool, interpret, notify, clock = Date.now, frontDesk = false, humanFollowUp = false }) {
  // Bound local pool pressure while model requests hold a database connection.
  const active = new Set();
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    const message = clean(req.body?.message);
    const slug = clean(req.body?.businessSlug) || "demo";
    const sessionId = clean(req.body?.sessionId);
    const followUp = req.body?.followUp;
    if ((!message && !followUp) || (followUp && (!humanFollowUp || message)) || message.length > 3000 || slug.length > 150 || !sessionPattern.test(sessionId)) {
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
      const business = await loadBookingBusiness(db, slug);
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
      outcome = followUp ? await recordHumanFollowUp(db, business.id, sessionId, followUp) :
        await processTurn(db, business, slug, state, message, token, interpret, clock, frontDesk);
      if (humanFollowUp && !followUp && req.body.widget === true &&
          (await db.query("SELECT 1 FROM business_front_desk WHERE business_id=$1 AND enabled AND accept_follow_up", [business.id])).rowCount) {
        outcome.followUpNotice = followUpNotice;
      }
      await db.query(
        `UPDATE zyra_chat_sessions SET state = $3, expires_at = clock_timestamp() + interval '30 minutes'
         WHERE business_slug = $1 AND session_id = $2`,
        [slug, sessionId, JSON.stringify(state)]
      );
      await db.query("COMMIT");
      if (business.brand_accent && /^#[0-9a-f]{6}$/i.test(business.brand_accent)) {
        outcome.brand = { name: business.name, accent: business.brand_accent };
      } else if (req.body?.widget === true) {
        outcome.brand = { name: business.name };
      }
    } catch (error) {
      if (db) await db.query("ROLLBACK").catch(() => {});
      if (process.env.NODE_ENV !== "test") console.error("Booking transaction failed", /^[A-Z0-9]{5}$/.test(error?.code ?? "") ? error.code : "internal");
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
