export class ChatQuotaExceeded extends Error {}

export function chatAdmissionLimits(env) {
  const values = [env.CHAT_REQUESTS_PER_MINUTE, env.CHAT_MODEL_CALLS_PER_UTC_DAY];
  const tenant = env.CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY;
  if (tenant === undefined && values.every((value) => value === undefined)) return;
  if (values.some((value) => !/^[1-9][0-9]{0,8}$/.test(value ?? ""))) {
    throw new Error("Configure both chat limits as positive integers");
  }
  const [requests, model] = values.map(Number);
  if (tenant === undefined) return { requests, model };
  if (!/^[1-9][0-9]{0,8}$/.test(tenant) || Number(tenant) > model) {
    throw new Error("Tenant model call limit must be positive and no greater than the shared model limit");
  }
  return { requests, model, tenantModel: Number(tenant) };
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

export async function takeModelAdmission(pool, limits, businessId) {
  if (limits.tenantModel === undefined) return takeChatAdmission(pool, "model", limits.model);

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Reserve the common row first on every replica. Both counters use the same UTC window.
    const shared = await db.query(
      `INSERT INTO public.zyra_chat_admission (bucket, starts_at, used)
       VALUES ('model', date_trunc('day', transaction_timestamp(), 'UTC'), 1)
       ON CONFLICT (bucket, starts_at) DO UPDATE SET used = zyra_chat_admission.used + 1
       WHERE zyra_chat_admission.used < $1`, [limits.model]
    );
    const tenant = shared.rowCount === 1 && await db.query(
      `INSERT INTO public.zyra_chat_tenant_model_admission (starts_at, business_id, used)
       VALUES (date_trunc('day', transaction_timestamp(), 'UTC'), $1, 1)
       ON CONFLICT (starts_at, business_id) DO UPDATE SET used = zyra_chat_tenant_model_admission.used + 1
       WHERE zyra_chat_tenant_model_admission.used < $2`, [businessId, limits.tenantModel]
    );
    const admitted = tenant?.rowCount === 1;
    await db.query(admitted ? "COMMIT" : "ROLLBACK");
    return admitted;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}
