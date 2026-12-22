-- Apply only as the migration operator after the staging schema is installed.
-- zyra_runtime is a NOLOGIN grant role. Provision its LOGIN member separately.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'zyra_runtime' AND NOT rolcanlogin
      AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
      AND NOT rolreplication AND NOT rolbypassrls
  ) OR EXISTS (
    SELECT FROM pg_auth_members WHERE member = to_regrole('zyra_runtime')
  ) THEN
    RAISE EXCEPTION 'Expected a dedicated, unprivileged zyra_runtime grant role';
  END IF;
  IF has_schema_privilege('zyra_runtime', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'zyra_runtime can create objects in public';
  END IF;
  IF EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relowner=to_regrole('zyra_runtime')
  ) THEN
    RAISE EXCEPTION 'zyra_runtime owns a public object';
  END IF;
END
$guard$;

GRANT USAGE ON SCHEMA public TO zyra_runtime;

GRANT SELECT, INSERT, UPDATE ON public.businesses, public.providers, public.services,
  public.bookings, public.business_front_desk, public.business_communication_settings TO zyra_runtime;
GRANT SELECT, INSERT, DELETE ON public.provider_services TO zyra_runtime;
GRANT SELECT, INSERT ON public.clients TO zyra_runtime;
GRANT UPDATE (notes) ON public.clients TO zyra_runtime;
GRANT SELECT ON public.owner_accounts TO zyra_runtime;
GRANT UPDATE (business_setup_slots) ON public.owner_accounts TO zyra_runtime;
GRANT SELECT, INSERT ON public.owner_memberships TO zyra_runtime;
GRANT UPDATE (can_search_customers, can_view_customer_contact) ON public.owner_memberships TO zyra_runtime;

-- Row locking for request serialization and bounded expiry needs UPDATE on at least one column.
GRANT SELECT, DELETE ON public.owner_login_codes TO zyra_runtime;
GRANT UPDATE (expires_at) ON public.owner_login_codes TO zyra_runtime;
GRANT SELECT, INSERT, DELETE ON public.owner_sessions TO zyra_runtime;
GRANT UPDATE (expires_at) ON public.owner_sessions TO zyra_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.zyra_chat_admission,
  public.zyra_chat_sessions, public.owner_booking_intents, public.provider_schedule_grants,
  public.communication_jobs, public.human_follow_up_requests TO zyra_runtime;
GRANT SELECT, INSERT ON public.owner_booking_audit, public.appointment_attendance_audit,
  public.customer_communication_events, public.communication_campaign_requests,
  public.communication_attempts TO zyra_runtime;

DO $quota$
BEGIN
  IF to_regclass('public.zyra_chat_tenant_model_admission') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.zyra_chat_tenant_model_admission TO zyra_runtime;
  END IF;
END
$quota$;

-- Legacy serial defaults invoke nextval directly. Identity columns do not need direct sequence grants.
DO $sequences$
DECLARE
  relation text;
  sequence_name regclass;
BEGIN
  FOREACH relation IN ARRAY ARRAY['businesses','providers','services','bookings','clients'] LOOP
    IF EXISTS (
      SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.' || relation)
        AND attname='id' AND attidentity=''
    ) THEN
      sequence_name := pg_get_serial_sequence('public.' || relation, 'id');
      IF sequence_name IS NOT NULL THEN
        EXECUTE format('GRANT USAGE ON SEQUENCE %s TO zyra_runtime', sequence_name);
      END IF;
    END IF;
  END LOOP;
END
$sequences$;

COMMIT;
