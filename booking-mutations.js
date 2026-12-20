import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { calendar, futureAppointment, loadCatalog } from "./booking-calendar.js";

const businessFields = `id, name, timezone, locale, booking_hours, booking_currency,
  to_jsonb(b)->'closure_dates' AS closure_dates, to_jsonb(b)->>'brand_accent' AS brand_accent`;
const activeBusiness = "coalesce((to_jsonb(b)->>'assistant_active')::boolean, true)";
const folded = (value) => typeof value === "string" ? value.trim().toLowerCase() : "";
export const unique = (items, name) => {
  const matches = items.filter((item) => [item.name, ...(item.aliases ?? [])].some((label) => folded(label) === folded(name)));
  return matches.length === 1 ? matches[0] : undefined;
};

function configuredBusiness(business) {
  if (!business) return;
  return { ...business, timezone: business.timezone || "Europe/London", locale: business.locale || "en-GB" };
}

export async function loadBookingBusiness(db, slug) {
  const { rows: [business] } = await db.query(`SELECT ${businessFields} FROM businesses b WHERE slug = $1 AND ${activeBusiness}`, [slug]);
  return configuredBusiness(business);
}

export async function findClient(db, business, draft) {
  const { rows } = await db.query(
    `SELECT id FROM clients WHERE business_id = $1 AND
      regexp_replace(phone, '[^0-9+]', '', 'g') = $2
      AND lower(regexp_replace(trim(name), '[[:space:]]+', ' ', 'g')) = lower($3)`,
    [business.id, draft.phone, draft.name]
  );
  if (rows.length > 1) return { ambiguous: true };
  return { clientId: rows[0]?.id };
}

export async function getAppointment(db, business, reference) {
  if (!reference) return;
  return readAppointment(db, business, "b.zyra_reference", reference);
}

export function getAppointmentById(db, business, id) {
  return readAppointment(db, business, "b.id", id, true);
}

async function readAppointment(db, business, column, value, includeSnapshots = false) {
  const { rows: [row] } = await db.query(
    `SELECT b.id, b.client_id, b.provider_id, b.service, b.date::text AS date,
      left(b.time::text, 5) AS time, b.notes, b.status, b.zyra_reference,
      coalesce(to_jsonb(b)->>'attendance_state','scheduled') AS attendance_state,
      b.booking_starts_at::text, b.booking_timezone,
      ${includeSnapshots ? "b.booking_ends_at::text, b.booking_duration_minutes, b.booking_price_cents, b.booking_price_currency," : ""}
      b.updated_at::text AS version, c.name, c.phone, p.name AS provider
      FROM bookings b JOIN clients c ON c.id = b.client_id AND c.business_id = b.business_id
      LEFT JOIN providers p ON p.id = b.provider_id AND p.business_id = b.business_id
      WHERE b.business_id = $1 AND ${column} = $2`,
    [business.id, value]
  );
  return row;
}

export function appointmentSnapshot(appointment) {
  return createHash("sha256").update(JSON.stringify(appointment)).digest("hex");
}

export function priceOf(service, business) {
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

export function quote(draft, business, service, provider, previous) {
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

export async function checkAvailability(db, business, draft, catalog, identity, previous, now) {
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

// The caller owns the transaction and must authenticate the requested action before calling.
export async function commitBookingChange(db, tenant, details, clock, expiresAt, authorize) {
  if (!["book", "reschedule", "cancel"].includes(details.action)) throw new Error("Unsupported booking action");
  const { rows: [locked] } = await db.query(
    `SELECT ${businessFields} FROM businesses b WHERE id = $1 AND slug = $2 AND ${activeBusiness} FOR UPDATE`,
    [tenant.id, tenant.slug]
  );
  const business = configuredBusiness(locked);
  if (!business) return { kind: "missing-business" };
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return { kind: "expired" };
  if (authorize && !await authorize(db, business)) return { kind: "unauthorized" };
  if (expiresAt <= Date.now()) return { kind: "expired" };
  const now = clock();
  const previous = details.action === "book" ? null : details.bookingId
    ? await getAppointmentById(db, business, details.bookingId)
    : await getAppointment(db, business, details.reference);
  const snapshotMatches = previous && (details.expectedSnapshot
    ? appointmentSnapshot(previous) === details.expectedSnapshot
    : isDeepStrictEqual(previous, details.previous));
  if (details.action !== "book" &&
      (!snapshotMatches || previous.attendance_state !== "scheduled" || !futureAppointment(previous, business.timezone, now) ||
       ["cancelled", "canceled"].includes(folded(previous.status)))) {
    return { kind: "appointment-changed" };
  }
  let reference = previous?.zyra_reference;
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
    if (identity.ambiguous) return { kind: "identity-conflict" };
    // Preserve the exact provider shown in the quote even when the draft allowed any provider.
    const { available, service, error } = await checkAvailability(db, business, details, await loadCatalog(db, business.id), identity, previous, now);
    if (error) return { kind: "unavailable", error };
    const provider = available(details.time)[0];
    if (!provider || String(provider.id) !== String(details.providerId)) {
      return { kind: "slot-conflict", available };
    }
    const refreshed = quote(details, business, service, provider, previous);
    if (details.serviceId !== refreshed.serviceId || details.price !== refreshed.price ||
        details.duration !== refreshed.duration || details.timezone !== refreshed.timezone) {
      return { kind: "quote-changed", details: refreshed, business };
    }
    let clientId = identity.clientId;
    if (!clientId) {
      const { rows: [client] } = await db.query(
        "INSERT INTO clients (business_id, name, phone, notes) VALUES ($1, $2, $3, '') ON CONFLICT DO NOTHING RETURNING id",
        [business.id, details.name, details.phone]
      );
      if (!client) return { kind: "identity-conflict" };
      clientId = client.id;
    }
    const values = [business.id, clientId, provider.id, service.name, details.date, details.time, details.bookingId ? previous.notes : details.notes, details.duration, Number(service.price_cents), business.booking_currency, ...available.interval(details.time), business.timezone];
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
  return { kind: "saved", business, reference, bookingId: result.rows[0].id, previous };
}
