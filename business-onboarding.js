import { openingPeriods, validDate } from "./booking-calendar.js";
import { validScheduleHours } from "./provider-schedule-rules.js";

const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
const positiveId = (value) => Number.isInteger(value) && value > 0 && value <= 2147483647;
// The existing booking schema stores hundredths. Only offer currencies with that convention for new setup.
const currencies = new Set(Intl.supportedValuesOf("currency").filter((currency) =>
  new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits === 2));
const zones = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);

function locale(value) {
  if (!text(value, 35)) return;
  try { return Intl.DateTimeFormat.supportedLocalesOf([value])[0]; } catch { return undefined; }
}

async function setupSnapshot(db, business) {
  const { rows: services } = await db.query(
    "SELECT id, name, description, price_cents, duration_minutes, aliases, is_active FROM services WHERE business_id = $1 ORDER BY id",
    [business.id]
  );
  const { rows: providers } = await db.query(
    `SELECT p.id, p.name, p.is_active, to_jsonb(p)->'availability'->'hours' AS individual_hours, ARRAY(SELECT s.id FROM provider_services ps
       JOIN services s ON s.id = ps.service_id AND s.business_id = p.business_id
       WHERE ps.provider_id = p.id ORDER BY s.id) AS service_ids
     FROM providers p WHERE p.business_id = $1 ORDER BY p.id`, [business.id]
  );
  const { rows: [desk] } = await db.query(
    "SELECT enabled, public_email, public_phone, faqs FROM business_front_desk WHERE business_id = $1", [business.id]
  );
  const activeServices = services.filter((item) => item.is_active);
  const weekdays = Array.from({ length: 7 }, (_, index) => "2027-01-0" + (index + 3));
  const canFit = (provider, duration) => weekdays.some((date) => {
    const openings = openingPeriods(business.booking_hours, date);
    const hours = provider.individual_hours == null ? openings : openingPeriods(provider.individual_hours, date);
    return openings.some(([opens, closes]) => hours.some(([starts, ends]) =>
      Math.min(closes, ends) - Math.max(opens, starts) >= duration));
  });
  const checks = {
    identity: text(business.name, 100) && Boolean(business.brand_accent),
    regional: zones.has(business.timezone) && currencies.has(business.booking_currency) && Boolean(locale(business.locale)),
    hours: validScheduleHours(business.booking_hours) &&
      Object.values(business.booking_hours ?? {}).some((windows) => windows.length),
    catalogue: activeServices.length > 0 && activeServices.every((item) => providers.some(
      (provider) => provider.is_active && provider.service_ids.includes(item.id) && canFit(provider, item.duration_minutes)
    )),
    knowledge: Boolean(desk?.enabled && (desk.public_email || desk.public_phone) && desk.faqs.length),
  };
  const preview = {
    name: business.name, accent: business.brand_accent, timezone: business.timezone, currency: business.booking_currency,
    services: activeServices, phone: desk?.enabled ? desk.public_phone : null,
    email: desk?.enabled ? desk.public_email : null, faqs: desk?.enabled ? desk.faqs : [],
  };
  return { business, services, providers, checks, preview };
}

async function transact(pool, run) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await run(db);
    await db.query(result[0] < 400 ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { db.release(); }
}

async function ownerTenant(db, slug, token, write) {
  if (write) {
    const locked = await db.query("SELECT id FROM businesses WHERE slug = $1 FOR UPDATE", [slug]);
    if (!locked.rowCount) return;
  }
  const { rows: [business] } = await db.query(
    `SELECT b.id,b.slug,b.name,b.timezone,b.locale,b.booking_currency,b.booking_hours,
            b.brand_accent,b.closure_dates,b.assistant_active,b.setup_version,b.setup_activated_at
     FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id AND m.role = 'owner'
     JOIN businesses b ON b.id = m.business_id WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp()
       AND b.slug = $2 FOR SHARE OF s,m`,
    [token, slug]
  );
  return business;
}

function settings(input) {
  const { name, accent, timezone, currency, language, hours, closures } = input;
  if (!text(name, 100) || typeof accent !== "string" || !/^#[0-9a-f]{6}$/i.test(accent) || !zones.has(timezone) || !currencies.has(currency) ||
      !locale(language) || !validScheduleHours(hours) || hours === null || !Array.isArray(closures) ||
      closures.length > 366 || closures.some((day) => !validDate(day) || day.startsWith("0000"))) return;
  return [name.trim(), accent, timezone, currency, locale(language), JSON.stringify(hours), JSON.stringify([...new Set(closures)].sort())];
}

function preservesExistingHours(previous, proposed) {
  const days = Array.from({ length: 7 }, (_, index) => "2027-01-0" + (index + 3));
  return days.every((day) => openingPeriods(previous, day).every(([start, end]) =>
    openingPeriods(proposed, day).some(([opens, closes]) => opens <= start && closes >= end)));
}

async function serviceChange(db, business, input, live) {
  const { id, name, description, price, duration, aliases, active } = input;
  if ((id !== undefined && !positiveId(id)) || !text(name, 100) || typeof description !== "string" || description.length > 500 ||
      !Number.isInteger(price) || price < 0 || price > 100000000 || !Number.isInteger(duration) || duration < 5 ||
      duration > 1440 || !Array.isArray(aliases) || aliases.length > 8 || aliases.some((item) => !text(item, 100)) ||
      typeof active !== "boolean") return 400;
  if (live && active) {
    const { rows: [saved] } = await db.query(
      `SELECT s.*, EXISTS (SELECT 1 FROM provider_services x JOIN providers p ON p.id=x.provider_id
         WHERE x.service_id=s.id AND p.business_id=s.business_id AND p.is_active) AS eligible
       FROM services s WHERE s.business_id=$1 AND s.id=$2`, [business.id,id ?? null]);
    if (!saved || saved.is_active || !saved.eligible || saved.name !== name.trim() ||
        (saved.description ?? "") !== description.trim() || saved.price_cents !== price ||
        saved.duration_minutes !== duration || JSON.stringify(saved.aliases) !== JSON.stringify(aliases.map((item) => item.trim()))) return 409;
  } else if (live && id !== undefined) return 409;
  const labels = [name, ...aliases].map((value) => value.trim().toLowerCase());
  if (new Set(labels).size !== labels.length) return 400;
  const { rows } = await db.query("SELECT id, name, aliases FROM services WHERE business_id = $1 AND is_active", [business.id]);
  if (active && rows.some((item) => item.id !== id && [item.name, ...item.aliases].some((label) => labels.includes(label.trim().toLowerCase())))) return 409;
  const values = [business.id, name.trim(), description.trim(), price, duration, JSON.stringify(aliases.map((item) => item.trim())), active];
  if (id === undefined) {
    await db.query(`INSERT INTO services (business_id,name,description,price_cents,duration_minutes,aliases,is_active)
                   VALUES ($1,$2,$3,$4,$5,$6,$7)`, values);
  } else {
    const result = await db.query(`UPDATE services SET name=$2,description=$3,price_cents=$4,duration_minutes=$5,aliases=$6,is_active=$7
                      WHERE business_id=$1 AND id=$8`, [...values, id]);
    if (!result.rowCount) return 404;
  }
  return 204;
}

async function providerChange(db, business, input, live) {
  const { id, name, services, active } = input;
  if ((id !== undefined && !positiveId(id)) || !text(name, 100) || typeof active !== "boolean" ||
      !Array.isArray(services) || services.length > 100 || services.some((item) => !positiveId(item)) ||
      new Set(services).size !== services.length) return 400;
  if (live && id !== undefined) {
    const { rows: [current] } = await db.query(
      `SELECT p.name,p.is_active,ARRAY(SELECT s.service_id FROM provider_services s WHERE s.provider_id=p.id) AS assigned
       FROM providers p WHERE p.business_id=$1 AND p.id=$2`, [business.id,id]);
    if (!current) return 404;
    if (current.name !== name.trim() || current.is_active !== active ||
        current.assigned.some((key) => !services.includes(key))) return 409;
  }
  if (services.length && (await db.query("SELECT id FROM services WHERE business_id=$1 AND id=ANY($2::int[])",
    [business.id, services])).rowCount !== services.length) return 404;
  const existingName = await db.query("SELECT id FROM providers WHERE business_id=$1 AND is_active AND lower(name)=lower($2) AND id IS DISTINCT FROM $3",
    [business.id, name.trim(), id ?? null]);
  if (active && existingName.rowCount) return 409;
  const values = [business.id, name.trim(), active];
  const { rows: [provider] } = id === undefined ? await db.query(
    "INSERT INTO providers (business_id,name,is_active) VALUES ($1,$2,$3) RETURNING id", values
  ) : await db.query("UPDATE providers SET name=$2,is_active=$3 WHERE business_id=$1 AND id=$4 RETURNING id", [...values, id]);
  if (!provider) return 404;
  await db.query("DELETE FROM provider_services WHERE provider_id=$1", [provider.id]);
  await db.query("INSERT INTO provider_services (provider_id,service_id) SELECT $1, unnest($2::int[])", [provider.id, services]);
  return 204;
}

export function registerBusinessOnboarding(api, { pool, sessionDigest }) {
  api.get("/setup", async (req, res, next) => {
    try {
      const { rows: [account] } = await pool.query(
        `SELECT a.business_setup_slots FROM owner_sessions s JOIN owner_accounts a ON a.id = s.account_id
         WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp()`, [sessionDigest(req)]
      );
      if (!account) return res.sendStatus(401);
      res.json({ remaining: account.business_setup_slots });
    } catch (error) { next(error); }
  });
  api.post("/setup/businesses", async (req, res, next) => {
    try {
      const { slug, name } = req.body ?? {};
      if (typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 3 || slug.length > 63 || !text(name, 100)) {
        return res.status(400).json({ error: "Enter a business name and a URL name using lowercase letters, digits or hyphens." });
      }
      const [status, body] = await transact(pool, async (db) => {
        const { rows: [account] } = await db.query(
          `SELECT a.id FROM owner_accounts a JOIN owner_sessions s ON s.account_id=a.id
           WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp() AND a.business_setup_slots > 0
           FOR UPDATE OF a FOR SHARE OF s`, [sessionDigest(req)]
        );
        if (!account) return [403, { error: "No business setup entitlement is available." }];
        const { rows: [business] } = await db.query(
          `INSERT INTO businesses (slug,name,timezone,locale,booking_currency,booking_hours,assistant_active,setup_version)
           VALUES ($1,$2,'Europe/London','en-GB','GBP','{}',false,1) ON CONFLICT (slug) DO NOTHING RETURNING id`,
          [slug, name.trim()]
        );
        if (!business) return [409, { error: "That URL name is unavailable." }];
        await db.query("INSERT INTO owner_memberships (account_id,business_id,role) VALUES ($1,$2,'owner')", [account.id, business.id]);
        await db.query("UPDATE owner_accounts SET business_setup_slots=business_setup_slots-1 WHERE id=$1", [account.id]);
        return [201, { slug }];
      });
      res.status(status).json(body);
    } catch (error) { next(error); }
  });
  const route = "/businesses/:slug/setup";
  api.get(route, async (req, res, next) => {
    try {
      const [status, body] = await transact(pool, async (db) => {
        const business = await ownerTenant(db, req.params.slug, sessionDigest(req), false);
        return business ? [200, await setupSnapshot(db, business)] : [404];
      });
      if (!body) return res.sendStatus(status);
      res.json(body);
    } catch (error) { next(error); }
  });
  api.put(route, async (req, res, next) => {
    try {
      const input = req.body ?? {};
      const [status, body] = await transact(pool, async (db) => {
        const business = await ownerTenant(db, req.params.slug, sessionDigest(req), true);
        if (!business) return [404];
        if (input.version !== business.setup_version) return [409, { error: "Setup changed. Reload and try again." }];
        const live = business.assistant_active || Boolean(business.setup_activated_at);
        if (live && input.action === "activate") return [409, { error: "This assistant is already active." }];
        if (input.action === "settings") {
          const values = settings(input);
          if (!values) return [400, { error: "Check the business details, regional settings and opening hours." }];
          if (live && (input.timezone !== business.timezone || input.currency !== business.booking_currency ||
              !preservesExistingHours(business.booking_hours, input.hours) ||
              input.closures.some((date) => !business.closure_dates.includes(date)))) {
            return [409, { error: "Live changes cannot restrict hours, add closures or change the time zone or currency. Ask your operator to review existing bookings." }];
          }
          await db.query(`UPDATE businesses SET name=$2,brand_accent=$3,timezone=$4,booking_currency=$5,
                          locale=$6,booking_hours=$7,closure_dates=$8 WHERE id=$1`, [business.id, ...values]);
        } else if (input.action === "service" || input.action === "provider") {
          const result = await (input.action === "service" ? serviceChange : providerChange)(db, business, input, live);
          if (result !== 204) return [result, { error: "Check catalogue details and service eligibility. Live services must be prepared inactive, assigned to an active provider, then activated without changing their saved details." }];
        } else if (input.action === "activate") {
          if (input.confirm !== true) return [400, { error: "Confirm activation before publishing the assistant." }];
          const snapshot = await setupSnapshot(db, business);
          if (!Object.values(snapshot.checks).every(Boolean)) return [409, { error: "Complete all readiness checks before activation.", checks: snapshot.checks }];
          await db.query("UPDATE businesses SET assistant_active=true, setup_activated_at=clock_timestamp() WHERE id=$1", [business.id]);
        } else return [400];
        await db.query("UPDATE businesses SET setup_version=setup_version+1 WHERE id=$1", [business.id]);
        return [200, { version: business.setup_version + 1 }];
      });
      if (!body) return res.sendStatus(status);
      res.status(status).json(body);
    } catch (error) { next(error); }
  });
}
