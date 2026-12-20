BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE clients ADD CONSTRAINT clients_business_client_key UNIQUE (business_id, id);

CREATE TABLE customer_communication_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  client_id integer NOT NULL,
  actor_account_id bigint NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  purpose text NOT NULL CHECK (purpose IN ('appointment', 'marketing')),
  decision text NOT NULL CHECK (decision IN ('allow','opt_out')),
  destination text CHECK (length(destination) <= 254),
  source text NOT NULL CHECK (source IN ('customer_account','customer_written','customer_service')),
  evidence_reference text CHECK (length(evidence_reference) <= 80),
  notice_version text CHECK (length(notice_version) <= 40),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (business_id, client_id) REFERENCES clients(business_id, id) ON DELETE CASCADE,
  CHECK (decision = 'opt_out' OR destination IS NOT NULL),
  CHECK (purpose <> 'marketing' OR decision = 'opt_out' OR
    (source IN ('customer_account','customer_written') AND evidence_reference IS NOT NULL AND notice_version IS NOT NULL))
);
CREATE INDEX customer_communication_latest ON customer_communication_events (business_id, client_id, channel, purpose, id DESC);

COMMIT;
