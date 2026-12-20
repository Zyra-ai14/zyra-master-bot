const normalizeQuestion = (value) => value.normalize("NFKC").toLocaleLowerCase("und")
  .replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();

const boundedText = (value, min, max) => typeof value === "string" && value.trim().length >= min &&
  value.trim().length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

export function validateFrontDesk(input) {
  const { enabled, faqs, public_email: email, public_phone: phone, version } = input ?? {};
  if (typeof enabled !== "boolean" || !Number.isInteger(version) || version < 0 || version >= 2147483647 ||
      !Array.isArray(faqs) || faqs.length > 30 || typeof email !== "string" || typeof phone !== "string") return;
  if (email && (!boundedText(email, 1, 254) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email.trim()))) return;
  if (phone && (!boundedText(phone, 1, 24) || !/^\+?\d[\d ()-]*\d$/.test(phone.trim()) ||
      !/^\+?\d{7,15}$/.test(phone.trim().replace(/[ ()-]/g, "")))) return;

  const seen = new Set();
  const entries = [];
  for (const item of faqs) {
    if (!item || !boundedText(item.question, 2, 150) || !boundedText(item.answer, 1, 600) ||
        !Array.isArray(item.aliases) || item.aliases.length > 5 ||
        item.aliases.some((alias) => !boundedText(alias, 2, 150))) return;
    for (const phrase of [item.question, ...item.aliases]) {
      const key = normalizeQuestion(phrase);
      if (key.length < 2 || seen.has(key)) return;
      seen.add(key);
    }
    entries.push({ question: item.question.trim(), answer: item.answer.trim(), aliases: item.aliases.map((alias) => alias.trim()) });
  }
  if (Buffer.byteLength(JSON.stringify(entries)) > 12500) return;
  return { enabled, faqs: entries, public_email: email.trim(), public_phone: phone.trim(), version };
}

export async function readPublicFrontDesk(db, businessId) {
  const { rows: [desk] } = await db.query(
    "SELECT faqs, public_email, public_phone FROM business_front_desk WHERE business_id = $1 AND enabled",
    [businessId]
  );
  return desk;
}

const handover = /\b(?:speak|talk|connect)\s+(?:me\s+)?(?:to|with)\s+(?:a |an |the )?(?:human|person|someone|staff|team|manager|receptionist)\b|^(?:human|human help|contact|contact details|contact the team)$/i;
const generalQuestion = /^(?:what|where|when|why|who|how|do you|are you|is there|can i|could you|please tell me)\b|\?\s*$/i;

const equivalentTerms = { park: "parking", parked: "parking", cars: "car", accessible: "accessibility",
  wheelchair: "accessibility", wheelchairs: "accessibility", pay: "payment", payments: "payment",
  located: "location", address: "location", directions: "location", contact: "contacting" };
const fillerWords = new Set("a an the am are is there here my i me do does can could would please you your have has of for to where what how find any".split(" "));
function questionTerms(text) {
  const terms = text.split(" ").filter((term) => !fillerWords.has(term)).map((term) => equivalentTerms[term] || term);
  return [...new Set(terms)].sort();
}

function matchPublishedQuestion(faqs, normalized, allowSimilar) {
  const exact = faqs.find(({ question, aliases }) =>
    [question, ...aliases].some((phrase) => normalizeQuestion(phrase) === normalized));
  if (exact || !allowSimilar) return exact;
  const input = questionTerms(normalized);
  if (input.length < 2) return;
  const matches = faqs.filter(({ question, aliases }) => [question, ...aliases].some((phrase) => {
    const candidate = questionTerms(normalizeQuestion(phrase));
    return input.length === candidate.length && input.every((term, index) => term === candidate[index]);
  }));
  return matches.length === 1 ? matches[0] : undefined;
}

export function frontDeskAnswer(desk, message, { bookingIntent, bookingReference, catalogInquiry }) {
  const bookingCommand = /^(?:please\s+)?(?:book|rebook|cancel|reschedule|rearrange|move|change my (?:booking|appointment))\b/i;
  if (!desk || bookingReference || bookingCommand.test(message)) return;
  const key = normalizeQuestion(message);
  const entry = matchPublishedQuestion(desk.faqs, key, !bookingIntent && !catalogInquiry);
  const publicContact = [desk.public_phone, desk.public_email].filter(Boolean).join(" or ");
  if (handover.test(key)) return publicContact ?
    `You can reach the business directly at ${publicContact}.` :
    "The business hasn’t listed a direct contact here. Please check its website for contact options.";
  if (entry) return entry.answer;
  if (!bookingIntent && !catalogInquiry && generalQuestion.test(message)) return publicContact ?
    `I don’t have a published answer for that. You can check with the business at ${publicContact}.` :
    "I don’t have a published answer for that. Please check the business website for more information.";
}

export function registerFrontDesk(api, { pool, sessionDigest }) {
  api.get("/businesses/:slug/front-desk", async (req, res, next) => {
    try {
      const { rows: [desk] } = await pool.query(
        `SELECT coalesce(d.enabled, false) AS enabled, coalesce(d.faqs, '[]'::jsonb) AS faqs,
                coalesce(d.public_email, '') AS public_email, coalesce(d.public_phone, '') AS public_phone,
                coalesce(d.version, 0) AS version
         FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id AND m.role = 'owner'
         JOIN businesses b ON b.id = m.business_id LEFT JOIN business_front_desk d ON d.business_id = b.id
         WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND b.slug = $2`,
        [sessionDigest(req), req.params.slug]
      );
      if (!desk) return res.sendStatus(404);
      res.json(desk);
    } catch (error) { next(error); }
  });

  api.put("/businesses/:slug/front-desk", async (req, res, next) => {
    try {
      const desk = validateFrontDesk(req.body);
      if (!desk) return res.status(400).json({ error: "Check the contact details and use unique FAQ questions and alternate phrasings." });
      const { rows: [result] } = await pool.query(
        `WITH owner_access AS MATERIALIZED (
           SELECT m.business_id FROM owner_sessions s JOIN owner_memberships m ON m.account_id = s.account_id AND m.role = 'owner'
           JOIN businesses b ON b.id = m.business_id
           WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp() AND b.slug = $2
           FOR SHARE OF s, m
         ), updated AS (
           UPDATE business_front_desk d
           SET enabled = $3, faqs = $4, public_email = $5, public_phone = $6, version = version + 1
           FROM owner_access a WHERE d.business_id = a.business_id AND d.version = $7 AND $7 > 0
           RETURNING d.version
         ), created AS (
           INSERT INTO business_front_desk (business_id, enabled, faqs, public_email, public_phone, version)
           SELECT business_id, $3, $4, $5, $6, 1 FROM owner_access WHERE $7 = 0
           ON CONFLICT (business_id) DO NOTHING RETURNING version
         )
         SELECT EXISTS (SELECT 1 FROM owner_access) AS allowed,
           coalesce((SELECT version FROM updated), (SELECT version FROM created)) AS version`,
        [sessionDigest(req), req.params.slug, desk.enabled, JSON.stringify(desk.faqs), desk.public_email || null,
          desk.public_phone || null, desk.version]
      );
      if (!result.allowed) return res.sendStatus(404);
      if (!result.version) return res.status(409).json({ error: "The front desk changed. Reload before saving." });
      res.json({ version: result.version });
    } catch (error) { next(error); }
  });
}
