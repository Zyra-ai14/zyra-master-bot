-- Run only after the approved staging migration or on a rehearsal clone.
-- An existing second-fixture slug or changed original hours aborts the transaction.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  existing_id integer;
  fixture_id integer;
  service_id integer;
  provider_id integer;
BEGIN
  SELECT id INTO STRICT existing_id
  FROM public.businesses
  WHERE slug = 'zyra-test-salon' AND timezone = 'Europe/London'
    AND locale = 'en-GB' AND booking_hours IS NULL
    AND booking_currency = 'GBP'
  FOR UPDATE;

  INSERT INTO public.businesses (slug, name, timezone, locale, booking_hours, booking_currency)
  VALUES ('zyra-staging-booking-audit', 'Synthetic Booking Audit',
          'America/New_York', 'en-US',
          '{"mon":[["09:07","12:00"],["13:00","17:00"]],"tue":[["09:07","17:00"]],"wed":[["09:07","17:00"]],"thu":[["09:07","17:00"]],"fri":[["09:07","17:00"]]}'::jsonb,
          'USD')
  RETURNING id INTO fixture_id;

  INSERT INTO public.services (business_id, name, description, price_cents, duration_minutes, is_active)
  VALUES (fixture_id, 'Synthetic Consultation', 'Staging booking test fixture', 5900, 45, true)
  RETURNING id INTO service_id;

  INSERT INTO public.providers (business_id, name, is_active)
  VALUES (fixture_id, 'Alex Fixture', true)
  RETURNING id INTO provider_id;

  INSERT INTO public.provider_services (provider_id, service_id) VALUES (provider_id, service_id);

  UPDATE public.businesses
  SET booking_hours = '{"mon":[["09:00","12:00"],["13:00","17:00"]],"tue":[["09:00","17:00"]],"wed":[["09:00","17:00"]],"thu":[["09:00","17:00"]],"fri":[["09:00","17:00"]]}'::jsonb
  WHERE id = existing_id;
END
$$;

SELECT slug, timezone, locale, booking_currency, booking_hours
FROM public.businesses
WHERE slug IN ('zyra-test-salon', 'zyra-staging-booking-audit')
ORDER BY slug;

COMMIT;
