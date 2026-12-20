BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE businesses
  ADD COLUMN assistant_active boolean NOT NULL DEFAULT true,
  ADD COLUMN setup_version integer NOT NULL DEFAULT 0 CHECK (setup_version >= 0),
  ADD COLUMN setup_activated_at timestamptz,
  ADD COLUMN brand_accent text CHECK (brand_accent ~ '^#[0-9A-Fa-f]{6}$'),
  ADD COLUMN closure_dates jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(closure_dates) = 'array' AND jsonb_array_length(closure_dates) <= 366);
ALTER TABLE services ADD COLUMN aliases jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(aliases) = 'array' AND jsonb_array_length(aliases) <= 8);
ALTER TABLE owner_accounts ADD COLUMN business_setup_slots integer NOT NULL DEFAULT 0
  CHECK (business_setup_slots BETWEEN 0 AND 100);

COMMIT;
