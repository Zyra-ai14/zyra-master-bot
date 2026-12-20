BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.zyra_chat_admission (
  bucket text NOT NULL CHECK (bucket IN ('requests', 'model')),
  starts_at timestamptz NOT NULL,
  used integer NOT NULL CHECK (used > 0),
  PRIMARY KEY (bucket, starts_at)
);

COMMIT;
