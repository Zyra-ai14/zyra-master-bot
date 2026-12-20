BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE business_communication_settings (
  business_id int PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  start_hour int NOT NULL CHECK (start_hour BETWEEN 0 AND 23),
  end_hour int NOT NULL CHECK (end_hour BETWEEN 1 AND 24 AND end_hour > start_hour),
  history_days int NOT NULL CHECK (history_days BETWEEN 7 AND 90),
  version int NOT NULL CHECK (version > 0)
);
CREATE TABLE communication_campaign_requests (
  business_id int NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  queued_count int NOT NULL CHECK (queued_count BETWEEN 0 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (business_id, request_id)
);
ALTER TABLE bookings ADD COLUMN communication_revision bigint NOT NULL DEFAULT 0;

CREATE TABLE communication_jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id int NOT NULL,
  client_id int NOT NULL,
  booking_id int REFERENCES bookings(id) ON DELETE CASCADE,
  revision bigint,
  campaign_id uuid,
  kind text NOT NULL CONSTRAINT communication_jobs_kind_check CHECK (kind IN ('confirmation','reminder','cancellation','reschedule','follow_up','rebooking','no_show','campaign')),
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  due_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > due_at),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','simulated','suppressed','obsolete','failed','expired')),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  result_code text CHECK (length(result_code) <= 64),
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (business_id, client_id) REFERENCES clients(business_id, id) ON DELETE CASCADE,
  CHECK ((booking_id IS NOT NULL AND revision IS NOT NULL AND campaign_id IS NULL AND kind <> 'campaign') OR
    (booking_id IS NULL AND revision IS NULL AND campaign_id IS NOT NULL AND kind = 'campaign')),
  UNIQUE (booking_id, revision, kind, channel),
  UNIQUE (business_id, campaign_id, client_id, channel)
);
CREATE TABLE communication_attempts (
  job_id bigint NOT NULL REFERENCES communication_jobs(id) ON DELETE CASCADE,
  attempt int NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  result text NOT NULL CHECK (result IN ('simulated','retry','failed')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id, attempt)
);

CREATE INDEX communication_jobs_due ON communication_jobs (due_at,id) WHERE state = 'queued';
CREATE INDEX communication_jobs_business_history ON communication_jobs (business_id,id DESC);
CREATE INDEX communication_events_address ON customer_communication_events (business_id,channel,purpose,destination,client_id,id DESC);

CREATE FUNCTION zyra_booking_communication_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.business_id, NEW.client_id, NEW.status, NEW.booking_starts_at, NEW.booking_ends_at,
      NEW.booking_timezone, NEW.date, NEW.time, NEW.service, NEW.provider_id)
     IS DISTINCT FROM
     (OLD.business_id, OLD.client_id, OLD.status, OLD.booking_starts_at, OLD.booking_ends_at,
      OLD.booking_timezone, OLD.date, OLD.time, OLD.service, OLD.provider_id) THEN
    NEW.communication_revision := OLD.communication_revision + 1;
  ELSE
    NEW.communication_revision := OLD.communication_revision;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER zyra_booking_communication_revision BEFORE UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION zyra_booking_communication_revision();

CREATE FUNCTION zyra_enqueue_booking_communications() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_at timestamptz := clock_timestamp();
  event_kind text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.communication_revision = OLD.communication_revision THEN RETURN NEW; END IF;
    UPDATE communication_jobs SET state='obsolete', result_code='booking_changed', finished_at=changed_at, updated_at=changed_at
    WHERE booking_id=NEW.id AND state='queued';
  END IF;
  IF NEW.client_id IS NULL OR NEW.booking_starts_at IS NULL OR NEW.booking_ends_at IS NULL OR NEW.booking_ends_at <= changed_at OR NOT EXISTS
    (SELECT 1 FROM clients c WHERE c.id=NEW.client_id AND c.business_id=NEW.business_id) THEN RETURN NEW; END IF;

  IF lower(trim(coalesce(NEW.status::text,'booked'))) IN ('cancelled','canceled') THEN
    IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
    IF lower(trim(coalesce(OLD.status::text,'booked'))) IN ('cancelled','canceled') THEN RETURN NEW; END IF;
    event_kind := 'cancellation';
  ELSIF TG_OP = 'INSERT' THEN
    event_kind := 'confirmation';
  ELSE
    event_kind := 'reschedule';
  END IF;

  INSERT INTO communication_jobs (business_id,client_id,booking_id,revision,kind,channel,due_at,expires_at)
  SELECT NEW.business_id, NEW.client_id, NEW.id, NEW.communication_revision, plan.kind, settings.channel, plan.due, plan.expires
  FROM business_communication_settings settings
  CROSS JOIN LATERAL (VALUES
    (event_kind, changed_at, changed_at + interval '1 day'),
    ('reminder', greatest(changed_at, NEW.booking_starts_at - make_interval(mins => (settings.rules->'reminder'->>'minutes')::int)), NEW.booking_starts_at)
  ) AS plan(kind,due,expires)
  WHERE settings.business_id = NEW.business_id AND (settings.rules->plan.kind->>'enabled')::boolean IS TRUE
    AND plan.due >= changed_at AND plan.due < plan.expires
    AND (event_kind <> 'cancellation' OR plan.kind = event_kind)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER zyra_enqueue_booking_communications AFTER INSERT OR UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION zyra_enqueue_booking_communications();

COMMIT;
