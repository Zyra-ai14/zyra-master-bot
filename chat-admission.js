export class ChatQuotaExceeded extends Error {}

export function chatAdmissionLimits(env) {
  const values = [env.CHAT_REQUESTS_PER_MINUTE, env.CHAT_MODEL_CALLS_PER_UTC_DAY];
  if (values.every((value) => value === undefined)) return;
  if (values.some((value) => !/^[1-9][0-9]{0,8}$/.test(value ?? ""))) {
    throw new Error("Configure both chat limits as positive integers");
  }
  const [requests, model] = values.map(Number);
  return { requests, model };
}

export async function takeChatAdmission(pool, bucket, maximum) {
  const unit = bucket === "model" ? "day" : "minute";
  const result = await pool.query(
    `INSERT INTO public.zyra_chat_admission (bucket, starts_at, used)
     VALUES ($1, date_trunc($2, statement_timestamp(), 'UTC'), 1)
     ON CONFLICT (bucket, starts_at) DO UPDATE SET used = zyra_chat_admission.used + 1
     WHERE zyra_chat_admission.used < $3`,
    [bucket, unit, maximum]
  );
  return result.rowCount === 1;
}
