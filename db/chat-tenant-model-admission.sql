BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Short-lived counters use the internal business ID already resolved by booking chat.
CREATE TABLE public.zyra_chat_tenant_model_admission (
  starts_at timestamptz NOT NULL,
  business_id integer NOT NULL CHECK (business_id > 0),
  used integer NOT NULL CHECK (used > 0),
  PRIMARY KEY (starts_at, business_id)
);

COMMIT;
