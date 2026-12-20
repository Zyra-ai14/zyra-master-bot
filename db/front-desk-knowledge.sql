BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE business_front_desk (
  business_id integer PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  faqs jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(faqs) = 'array' AND jsonb_array_length(faqs) <= 30),
  public_email text CHECK (length(public_email) <= 254),
  public_phone text CHECK (length(public_phone) <= 24),
  version integer NOT NULL CHECK (version > 0)
);

COMMIT;
