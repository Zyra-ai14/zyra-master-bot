import { normalizeTimeInput } from "./booking-dates.js";

const minute = 60000;
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const formatters = new Map();

export function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

function wallTime(instant, zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone, dateStyle: "short", timeStyle: "short", hourCycle: "h23",
    }));
  }
  return formatters.get(zone).format(instant).replace(" ", "T");
}

function slotClock(date, zone) {
  const noon = Date.parse(date + "T12:00Z");
  const offsets = new Set([-1, 0, 1].map((day) => {
    const sample = noon + day * 86400000;
    return Date.parse(wallTime(sample, zone) + "Z") - sample;
  }));
  return (time) => {
    const local = date + "T" + time;
    const candidates = [...offsets].map((offset) => Date.parse(local + "Z") - offset)
      .filter((instant) => wallTime(instant, zone) === local);
    return candidates.length === 1 ? candidates[0] : null;
  };
}

export function futureAppointment(appointment, zone, now) {
  const time = normalizeTimeInput(appointment?.time);
  if (appointment?.booking_starts_at) return Date.parse(appointment.booking_starts_at) > now;
  return Boolean(time && validDate(appointment.date) && slotClock(appointment.date, zone)(time) > now);
}

function minuteOfDay(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function openingPeriods(hours, date) {
  const weekday = weekdays[new Date(date).getUTCDay()];
  const periods = hours?.[weekday];
  if (!Array.isArray(periods)) return [];
  const windows = periods.flatMap((period) => {
    if (!Array.isArray(period) || period.length !== 2) return [];
    const [open, close] = period;
    if (normalizeTimeInput(open) !== open || !open ||
        !close || (close !== "24:00" && normalizeTimeInput(close) !== close)) return [];
    const from = minuteOfDay(open);
    const until = minuteOfDay(close);
    return from < until ? [[from, until]] : [];
  });
  return windows.sort(([a], [b]) => a - b).reduce((merged, window) => {
    const previous = merged.at(-1);
    if (previous && window[0] <= previous[1]) previous[1] = Math.max(previous[1], window[1]);
    else merged.push(window);
    return merged;
  }, []);
}

export async function loadCatalog(db, businessId) {
  const { rows: services } = await db.query(
    "SELECT id, name, description, price_cents, duration_minutes FROM services WHERE business_id = $1 AND is_active ORDER BY name, id",
    [businessId]
  );
  const { rows: providers } = await db.query(
    `SELECT p.id, p.name, ARRAY(SELECT s.name FROM provider_services ps
       JOIN services s ON s.id = ps.service_id
       WHERE ps.provider_id = p.id AND s.business_id = p.business_id AND s.is_active
       ORDER BY s.name) AS services
     FROM providers p WHERE p.business_id = $1 AND p.is_active ORDER BY p.name, p.id`,
    [businessId]
  );
  return { services, providers };
}

export async function calendar(db, { business, service, date, providers, clientId, excludeId, now }) {
  const periods = openingPeriods(business.booking_hours, date);
  if (!periods.length || !providers.length) return () => [];
  const clock = slotClock(date, business.timezone);
  const { rows } = await db.query(
    `SELECT b.id, b.client_id, b.provider_id, b.time, b.date::text AS date, b.booking_starts_at, b.booking_ends_at,
       COALESCE(b.booking_duration_minutes, (
         SELECT MAX(s.duration_minutes) FROM services s
         WHERE s.business_id = b.business_id AND lower(s.name) = lower(b.service)
       )) AS duration
     FROM bookings b WHERE b.business_id = $1
       AND lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
       AND (
         (b.booking_starts_at IS NOT NULL AND b.booking_starts_at < $4 AND b.booking_ends_at > $5)
         OR (b.booking_starts_at IS NULL AND (
           b.date IS NULL OR b.date::text IN ($2, $3) OR b.date::text !~ '^\\d{4}-\\d{2}-\\d{2}$'
         ))
       )`,
    [business.id, date, new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10),
      new Date(Date.parse(date) + 2 * 86400000), new Date(Date.parse(date) - 86400000)]
  );
  const conflicts = rows.filter((row) => String(row.id) !== String(excludeId)).map((row) => {
    if (row.booking_starts_at) return { ...row, start: +row.booking_starts_at, end: +row.booking_ends_at };
    const timeText = String(row.time);
    const seconds = /^(\d{1,2}:\d{2}):([0-5]\d(?:\.\d+)?)$/.exec(timeText);
    const time = normalizeTimeInput(seconds?.[1] || timeText);
    const startMinute = time && validDate(row.date)
      ? (row.date === date ? clock : slotClock(row.date, business.timezone))(time)
      : null;
    const start = startMinute === null ? null : startMinute + Number(seconds?.[2] || 0) * 1000;
    const duration = Number(row.duration);
    return {
      ...row, start,
      end: start !== null && duration > 0 ? start + duration * minute : null,
    };
  });
  const available = (time) => {
    const local = minuteOfDay(time);
    const duration = Number(service.duration_minutes);
    if (!periods.some(([open, close]) => local >= open && local + duration <= close)) return [];
    const start = clock(time);
    const end = start + duration * minute;
    if (start === null || start <= now) return [];
    // Reject appointments spanning a local clock jump, including a repeated hour.
    const finalWallTime = new Date(Date.parse(date + "T" + time + "Z") + (duration - 1) * minute);
    if (clock(finalWallTime.toISOString().slice(11, 16)) !== end - minute) return [];
    return providers.filter((provider) => !conflicts.some((row) => {
      const sameResource = row.provider_id == null || String(row.provider_id) === String(provider.id) ||
        (clientId != null && String(row.client_id) === String(clientId));
      return sameResource && (row.end === null || (start < row.end && row.start < end));
    }));
  };
  available.interval = (time) => {
    const start = clock(time);
    return [new Date(start), new Date(start + Number(service.duration_minutes) * minute)];
  };
  return available;
}

export function suggestTimes(available, requested = "00:00") {
  const nearest = minuteOfDay(requested);
  const suggestions = [];
  const suggestedOffsets = [];
  const offsets = Array.from({ length: 1440 }, (_, index) => index)
    .sort((a, b) => Math.abs(a - nearest) - Math.abs(b - nearest));
  for (const offset of offsets) {
    // Keep the closest slot, then give callers meaningfully different options.
    if (suggestedOffsets.some((offered) => Math.abs(offset - offered) < 15)) continue;
    const time = `${String(Math.floor(offset / 60)).padStart(2, "0")}:${String(offset % 60).padStart(2, "0")}`;
    const [provider] = available(time);
    if (provider) {
      suggestions.push({ time, provider });
      suggestedOffsets.push(offset);
    }
    if (suggestions.length === 3) break;
  }
  return suggestions;
}
