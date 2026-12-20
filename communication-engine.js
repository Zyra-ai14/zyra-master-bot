import { slotClock, validDate, wallTime } from "./booking-calendar.js";
import { preferenceAllows } from "./communication-preferences.js";

export const communicationKinds = ["confirmation", "reminder", "cancellation", "reschedule", "follow_up", "rebooking", "no_show", "campaign"];
const operational = {
  confirmation: "Your {service} appointment with {business} is confirmed for {appointment}.",
  reminder: "A reminder from {business}: your {service} appointment is on {appointment}.",
  cancellation: "Your {service} appointment with {business} for {appointment} was cancelled.",
  reschedule: "Your {service} appointment with {business} has moved to {appointment}.",
};
const marketing = {
  follow_up: "{business} would welcome feedback about your recent appointment.",
  rebooking: "If you’d like another appointment, contact {business} to check availability.",
  no_show: "If you missed your appointment and would like to rebook, contact {business}.",
  campaign: "Contact {business} to learn what’s available.",
};
export const purposeFor = (kind) => Object.hasOwn(operational, kind) ? "appointment" : "marketing";

export const defaultCommunicationSettings = () => ({
  version: 0, channel: "sms", start_hour: 9, end_hour: 19, history_days: 30,
  rules: Object.fromEntries(communicationKinds.map((kind) => [kind, {
    enabled: false, minutes: ({ reminder: 1440, follow_up: 1440, rebooking: 43200, no_show: 1440 })[kind] ?? 0,
    style: "standard", template: marketing[kind] ?? "",
  }])),
});

export function validateCommunicationSettings(input) {
  const { version, channel, start_hour, end_hour, history_days, rules } = input ?? {};
  if (!Number.isInteger(version) || version < 0 || version >= 2147483647 || !["sms", "email"].includes(channel) ||
      !Number.isInteger(start_hour) || !Number.isInteger(end_hour) || start_hour < 0 || end_hour > 24 || start_hour >= end_hour ||
      !Number.isInteger(history_days) || history_days < 7 || history_days > 90 ||
      !rules || Object.keys(rules).some((kind) => !communicationKinds.includes(kind))) return;
  const checked = {};
  for (const kind of communicationKinds) {
    const rule = rules[kind] ?? (kind === "no_show" ? defaultCommunicationSettings().rules.no_show : undefined);
    if (!rule || typeof rule.enabled !== "boolean") return;
    const delayed = ["reminder", "follow_up", "rebooking", "no_show"].includes(kind);
    const minutes = delayed ? rule.minutes : 0;
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 259200 || (kind === "reminder" && minutes === 0)) return;
    if (purposeFor(kind) === "appointment") {
      if (!["standard", "warm"].includes(rule.style)) return;
      checked[kind] = { enabled: rule.enabled, minutes, style: rule.style };
    } else {
      if (typeof rule.template !== "string" || !rule.template.trim() || rule.template.length > 600 ||
          /[\u0000-\u001f\u007f]/.test(rule.template) || (kind === "campaign" && /\{(?:service|appointment)\}/.test(rule.template)) ||
          /[{}]/.test(rule.template.replace(/\{(?:business|service|appointment)\}/g, ""))) return;
      checked[kind] = { enabled: rule.enabled, minutes, template: rule.template.trim() };
    }
  }
  return { version, channel, start_hour, end_hour, history_days, rules: checked };
}

export function communicationWindow(now, zone, first, last) {
  const local = wallTime(now, zone);
  const hour = Number(local.slice(11, 13));
  if (hour >= first && hour < last) return now;
  const date = new Date(local.slice(0, 10) + "T00:00Z");
  if (hour >= last) date.setUTCDate(date.getUTCDate() + 1);
  // Some zones skip or repeat the configured opening minute on a transition day.
  for (let day = 0; day < 3; day++, date.setUTCDate(date.getUTCDate() + 1)) {
    const clock = slotClock(date.toISOString().slice(0, 10), zone);
    for (let minute = first * 60; minute < last * 60; minute++) {
      const label = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
      const instant = clock(label);
      if (instant !== null && instant >= now) return instant;
    }
  }
  return Infinity;
}

export function renderCommunication(job, rule) {
  const template = purposeFor(job.kind) === "appointment"
    ? (rule.style === "warm" ? "Hello. " : "") + operational[job.kind] : rule.template;
  const appointment = job.booking_starts_at ? new Intl.DateTimeFormat(job.locale || "en-GB", {
    dateStyle: "full", timeStyle: "short", timeZone: job.booking_timezone || job.timezone || "UTC",
  }).format(job.booking_starts_at) + " (" + (job.booking_timezone || job.timezone || "UTC") + ")" : "";
  return template.replace(/\{(business|service|appointment)\}/g, (_, name) =>
    ({ business: job.name, service: job.service || "", appointment })[name]);
}

// No network, credentials or external side effects. An eventual provider adapter must honour the
// same idempotency key across retries, including a worker crash after provider acceptance.
export const simulatedMessagingAdapter = { async send() { return { status: "simulated" }; } };

async function latestPreference(db, job) {
  const purpose = purposeFor(job.kind);
  const { rows: [event] } = await db.query(
    `SELECT channel,purpose,decision,destination,source,evidence_reference,notice_version
     FROM customer_communication_events WHERE business_id=$1 AND client_id=$2 AND channel=$3 AND purpose=$4
     ORDER BY id DESC LIMIT 1`, [job.business_id, job.client_id, job.channel, purpose]);
  if (!preferenceAllows(event, { channel: job.channel, purpose, destination: event?.destination })) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM customer_communication_events e
     WHERE e.business_id=$1 AND e.channel=$2 AND e.purpose=$3 AND e.decision='opt_out'
       AND (e.destination=$4 OR (e.destination IS NULL AND EXISTS (
         SELECT 1 FROM customer_communication_events prev
         WHERE prev.business_id=e.business_id AND prev.client_id=e.client_id AND prev.channel=e.channel
           AND prev.purpose=e.purpose AND prev.id<e.id AND prev.destination=$4
       )))
       AND NOT EXISTS (SELECT 1 FROM customer_communication_events newer
         WHERE newer.business_id=e.business_id AND newer.client_id=e.client_id AND newer.channel=e.channel
           AND newer.purpose=e.purpose AND newer.id>e.id AND
           (newer.destination=$4 OR newer.decision='opt_out' AND newer.destination IS NULL))
     LIMIT 1`, [job.business_id, job.channel, purpose, event.destination]);
  if (!rowCount) return event;
}

async function finish(db, job, state, code, now) {
  await db.query(
    "UPDATE communication_jobs SET state=$2,result_code=$3,finished_at=$4,updated_at=$4 WHERE id=$1",
    [job.id, state, code, new Date(now)]
  );
  return state;
}

async function attemptDelivery(db, job, adapter, now) {
  const expired = +job.expires_at <= now;
  if (expired) return finish(db, job, "expired", "expired", now);
  const rule = job.rules?.[job.kind];
  if (!rule?.enabled || !job.active || job.channel !== job.enabled_channel) {
    return finish(db, job, "obsolete", "feature_disabled", now);
  }
  if (job.booking_id && (job.revision !== job.current_revision || job.client_id !== job.current_client ||
      job.business_id !== job.current_business)) return finish(db, job, "obsolete", "booking_changed", now);
  const requiredState = { reminder: "scheduled", follow_up: "completed", rebooking: "completed", no_show: "no_show" }[job.kind];
  if (requiredState && (job.attendance_state !== requiredState ||
      ["cancelled", "canceled"].includes(String(job.booking_status).trim().toLowerCase()))) {
    return finish(db, job, "obsolete", "attendance_mismatch", now);
  }
  if (["rebooking", "no_show", "campaign"].includes(job.kind) && (await db.query(
    `SELECT 1 FROM bookings WHERE business_id=$1 AND client_id=$2 AND booking_starts_at>$3
       AND lower(trim(coalesce(status::text,'booked'))) NOT IN ('cancelled','canceled') LIMIT 1`,
    [job.business_id, job.client_id, new Date(now)]
  )).rowCount) return finish(db, job, "suppressed", "already_booked", now);
  const preference = await latestPreference(db, job);
  if (!preference) return finish(db, job, "suppressed", "preference_or_suppression", now);
  if (["reminder", "follow_up", "rebooking", "no_show", "campaign"].includes(job.kind)) {
    const next = communicationWindow(now, job.timezone || "UTC", job.start_hour, job.end_hour);
    if (next >= +job.expires_at) return finish(db, job, "expired", "outside_delivery_window", now);
    if (next > now) {
      await db.query("UPDATE communication_jobs SET due_at=$2,updated_at=$3 WHERE id=$1", [job.id, new Date(next), new Date(now)]);
      return "deferred";
    }
  }

  const attempt = job.attempts + 1;
  let result;
  try {
    const sent = await adapter.send({ idempotencyKey: `zyra-simulated-${job.id}`, channel: job.channel,
      destination: preference.destination, purpose: purposeFor(job.kind), text: renderCommunication(job, rule) });
    result = sent.status === "simulated" ? "simulated" : "failed";
  } catch {
    result = attempt < 5 && now + 60000 * 2 ** (attempt - 1) < +job.expires_at ? "retry" : "failed";
  }
  await db.query("INSERT INTO communication_attempts (job_id,attempt,result,occurred_at) VALUES ($1,$2,$3,$4)",
    [job.id, attempt, result, new Date(now)]);
  await db.query("UPDATE communication_jobs SET attempts=$2 WHERE id=$1", [job.id, attempt]);
  if (result === "retry") {
    await db.query("UPDATE communication_jobs SET due_at=$2,result_code='adapter_retry',updated_at=$3 WHERE id=$1",
      [job.id, new Date(now + 60000 * 2 ** (attempt - 1)), new Date(now)]);
    return result;
  }
  return finish(db, job, result, result === "simulated" ? "simulated" : "adapter_failed", now);
}

async function processCandidate(pool, candidate, adapter, now) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Booking writes and preference updates lock the same tenant first. The simulated adapter
    // has no external side effects, so we can keep this short transaction over delivery.
    const business = await db.query("SELECT id FROM businesses WHERE id=$1 FOR UPDATE SKIP LOCKED", [candidate.business_id]);
    const { rows: [job] } = business.rowCount ? await db.query(
      `SELECT j.*, b.name,b.locale,b.timezone,coalesce((to_jsonb(b)->>'assistant_active')::boolean,true) AS active,
              s.rules,s.channel AS enabled_channel,s.start_hour,s.end_hour,
              a.service,a.booking_starts_at,a.booking_timezone,a.communication_revision AS current_revision,
              coalesce(to_jsonb(a)->>'attendance_state','scheduled') AS attendance_state, a.status AS booking_status,
              a.client_id AS current_client,a.business_id AS current_business
       FROM communication_jobs j JOIN businesses b ON b.id=j.business_id
       LEFT JOIN business_communication_settings s ON s.business_id=b.id
       LEFT JOIN bookings a ON a.id=j.booking_id
       WHERE j.id=$1 AND j.state='queued' AND j.due_at<=$2 FOR UPDATE OF j SKIP LOCKED`, [candidate.id, new Date(now)]
    ) : { rows: [] };
    const outcome = job ? await attemptDelivery(db, job, adapter, now) : null;
    await db.query("COMMIT");
    return outcome;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { db.release(); }
}

export async function runCommunicationBatch(pool, { adapter = simulatedMessagingAdapter, now = Date.now(), limit = 20 } = {}) {
  const { rows } = await pool.query(
    "SELECT id,business_id FROM communication_jobs WHERE state='queued' AND due_at <= $1 ORDER BY due_at,id LIMIT $2",
    [new Date(now), Math.max(1, Math.min(limit, 100))]
  );
  const outcomes = [];
  for (const candidate of rows) {
    const result = await processCandidate(pool, candidate, adapter, now);
    if (result) outcomes.push(result);
  }
  return outcomes;
}

export async function pruneCommunicationHistory(pool, now = Date.now()) {
  const { rowCount } = await pool.query(
    `WITH purgable AS (
       SELECT j.id FROM communication_jobs j LEFT JOIN business_communication_settings s USING (business_id)
       WHERE j.finished_at < $1::timestamptz - make_interval(days => coalesce(s.history_days,30))
       ORDER BY j.finished_at LIMIT 500 FOR UPDATE OF j SKIP LOCKED
     ) DELETE FROM communication_jobs j USING purgable p WHERE j.id=p.id`, [new Date(now)]
  );
  return rowCount;
}
