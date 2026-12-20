BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE business_front_desk ADD COLUMN accept_follow_up boolean NOT NULL DEFAULT false;

CREATE TABLE human_follow_up_requests (
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  session_digest text NOT NULL,
  email text CHECK (length(email) <= 254),
  summary text CHECK (length(summary) <= 400),
  consent_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 days',
  resolved_at timestamptz,
  resolved_by bigint,
  PRIMARY KEY (business_id, request_id)
);
CREATE INDEX human_follow_up_expiry ON human_follow_up_requests(expires_at);
CREATE INDEX human_follow_up_inbox ON human_follow_up_requests(business_id, created_at DESC);
CREATE INDEX human_follow_up_session ON human_follow_up_requests(business_id, session_digest);

COMMIT;
