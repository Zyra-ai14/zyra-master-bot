BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE owner_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  label text NOT NULL
);

CREATE TABLE owner_memberships (
  account_id bigint NOT NULL REFERENCES owner_accounts ON DELETE CASCADE,
  business_id integer NOT NULL REFERENCES businesses ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'staff')),
  PRIMARY KEY (account_id, business_id)
);

CREATE TABLE owner_login_codes (
  token_digest text PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES owner_accounts ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE owner_sessions (
  token_digest text PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES owner_accounts ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE INDEX owner_login_codes_expiry ON owner_login_codes (expires_at);
CREATE INDEX owner_sessions_expiry ON owner_sessions (expires_at);

COMMIT;
