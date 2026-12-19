# Business owner dashboard and calendar

Start implementation on a separate branch after the booking engine closeout candidate passes its live staging checks. The initial release is an authenticated, read-only calendar for existing businesses.

## First delivery

1. Establish the owner identity and business membership model. Integrate the application's eventual identity provider through server-side sessions. Use explicit memberships and owner/staff roles. Resolve business access on the server and deny access by default. A business slug or chat booking reference grants no dashboard permissions.
2. Add a tenant-scoped calendar read API. Accept an authorized business, a bounded date range and an optional active or historical provider filter. Query appointments by interval overlap and return the booking status, provider, service, saved price, business-local time and original appointment time zone. Keep customer contact details out of the calendar payload and expose them only through a separately authorized appointment detail route.
3. Build day and week views with provider filters and explicit local time-zone display. Support loading, empty and error states, keyboard navigation, and cancelled appointments as an optional filter. Preserve appointments booked under a previous time zone by rendering their stored intervals in the active calendar zone and showing the original zone in the detail view.
4. Verify the first delivery on the two synthetic staging tenants. Test direct requests with another business's IDs, revoked membership, date ranges across daylight-saving changes, historical providers, and legacy records with missing duration or time-zone snapshots. Flag ambiguous legacy appointments for staff review and avoid inferring a precise interval from incomplete data.

## Calendar changes after the read-only release

Extract the booking mutation transaction into a shared service before exposing owner writes. Chat and dashboard must use the same business lock, availability rules, tenant validation, and version checks. Record the acting owner, reason and action for changes. Apply authorization again inside the mutation boundary. A concurrent chat and dashboard request must leave at most one conflicting booking. Verify audit records, idempotent retries, stale updates, and cancellation slot release before allowing dashboard writes.

Treat a calendar export, customer directory, billing, provider-specific schedules, and appointment changes as separate increments. Staff recovery for legacy bookings and verified phone normalization require their own decisions and acceptance cases.

## Local implementation

The first branch delivers day and week calendars and a business and provider filter at `/owner/`. The API is disabled until `OWNER_DASHBOARD_ENABLED=true` is explicitly configured. It uses server-side sessions, live memberships, and the additive [owner calendar schema](db/owner-calendar.sql). For the pilot, an authorized operator issues a single-use login code privately. Managed owner onboarding and identity-provider integration are pending. The session cookie requires a secure browser origin.

For a disposable rehearsal, apply the booking migration and then the owner schema. Provision the account and membership with a trusted database operator. Supply the account ID returned by the first statement to the second.

```sql
BEGIN;
INSERT INTO owner_accounts (label) VALUES ('Synthetic calendar operator') RETURNING id;
INSERT INTO owner_memberships (account_id, business_id, role)
SELECT YOUR_ACCOUNT_ID, id, 'owner'
FROM businesses WHERE slug = 'zyra-staging-booking-audit';
COMMIT;
```

Set `OWNER_ADMIN_DATABASE_URL` through the operator's secret store and confirm it selects the intended test database. The CLI requires this dedicated setting. Issue a code using the account ID obtained above and deliver it privately. Each new code replaces unused codes for that account and expires after ten minutes. Session and code expiry are cleaned in bounded batches while the owner dashboard is enabled.

```sh
node scripts/owner-access.js issue YOUR_ACCOUNT_ID
node scripts/owner-access.js revoke YOUR_ACCOUNT_ID
```

Run `revoke` only when you intend to invalidate the account's current codes and sessions. It retains memberships. Remove the relevant membership separately when the account should lose access to a business.

Use the login code in the owner calendar and check both the visible business and the unauthorised route for the second business. The authenticated list omits contact fields and private booking references. The calendar is read-only for owners and staff alike. The API enforces a 31-day bound and asks the caller to narrow views containing over 1,000 results.

Before opening the owner pilot beyond synthetic data, verify owner provisioning and revocation, operation of the expired credential cleanup job, HTTPS and proxy behavior, ingress limits, and the existing mandatory launch requirements in the [staging release checklist](RAILWAY_STAGING_ROLLOUT.md). Use existing role membership rather than creating administrative public routes to issue codes.

Local verification on PostgreSQL 18.7 passed all 37 tests. The owner integration test covers atomic single-use code exchange, cross-origin rejection, tenant-scoped reads, a booking spanning midnight, legacy rows, cancelled and provider filters, membership revocation, logout, and exclusion of customer contact data. A Chromium smoke check verified that the sign-in form appears and the calendar stays hidden before authentication. Live owner staging validation and managed identity provisioning remain pending.

The operator-access follow-up passed the complete 38-test suite on disposable PostgreSQL 18.7. It adds short-lived code rotation, account-scoped session revocation, and bounded expiry cleanup. Sign-in, issuance and revocation serialize on the owner account. The follow-up remains local to `owner-calendar`.

### Appointment details and pilot readiness

Appointment cards open a keyboard-accessible detail dialog with schedule, status, duration and saved price. An owner can explicitly request the customer's name and phone. The contact endpoint verifies a live session and current owner membership within the same tenant as the booking. Staff retain calendar access. A cross-tenant client link returns no contact data. The calendar response, dialog state before an explicit request, and logs exclude contact details and booking references. Closing the dialog clears contact information and aborts an outstanding request.

All 38 automated tests passed on disposable PostgreSQL 18.7 after extending the owner integration case. The database checks cover unauthenticated and cross-tenant contact requests, staff restrictions, role changes, and malformed cross-tenant client links. A Chromium smoke test with a mocked database verified the dialog opens, the contact is fetched only on request, and closing the dialog clears it.

For an authorized staging pilot, apply the additive owner migration with the feature disabled. Provision separate synthetic owner and staff accounts and verify memberships before enabling the feature. Validate the owner and staff views, staff denial on the direct contact endpoint, cross-tenant denial, and revocation from a second browser. The booking release, schema, and mandatory public-launch controls stay tracked separately in the [release checklist](RAILWAY_STAGING_ROLLOUT.md).

## Approved staging pilot sequence

1. In Railway, verify `faithful-love → staging → reliable-patience` uses branch `staging` and its database connection references `Postgres-iCy9`. Verify `OWNER_DASHBOARD_ENABLED` is unset or false and `BOOKING_API_URL` is absent. Compare the Beekeeper connection against the two known synthetic fixtures and check the owner tables are absent. Keep application secrets private.
2. Apply [the owner migration](db/owner-calendar.sql) to the staging `public` schema with the feature disabled. It creates four owner tables and indexes transactionally. Use a maintenance window if the application is busy. If lock acquisition or DDL fails, roll back and inspect the error. Verify that the owner schema exists and that booking counts and configuration match the preflight.
3. Provision two distinct synthetic accounts, grant the owner and staff roles in `zyra-staging-booking-audit`, and leave both accounts without London membership. Issue private, short-lived codes near the start of acceptance.
4. Publish the verified pilot commit to `staging` and confirm the exact Railway revision and the existing booking route. Enable `OWNER_DASHBOARD_ENABLED=true` on the staging backend only, and verify the deployed flag. Use distinct browser sessions for owner and staff.
5. Verify no calendar is accessible before sign-in, code reuse fails, and logout invalidates the session. Check that each business selector contains only its granted tenant, and direct requests for the London calendar and contact endpoint fail. Verify day and week rendering at the business-local time, cancelled rows and provider filtering against Beekeeper. Staff can view the calendar but cannot retrieve customer contact. Owners can retrieve contact only on explicit request and only for their tenant. Verify revocation in a separate session, then revoke temporary credentials after testing.

If the pilot fails, disable the staging owner flag. The additive owner tables can remain while the issue is investigated. Revoke synthetic credentials if they were issued. A failed pilot does not require restoring booking data. Future calendar changes remain subject to the shared mutation transaction and tenant authorization described above. The [mandatory public-release gates](RAILWAY_STAGING_ROLLOUT.md) continue to apply.

### Pilot candidate verification

The candidate passed all 39 automated tests on PostgreSQL 18.7. The migration regression forced a relation collision and verified that the transaction rolled back its earlier additions while preserving the booking schema and the existing relation. A local Chromium check at 390 px, using mocked data, verified the day-view default, 44 px controls and a scrollable week confined to the calendar. Hosted isolation, migration and live role checks require the staging operator.

The staging operator reported the database preflight as `railway | public | 18.7 | true | 2 | true | 0 | true`. The owner migration is ready for that verified Beekeeper connection. For the account step, use [the staged synthetic account transaction](db/staging-owner-fixtures.sql) after confirming the owner migration. Local PostgreSQL 18.7 rehearsal created one owner and one staff membership scoped to the New York fixture and rejected a rerun with the original two memberships intact.

## Live staging evidence and internal regression workflow

On the deployed staging revision `79eb5f2`, the operator verified anonymous API denial, owner sign-in and business-list scope, cross-business calendar denial, calendar accuracy on both cancelled fixtures, provider filtering, and owner contact reveal and clearing. Staff signed in and could open appointment details. Staff saw no customer name, phone number or contact button. The direct staff contact endpoint was verified during the live regression on 19 December 2026.

The operator successfully issued staging login codes over Railway SSH through `reliable-patience` and the private `Postgres-iCy9` network. In this deployment, put `/mise/installs/node/26.14.0/bin` on PATH in the SSH shell. Use the existing private service connection. The public TCP proxy remains a fallback only with certificate and hostname verification, scoped credentials, and approved exposure. No new service, public proxy, or plan change was introduced. The workflow uses the existing service and private network. Railway billing was not independently inspected.

The [internal staging runner](scripts/staging-owner-regression.js) checks the Railway project, environment, service, opt-in flag, private PostgreSQL hostname and TLS before running. It uses the deployed API over loopback. It generates two short-lived test codes in memory, verifies direct owner and staff permissions, and checks that logout invalidates both sessions. It reads the two known cancelled records for calendar verification without writing calendar or customer data, logs no credentials or contact fields, and removes only the codes and sessions generated by that run. If the shell disconnects after the server creates a session but before the runner receives the cookie, the existing expiry handles that session. Avoid copying session cookies into shared logs.

Paste the generated shell block in an SSH session to the staging backend from the application directory. It works against `79eb5f2` without redeploying. Run once and capture only PASS lines or the redacted failure. With `STAGING_DATABASE_CA` configured, the runner verifies the database certificate and hostname. Otherwise it requires encrypted TLS on the exact private target. Verified TLS remains mandatory before public launch.

The full 40-test suite passed on local PostgreSQL 18.7, including an integration run of the same regression function, direct server-side staff contact denial and credential cleanup. The staging operator subsequently ran the same checks over Railway SSH. The dashboard work and [mandatory public launch checklist](RAILWAY_STAGING_ROLLOUT.md) remain separate from this one-off test.


## Live pilot acceptance and next phase

At 18:11 on 19 December 2026, the staging operator ran the internal suite against Railway revision `79eb5f2`. All four groups passed: anonymous and cross-site denial, owner/staff sign-in, cookie flags and code replay. Business isolation, provider filtering, time zone, duration, price and cancelled visibility also passed. Owner contact access, direct server-side staff denial and cross-tenant contact denial passed. Logout invalidated both sessions.

The private PostgreSQL connection used TLS. Certificate and hostname verification remain pending on the mandatory public-release checklist. Owner pilot acceptance covers the synthetic staging fixture. Broader launch still requires trusted provisioning, expiry and revocation checks, and the other public-release controls.

The first development change after acceptance moves the booking write path into [booking-mutations.js](booking-mutations.js). Chat still checks the confirmation token and owns the surrounding session transaction. The shared code locks the current business, checks the quote deadline again after the lock wait, verifies the target appointment and available interval, and writes the booking. It returns typed outcomes so both chat and a future calendar UI can handle stale data and conflicts consistently. The owner calendar remains read-only.

The owner write increment implements a confirmed reschedule and cancellation workflow behind a separate opt-in flag. Before exposing it, enforce a live owner membership check under the write lock, require an expected appointment version, persist actor and action in a transactionally written audit record, and test conflicting owner and chat writes against the same slot. Legacy records without valid snapshots or contact data remain staff-review cases. Stage the new mutation workflow separately from the accepted read-only pilot.

Local regression passed all 41 tests on disposable PostgreSQL 18.7, including a shared mutation that waits for a business lock until its quote expires and then leaves the calendar unchanged. Quote rendering also avoids adding a second full stop to a note that already ends in punctuation. The follow-up remains local.


## Owner edit pilot

An authenticated owner previews a reschedule or cancellation with a reason. Confirmation is tied to the current session, business, booking and snapshot for five minutes. The transaction takes the same business lock and reuses the same availability and price checks as chat. It rechecks the live owner role under that lock and writes the audit record atomically. The record contains the actor ID, reason, booking ID, and non-contact before and after fields. Staff remain read-only. Rescheduling retains the provider, customer, service and notes. Managed edits require an upcoming confirmed appointment with a stored UTC interval.

Local verification passed 42 PostgreSQL 18.7 tests. The owner/chat race left exactly one booking at the contested time. The test also checked staff and cross-tenant denial, role changes, replay, cancellation slot release, stale previews, and rollback when an audit insert failed. At 390 px, Chromium verified that a preview requires a separate confirmation and that completion refreshes the calendar.

### Staging rollout and recovery

1. Publish the release to `staging` with `OWNER_BOOKING_CHANGES_ENABLED` unset. Verify the exact Railway revision and that the current calendar still works. The new routes default to off and will stay off at boot if the owner change tables are missing.
2. In the existing Railway SSH session on `faithful-love / staging / reliable-patience`, run the guarded migration. It verifies the exact private database, TLS, the existing pilot schema, synthetic fixtures and absence of the new relations. It creates two tables and three indexes in one transaction with bounded lock and statement waits.
3. After verifying the migration, enable `OWNER_BOOKING_CHANGES_ENABLED=true` in staging only. Use a new synthetic future appointment. Check that preview does not change the row, reschedule preserves the booking ID, cancellation releases the interval, audit data matches both changes, and staff and other tenants are denied at both write endpoints. Re-run the read-only live runner and verify chat still books and reschedules.
4. If any live verification fails, turn the edit flag off and keep booking, calendar and audit rows for inspection. If migration fails, leave the flag off and inspect the first error. Do not restore the database for an owner interface failure.

```sh
export PATH="/mise/installs/node/26.14.0/bin:$PATH"
node scripts/staging-owner-changes-migrate.js
```

Automated live owner edit acceptance with synthetic fixtures is prepared. The staging operator verified revision `238e0d8` with edits disabled and at 18:52 confirmed the migration created both tables and three valid indexes. Managed identity provisioning and the verified PostgreSQL CA remain on the roadmap and the mandatory public-launch checklist.


The [owner edit runner](scripts/staging-owner-edits-regression.js) executes from the Railway staging backend over its private connection. It requires both feature flags, an empty synthetic provider day, and no booking notification endpoint. It obtains fresh owner and staff sessions, confirms the intended chat quote only after comparing it with the stored pending details, and races a second chat confirmation against the owner move. It verifies exactly one winner, retries, stale preview denial, rescheduling, cancellation, slot release and before/after audit fields. It cancels only synthetic bookings identifiable by the generated contacts and removes only its credentials and chat sessions. Synthetic client rows and cancelled booking/audit history preserve the test evidence. If cleanup reports an error, use the reported booking ID to check the synthetic tenant before retrying.

For a fresh staging rollout, once the runner revision is active with edits disabled, enable `OWNER_BOOKING_CHANGES_ENABLED=true` in the staging backend. Run the command below in the active staging SSH shell, with no secrets in the output. If it fails, leave or return the edit flag to disabled and investigate the first reported failure.

```sh
export PATH="/mise/installs/node/26.14.0/bin:$PATH"
node scripts/staging-owner-edits-regression.js
```

PostgreSQL certificate verification remains a mandatory launch item. The runner requires encrypted private PostgreSQL transport and verifies the server certificate when a trusted `STAGING_DATABASE_CA` is provided.


## Owner edit live acceptance and managed identity increment

At 19:23 on 19 December 2026, the staging operator ran the automated owner-edit regression on Railway revision `7f0cc24`. All four groups passed. The API denied anonymous, cross-site, staff and cross-tenant edits and did not write on preview. One booking won the chat-versus-owner race. Rescheduling preserved the booking ID, stale previews were rejected, confirmation was idempotent, and cancellation released the slot. Audit rows matched both changes. The runner cancelled its synthetic bookings and removed its temporary credentials.

The next development increment implements provider-configurable OpenID Connect for owner and staff sign-in using the maintained `openid-client` library. The HTTPS issuer and callback origin are configured server-side. The flow requires PKCE S256, nonce, signed ID tokens and a one-use state bound to an HTTP-only cookie. It resolves the exact issuer and subject to an existing account and checks current business memberships. It does not create accounts from ID token email claims. Unlinking an identity revokes sessions established through it. ID and access tokens remain server-side during the callback and are neither persisted nor passed to the browser.

### Staging setup after provider selection

Use a confidential application registration with authorization code flow, PKCE S256 and `client_secret_basic`. Register the exact staging callback at `https://reliable-patience-staging.up.railway.app/owner/api/auth/oidc/callback`. Apply the [managed identity migration](db/owner-managed-identity.sql) with the feature disabled. Explicitly link each verified synthetic subject and issuer to its already-provisioned account. Existing memberships continue to define its role and tenant. Keep the secret in Railway.

| Setting | Purpose |
| --- | --- |
| `OWNER_OIDC_ENABLED=true` | Activate managed sign-in after schema and provider setup. |
| `OWNER_OIDC_ISSUER` | Exact HTTPS issuer identifier from the provider. |
| `OWNER_OIDC_ORIGIN` | Canonical HTTPS staging origin used to form the callback URL. |
| `OWNER_OIDC_CLIENT_ID` | Staging application ID. |
| `OWNER_OIDC_CLIENT_SECRET` | Staging application secret stored in Railway. |
| `OWNER_LOGIN_CODES_ENABLED` | Optional explicit override. Pilot codes are disabled by default when managed sign-in is requested. |

Link records through a trusted database operator. Use the provider's verified immutable `sub` value and exact issuer as returned in verified tokens. Deleting a link cascades to its sessions. Removing a membership independently denies access to that business.

```sql
INSERT INTO public.owner_identities (account_id, issuer, subject)
VALUES (YOUR_SYNTHETIC_ACCOUNT_ID, 'YOUR_VERIFIED_ISSUER', 'YOUR_VERIFIED_SUBJECT');
```

If discovery or schema setup fails, leave managed sign-in disabled and retain the established staging access policy. Live provider compatibility and staging configuration remain unverified until the organisation chooses and registers an identity provider. Next, verify the two roles against the same staging calendar, including role revocation, logout, unlinked identities and existing edit permissions. Keep all [mandatory launch controls](RAILWAY_STAGING_ROLLOUT.md) open, including verified PostgreSQL certificate and hostname configuration.

Local verification passed all 44 tests on PostgreSQL 18.7. The managed identity integration test used a signed test identity provider and covered signature and nonce rejection, PKCE, stale and replayed callbacks, unlinked and unassigned subjects, tenant isolation, and revocation on identity unlink. A Chromium smoke check verified that managed sign-in starts from the same origin and that pilot code entry is hidden when managed sign-in is selected. The production dependency audit reported no known vulnerabilities at the time of this check. The managed identity changes remain local.
