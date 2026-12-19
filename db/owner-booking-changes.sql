BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE owner_booking_intents (
  token_digest text PRIMARY KEY,
  session_digest text NOT NULL REFERENCES owner_sessions(token_digest) ON DELETE CASCADE,
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  booking_id integer NOT NULL,
  details jsonb NOT NULL,
  reason text NOT NULL CHECK (reason IN ('customer_request', 'provider_unavailable', 'schedule_correction', 'other')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX owner_booking_intents_expiry ON owner_booking_intents (expires_at);
CREATE INDEX owner_booking_intents_session ON owner_booking_intents (session_digest);

CREATE TABLE owner_booking_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id integer NOT NULL,
  booking_id integer NOT NULL,
  actor_account_id bigint NOT NULL,
  action text NOT NULL CHECK (action IN ('reschedule', 'cancel')),
  reason text NOT NULL CHECK (reason IN ('customer_request', 'provider_unavailable', 'schedule_correction', 'other')),
  before_state jsonb NOT NULL,
  after_state jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX owner_booking_audit_business_booking ON owner_booking_audit (business_id, booking_id, id);

COMMIT;
