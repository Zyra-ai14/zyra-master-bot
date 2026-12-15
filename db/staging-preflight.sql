\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL DateStyle = 'ISO, YMD';

SELECT current_database() AS database_name, current_schema() AS schema_name,
       current_user AS inspection_role, current_setting('server_version') AS postgres_version,
       pg_is_in_recovery() AS replica;

SELECT c.relname AS table_name, pg_get_userbyid(c.relowner) AS owner,
       pg_total_relation_size(c.oid) AS bytes,
       c.relrowsecurity AS row_security
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema()
  AND c.relname IN ('businesses','services','providers','provider_services','clients','bookings','zyra_chat_sessions')
ORDER BY c.relname;

SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = current_schema()
  AND table_name IN ('businesses','services','providers','provider_services','clients','bookings','zyra_chat_sessions')
ORDER BY table_name, ordinal_position;

SELECT c.relname AS table_name, x.conname, x.convalidated, pg_get_constraintdef(x.oid) AS definition
FROM pg_constraint x JOIN pg_class c ON c.oid = x.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema() AND c.relname IN ('businesses','bookings','clients','zyra_chat_sessions')
ORDER BY c.relname, x.conname;

SELECT c.relname AS table_name, i.relname AS index_name, x.indisvalid, pg_get_indexdef(i.oid) AS definition
FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid
JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema() AND c.relname IN ('bookings','clients','zyra_chat_sessions')
ORDER BY c.relname, i.relname;

-- Grants and activity identify candidates for external writers. Neither establishes that no other writer exists.
SELECT table_name, grantee, privilege_type FROM information_schema.table_privileges
WHERE table_schema = current_schema() AND table_name IN ('bookings','clients','businesses','providers','services','provider_services')
  AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
ORDER BY table_name, grantee, privilege_type;

SELECT c.relname AS table_name, t.tgname, t.tgenabled, t.tgfoid::regprocedure AS trigger_function
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema() AND c.relname IN ('bookings','clients','businesses','providers','services','provider_services')
  AND NOT t.tgisinternal
ORDER BY c.relname, t.tgname;

SELECT usename, application_name, state, count(*) AS connections
FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
GROUP BY usename, application_name, state ORDER BY connections DESC;

SELECT business_id, coalesce(status::text, '(null)') AS stored_status, count(*) AS bookings
FROM bookings GROUP BY business_id, status::text ORDER BY business_id, stored_status;

WITH active AS (
  SELECT b.*, c.id AS matched_client, p.id AS matched_provider
  FROM bookings b
  LEFT JOIN clients c ON c.id = b.client_id AND c.business_id = b.business_id
  LEFT JOIN providers p ON p.id = b.provider_id AND p.business_id = b.business_id
  WHERE lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
)
SELECT business_id, count(*) AS active_by_status,
       count(*) FILTER (WHERE matched_client IS NULL) AS missing_or_cross_tenant_client,
       count(*) FILTER (WHERE matched_provider IS NULL) AS missing_or_cross_tenant_provider,
       count(*) FILTER (WHERE date IS NULL OR date::text !~ '^\d{4}-\d{2}-\d{2}$') AS missing_or_non_iso_date,
       count(*) FILTER (WHERE time IS NULL OR time::text !~ '^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$') AS time_needs_review,
       count(*) FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM services s WHERE s.business_id = active.business_id
           AND lower(s.name) = lower(active.service) AND s.duration_minutes BETWEEN 1 AND 1440
       )) AS no_usable_catalog_duration
FROM active GROUP BY business_id ORDER BY business_id;

SELECT id, slug, timezone, locale, to_jsonb(b)->'booking_hours' AS booking_hours,
       to_jsonb(b)->>'booking_currency' AS booking_currency
FROM businesses b ORDER BY id;

ROLLBACK;
