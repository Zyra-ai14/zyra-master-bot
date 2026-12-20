BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';

SELECT current_database() AS database_name,
       current_schema() AS schema_name,
       current_setting('server_version') AS postgres_version,
       (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls,
       (SELECT count(*) = 2 FROM public.businesses
        WHERE (slug, timezone) IN (('zyra-test-salon', 'Europe/London'),
                                   ('zyra-staging-booking-audit', 'America/New_York'))) AS expected_fixtures,
       (SELECT count(*) = 4 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relname IN ('owner_accounts', 'owner_memberships', 'owner_sessions', 'owner_booking_audit')) AS owner_schema_ready,
       (to_regclass('public.provider_schedule_grants') IS NULL AND NOT EXISTS (
         SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
           AND ((table_name = 'providers' AND column_name = 'availability') OR
                (table_name = 'owner_memberships' AND column_name IN ('can_search_customers', 'can_view_customer_contact')))
       )) AS provider_migration_absent,
       (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
        AND backend_type = 'client backend' AND pid <> pg_backend_pid()) AS other_client_sessions,
       (SELECT count(*) FROM pg_prepared_xacts WHERE database = current_database()) AS prepared_transactions;

ROLLBACK;
