BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS booking_hours jsonb;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS booking_currency text DEFAULT 'GBP';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_duration_minutes integer;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_price_cents integer;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_price_currency text;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS zyra_reference uuid;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_starts_at timestamptz;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_ends_at timestamptz;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_timezone text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'bookings'::regclass AND conname = 'bookings_zyra_interval'
  ) THEN
    ALTER TABLE bookings ADD CONSTRAINT bookings_zyra_interval CHECK (
      (booking_starts_at IS NULL AND booking_ends_at IS NULL AND booking_timezone IS NULL)
      OR (booking_starts_at IS NOT NULL AND booking_ends_at IS NOT NULL
          AND booking_ends_at > booking_starts_at AND booking_timezone IS NOT NULL)
    );
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS bookings_zyra_reference
  ON bookings (zyra_reference) WHERE zyra_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS bookings_zyra_business_date
  ON bookings (business_id, date, provider_id);

CREATE INDEX IF NOT EXISTS bookings_zyra_instant_calendar
  ON bookings (business_id, booking_starts_at)
  WHERE booking_starts_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS zyra_chat_sessions (
  business_slug text NOT NULL,
  session_id uuid NOT NULL,
  state jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (business_slug, session_id)
);

CREATE INDEX IF NOT EXISTS zyra_chat_sessions_expiry ON zyra_chat_sessions (expires_at);

COMMIT;
