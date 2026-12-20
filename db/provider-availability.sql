BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE providers ADD COLUMN availability jsonb NOT NULL DEFAULT '{"hours":null,"blocks":[],"version":0}'
  CHECK (jsonb_typeof(availability) = 'object'),
  ADD CONSTRAINT providers_business_provider_key UNIQUE (business_id, id);
ALTER TABLE owner_memberships
  ADD COLUMN can_search_customers boolean NOT NULL DEFAULT false,
  ADD COLUMN can_view_customer_contact boolean NOT NULL DEFAULT false;

CREATE TABLE provider_schedule_grants (
  business_id integer NOT NULL,
  account_id bigint NOT NULL,
  provider_id integer NOT NULL,
  edit_hours boolean NOT NULL DEFAULT false,
  manage_blocks boolean NOT NULL DEFAULT false,
  manage_leave boolean NOT NULL DEFAULT false,
  approve_own_leave boolean NOT NULL DEFAULT false,
  PRIMARY KEY (business_id, account_id, provider_id),
  FOREIGN KEY (business_id, provider_id) REFERENCES providers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, business_id) REFERENCES owner_memberships(account_id, business_id) ON DELETE CASCADE,
  CHECK (NOT approve_own_leave OR manage_leave)
);

COMMIT;
