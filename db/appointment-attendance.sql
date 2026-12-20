BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE bookings
  ADD COLUMN attendance_state text NOT NULL DEFAULT 'scheduled'
    CHECK (attendance_state IN ('scheduled','arrived','in_progress','completed','no_show')),
  ADD COLUMN attendance_version integer NOT NULL DEFAULT 0 CHECK (attendance_version >= 0),
  ADD COLUMN attendance_changed_at timestamptz,
  ADD CONSTRAINT cancelled_booking_has_no_attendance CHECK (
    attendance_state = 'scheduled' OR lower(trim(coalesce(status::text,'booked'))) NOT IN ('cancelled','canceled')
  );
ALTER TABLE provider_schedule_grants ADD COLUMN manage_attendance boolean NOT NULL DEFAULT false;

CREATE TABLE appointment_attendance_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  booking_id integer NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  actor_account_id bigint NOT NULL,
  from_state text NOT NULL CHECK (from_state IN ('scheduled','arrived','in_progress')),
  to_state text NOT NULL CHECK (to_state IN ('arrived','in_progress','completed','no_show')),
  occurred_at timestamptz NOT NULL
);
CREATE INDEX appointment_attendance_history ON appointment_attendance_audit (business_id, booking_id, id DESC);

ALTER TABLE communication_jobs DROP CONSTRAINT communication_jobs_kind_check,
  ADD CONSTRAINT communication_jobs_kind_check
    CHECK (kind IN ('confirmation','reminder','cancellation','reschedule','follow_up','rebooking','no_show','campaign'));

-- Older simulation versions could schedule post-service work without attendance evidence.
UPDATE communication_jobs SET state='obsolete',result_code='completion_required',
  finished_at=clock_timestamp(),updated_at=clock_timestamp()
WHERE state='queued' AND kind IN ('follow_up','rebooking');

CREATE FUNCTION zyra_require_communication_attendance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('follow_up','rebooking','no_show') AND NOT EXISTS (
    SELECT 1 FROM bookings b WHERE b.id=NEW.booking_id AND b.business_id=NEW.business_id
      AND lower(trim(coalesce(b.status::text,'booked'))) NOT IN ('cancelled','canceled')
      AND b.attendance_state = CASE WHEN NEW.kind='no_show' THEN 'no_show' ELSE 'completed' END
  ) THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER zyra_require_communication_attendance BEFORE INSERT ON communication_jobs
FOR EACH ROW EXECUTE FUNCTION zyra_require_communication_attendance();

CREATE FUNCTION zyra_enqueue_attendance_communications() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attendance_state = OLD.attendance_state THEN RETURN NEW; END IF;
  UPDATE communication_jobs SET state='obsolete',result_code='attendance_changed',
    finished_at=clock_timestamp(),updated_at=clock_timestamp()
  WHERE booking_id=NEW.id AND state='queued' AND kind='reminder';

  IF NEW.attendance_state NOT IN ('completed','no_show') OR NEW.client_id IS NULL OR
     NEW.attendance_changed_at IS NULL OR lower(trim(coalesce(NEW.status::text,'booked'))) IN ('cancelled','canceled') OR
     NOT EXISTS (SELECT 1 FROM clients WHERE business_id=NEW.business_id AND id=NEW.client_id) THEN RETURN NEW; END IF;

  INSERT INTO communication_jobs (business_id,client_id,booking_id,revision,kind,channel,due_at,expires_at)
  SELECT NEW.business_id, NEW.client_id, NEW.id, NEW.communication_revision, kinds.kind, s.channel,
    NEW.attendance_changed_at + make_interval(mins => (s.rules->kinds.kind->>'minutes')::int),
    NEW.attendance_changed_at + make_interval(mins => (s.rules->kinds.kind->>'minutes')::int) + interval '3 days'
  FROM business_communication_settings s
  CROSS JOIN (VALUES ('follow_up'),('rebooking'),('no_show')) AS kinds(kind)
  WHERE s.business_id=NEW.business_id AND (s.rules->kinds.kind->>'enabled')::boolean IS TRUE
    AND ((NEW.attendance_state='no_show' AND kinds.kind='no_show') OR
         (NEW.attendance_state='completed' AND kinds.kind IN ('follow_up','rebooking')))
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER zyra_enqueue_attendance_communications AFTER UPDATE OF attendance_state ON bookings
FOR EACH ROW EXECUTE FUNCTION zyra_enqueue_attendance_communications();

COMMIT;
