\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL DateStyle = 'ISO, YMD';

-- Supply -v audit_slug=THE_DEDICATED_STAGING_FIXTURE_SLUG.
-- Use before and after each case. Results exclude names, phone numbers and bearer references.
SELECT b.id, b.provider_id, b.client_id, b.service, b.date::text, b.time::text,
       b.status, b.booking_duration_minutes, b.booking_price_cents, b.booking_price_currency,
       b.booking_starts_at, b.booking_ends_at, b.booking_timezone,
       b.zyra_reference IS NOT NULL AS has_reference, b.updated_at
FROM bookings b JOIN businesses tenant ON tenant.id = b.business_id
WHERE tenant.slug = :'audit_slug' ORDER BY b.id;

SELECT tenant.id, tenant.slug,
       (SELECT count(*) FROM clients c WHERE c.business_id = tenant.id) AS client_rows,
       (SELECT count(*) FROM bookings b WHERE b.business_id = tenant.id) AS booking_rows
FROM businesses tenant WHERE tenant.slug = :'audit_slug';

-- Snapshot intervals only. Separately review legacy calendar rows in preflight.
SELECT a.id AS first_booking, b.id AS second_booking
FROM bookings a JOIN bookings b ON b.business_id = a.business_id AND b.id > a.id
  AND (a.provider_id = b.provider_id OR a.client_id = b.client_id)
  AND a.booking_starts_at < b.booking_ends_at AND b.booking_starts_at < a.booking_ends_at
JOIN businesses tenant ON tenant.id = a.business_id
WHERE tenant.slug = :'audit_slug'
  AND lower(trim(coalesce(a.status::text, 'booked'))) NOT IN ('cancelled', 'canceled')
  AND lower(trim(coalesce(b.status::text, 'booked'))) NOT IN ('cancelled', 'canceled');

ROLLBACK;
