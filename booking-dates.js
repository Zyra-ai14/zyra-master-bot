const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthPattern = months.join("|");
const writtenDate = new RegExp(`\\b(?:(${monthPattern}) (\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${monthPattern}))(?:,? (\\d{4}))?\\b`, "i");
const relativeDate = new RegExp(`\\b(today|tomorrow|(?:next )?(?:${weekdays.join("|")}))\\b`, "i");
const numericDate = /\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\b/;
const isoDate = /\b\d{4}-\d{2}-\d{2}\b/;

const iso = (date) => date.toISOString().slice(0, 10);
const pad = (value) => String(value).padStart(2, "0");

export function formatCustomerDate(date, locale) {
  if (!date || !isoDate.test(date) || !Number.isFinite(Date.parse(date))) return date;
  return new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" }).format(new Date(date));
}

export function normalizeTimeInput(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw) ||
    /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(raw) ||
    /^(\d{2})(\d{2})$/.exec(raw);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const meridiem = match[3];
  if (minute > 59 || hour > 23 || (meridiem && (hour < 1 || hour > 12))) return null;
  if (meridiem) hour = hour % 12 + (meridiem === "pm" ? 12 : 0);
  return `${pad(hour)}:${pad(minute)}`;
}

export function extractTimeFromText(value) {
  return normalizeTimeInput(value) || normalizeTimeInput(
    value.match(/\b(?:\d{1,2})(?::\d{2})?\s*(?:am|pm)\b/i)?.[0] ||
    value.match(/\b\d{1,2}:\d{2}\b/)?.[0]
  );
}

export function extractDateFromText(value) {
  return (value.match(isoDate) || value.match(numericDate) || value.match(writtenDate) ||
    value.match(relativeDate))?.[0];
}

function exactDate(year, month, day) {
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    ? iso(date) : null;
}

export function resolveRelativeDateToIso(value, timeZone, locale, now = new Date()) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  // The extractor may preserve the weekday together with the written date.
  const weekdayPrefix = /^([a-z]+),?\s+(.+)$/.exec(raw);
  if (weekdayPrefix && weekdays.includes(weekdayPrefix[1]) &&
      weekdayPrefix[2].match(writtenDate)?.[0] === weekdayPrefix[2]) {
    const date = resolveRelativeDateToIso(weekdayPrefix[2], timeZone, locale, now);
    return date && weekdays[new Date(date).getUTCDay()] === weekdayPrefix[1] ? date : null;
  }
  if (raw.match(isoDate)?.[0] === raw) return raw;

  const numeric = raw.match(numericDate);
  if (numeric?.[0] === raw) {
    const order = new Intl.DateTimeFormat(locale, { timeZone: "UTC" }).formatToParts(now)
      .find(({ type }) => type === "month" || type === "day")?.type;
    const [, first, second, year] = numeric.map(Number);
    return order === "month" ? exactDate(year, first - 1, second) : exactDate(year, second - 1, first);
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
  }).formatToParts(now);
  const local = Object.fromEntries(parts.map(({ type, value: part }) => [type, Number(part)]));
  const day = new Date(Date.UTC(local.year, local.month - 1, local.day));
  if (raw === "today") return iso(day);
  if (raw === "tomorrow") return iso(new Date(+day + 86400000));

  const written = raw.match(writtenDate);
  if (written?.[0] === raw) {
    const month = months.indexOf(written[1] || written[4]);
    const number = Number(written[2] || written[3]);
    const year = Number(written[5] || local.year);
    return exactDate(year + (!written[5] && (month < local.month - 1 ||
      (month === local.month - 1 && number < local.day)) ? 1 : 0), month, number);
  }

  const nextWeek = raw.startsWith("next ");
  const weekday = weekdays.indexOf(raw.replace(/^next /, ""));
  if (weekday === -1) return null;
  const until = nextWeek
    ? 7 - (day.getUTCDay() + 6) % 7 + (weekday + 6) % 7
    : (weekday - day.getUTCDay() + 7) % 7 || 7;
  return iso(new Date(+day + until * 86400000));
}

export function formatTimeForHumans(time) {
  if (typeof time !== "string" || !/^\d{2}:\d{2}$/.test(time)) return time;
  const [hour, minute] = time.split(":").map(Number);
  return `${hour % 12 || 12}${minute ? ":" + pad(minute) : ""}${hour >= 12 ? "pm" : "am"}`;
}
