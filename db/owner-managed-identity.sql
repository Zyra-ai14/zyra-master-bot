BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE owner_identities (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES owner_accounts(id) ON DELETE CASCADE,
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 512),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  UNIQUE (issuer, subject)
);
CREATE INDEX owner_identities_account ON owner_identities (account_id);

ALTER TABLE owner_sessions ADD COLUMN owner_identity_id bigint REFERENCES owner_identities(id) ON DELETE CASCADE;
CREATE INDEX owner_sessions_managed_identity ON owner_sessions (owner_identity_id) WHERE owner_identity_id IS NOT NULL;

CREATE TABLE owner_oidc_attempts (
  state_digest text PRIMARY KEY,
  verifier text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX owner_oidc_attempts_expiry ON owner_oidc_attempts (expires_at);

COMMIT;
