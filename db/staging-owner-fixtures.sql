-- Staging pilot only. Verify the connection in Railway before running.
BEGIN;
SET LOCAL search_path = public;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  tenant_id integer;
  owner_id bigint;
  staff_id bigint;
BEGIN
  SELECT id INTO STRICT tenant_id
  FROM businesses
  WHERE slug = 'zyra-staging-booking-audit'
    AND timezone = 'America/New_York'
    AND booking_currency = 'USD'
  FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM owner_accounts
    WHERE label IN ('Staging Calendar Owner', 'Staging Calendar Staff')
  ) THEN
    RAISE EXCEPTION 'Pilot accounts already exist. Inspect their memberships before retrying.';
  END IF;

  INSERT INTO owner_accounts (label)
  VALUES ('Staging Calendar Owner') RETURNING id INTO owner_id;
  INSERT INTO owner_accounts (label)
  VALUES ('Staging Calendar Staff') RETURNING id INTO staff_id;

  INSERT INTO owner_memberships (account_id, business_id, role)
  VALUES (owner_id, tenant_id, 'owner'), (staff_id, tenant_id, 'staff');
END
$$;

COMMIT;

SELECT a.id, a.label, m.role, b.slug
FROM public.owner_accounts a
JOIN public.owner_memberships m ON m.account_id = a.id
JOIN public.businesses b ON b.id = m.business_id
WHERE a.label IN ('Staging Calendar Owner', 'Staging Calendar Staff')
ORDER BY a.label, b.slug;
