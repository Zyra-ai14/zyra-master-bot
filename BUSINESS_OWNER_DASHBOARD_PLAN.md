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

### Cognito staging proof of fit

Amazon Cognito Essentials in London is approved for the staging proof of fit. The [pilot runbook](COGNITO_STAGING_PILOT.md) covers the invitation-only configuration, mandatory TOTP, explicit local identity linking, loss-of-factor recovery and live acceptance. AWS provisioning and live acceptance are pending. PostgreSQL certificate verification and the mandatory public-launch controls remain open.

Local verification passed all 46 automated tests on disposable PostgreSQL 18.7. The Cognito-shaped signed OIDC fixture verified the London issuer, exact callback, PKCE, nonce, signature, token use, explicit subject linking, tenant denial, logout and unlink revocation. AWS invite redemption, TOTP enrollment and operator recovery are live acceptance checks.

### Launch controls independent of managed sign-in

Verified database TLS and database-backed chat admission are implemented for a staging rehearsal. All 49 automated tests passed on PostgreSQL 18.7. A separate real TLS rehearsal rejected an untrusted CA and a mismatched hostname. Hosted certificate trust, ingress limits, model budget settings and live checks remain open. The [staging rollout](RAILWAY_STAGING_ROLLOUT.md) records the configuration, rollback procedure and scope of the evidence.

### Calendar export and change history

The owner calendar now offers a CSV download of the selected business, date range, provider and cancellation filter. Export reuses the live session, membership and bounded calendar query, with owner-only access. It includes explicit scheduling fields and saved price values. Legacy appointments with unknown UTC intervals keep those columns empty. The export excludes customer contact details, notes, booking references and internal IDs. Formula-like text is neutralized for spreadsheets.

The appointment dialog can show the 20 most recent owner-dashboard changes on demand when owner edits are enabled. It displays action, reason and time in the calendar's time zone. It excludes audit snapshots, actor IDs and customer data. The dialog clears history on close and when switching appointment context. These increments reuse existing tables and require no new migration. Customer directory, provider-specific schedules and billing remain separate product increments.

Verification passed all 52 automated tests on disposable PostgreSQL 18.7. A mocked Chromium smoke check verified owner controls at 390 px, staff controls at 1280 px, and history cleanup on close. Live staging rollout remains pending. The next product decisions are whether a customer directory may expose search or bulk contact access, and how provider hours and exceptions interact with tenant-wide opening hours and existing bookings.

### Provider availability and customer permissions

Owners manage all provider schedules for their business. A staff membership alone grants no provider schedule access. An owner can link a staff account to one or more specific provider records and grant view access, recurring-hours changes, blocked-time changes, leave requests, and immediate leave application separately. An independent provider uses the same membership and delegation model. Staff can remove their own requests or blocks when their current permission allows it. Owners can approve, decline or remove requests for any provider in the business.

Individual schedules use business-local weekly hours. Unset schedules inherit business hours, and explicit schedules can narrow those hours or close days. A gap between periods supports recurring breaks. Temporary blocks and personal appointments narrow availability immediately after saving. Days off and holidays use inclusive dates in the dashboard and an exclusive next-day boundary internally. They remain pending until approval unless the owner granted immediate leave application. Pending items do not affect availability.

Schedule writes and booking confirmations lock the same business row. Incompatible schedule changes list the affected booking IDs and offer a link to the corresponding calendar date. An owner can reschedule or cancel explicitly in the existing calendar workflow, or the provider can adjust the requested change and retry. The schedule operation never writes to the booking rows. Uncertain legacy intervals or unusually large conflict scans require review before a restrictive change can be applied.

Customer search and appointment contact are independent grants scoped to an individual staff membership. Search uses a request body with bounded results. Search-only staff can look up names but cannot see or search phone numbers. Contact-only staff can see contact for authorized appointments without directory search. Calendar exports remain unchanged and exclude customer details.

The staging cutover is authorized and documented. Migration and rollback behavior passed the 56-test disposable PostgreSQL rehearsal. Hosted acceptance remains gated on verified private PostgreSQL TLS and operator access to staging. No hosted change has been applied.

### Front-of-house knowledge and enquiries

The existing receptionist already answered configured opening hours and catalogue questions, handled bookings and reference-based rebooking, and could emit an optional booking-created webhook. The widget and demo already share the tenant-scoped chat route. The repo had operator-provisioned business records, owner memberships, calendar and provider tools. It did not have an owner-published FAQ store, general enquiry fallback, or human contact handover in chat. There is no live handoff queue, outbound customer messaging or retention campaign infrastructure in this increment.

Owners can now manage public front-desk knowledge from the authenticated dashboard. Each business can publish bounded plain-text question/answer entries, alternate phrasings, and an optional public phone or email. The backend checks a live owner membership and rejects stale concurrent edits. Businesses start unpublished. Chat uses only the requested tenant's published answers and sends neither the FAQ text nor human-handover enquiries to the model. FAQ matching is deterministic on the normalized question and alternates. Unknown general questions disclose that there is no published answer and can show the approved public contact. Handover is a contact referral. Zyra does not promise a callback or send a message. Opening hours and catalogue questions keep their existing authoritative data path.

A read-only enquiry can preserve an unexpired outstanding quote only when the same session presents its current confirmation token. It cannot confirm or modify a booking. Front-desk enquiries do not create a customer record, support ticket or outbound message. Owners should publish only business-facing contact details and approved wording.

Local verification passed all 57 tests on disposable PostgreSQL 18.7 and a mocked mobile Chromium check at 390 px. It covered default unpublished state, tenant and staff denials, duplicate phrases, stale edits, tenant-specific answers and contact fallback, model-free FAQs, and explicit booking confirmation after an enquiry. Hosted migration and acceptance have not run.

Remaining increments are owner onboarding and service/price/hour configuration, a consent-aware human follow-up inbox, transactional customer messaging, retention preferences and deletion policy before campaigns, and richer widget discovery for non-booking tasks. These build on existing tenant configuration and the booking webhook without duplicating those paths.

### Business onboarding and communication preferences

Business setup reuses the tenant, owner memberships, booking catalogue and schedule tables. The mobile setup page saves a private draft in sections, supports regional settings, brand accent, weekly hours and closure dates, services and aliases, and provider eligibility. It links to the existing editors for front desk contact details, policies and FAQs, provider-specific hours and staff permissions. A read-only preview shows public identity, catalogue, contact and FAQ content. Activation requires an explicit action and a server-side readiness check, including at least one active provider whose working hours can fit each offered service. Only currencies with two decimal minor units are offered in new setup, consistent with the existing stored-price convention. The initial setup delivery made the catalogue read-only after activation. The controlled live changes below now support safe additions. The existing schedule, knowledge and access controls continue to use their respective dashboards.

A trusted operator can allocate a bounded number of setup slots to a verified owner account, including an account with no previous business. Creating a draft consumes one slot atomically and creates its owner membership. Revocation and normal authentication still govern access. Public chat and booking writers reject inactive drafts. Shared bootstrap accounts, commercial billing, customer self-signup and identity verification for staff invitations are separate workflows. No business requires a separate application deployment.

The customer search dashboard links owners to channel-specific communication preferences. Appointment updates and marketing have separate preference histories, so an appointment preference cannot authorize marketing. Marketing opt-ins require the owner to record an explicit customer decision, the destination, a non-secret evidence reference and the notice version. An opt-out supersedes the prior preference for that channel and purpose. The UI also previews a reminder for the next appointment with a confirmed interval. It does not enqueue or send messages.

For UK launch review, distinguish strictly operational appointment content from promotions. Use a documented lawful basis and privacy notice for processing. For electronic marketing, the pilot design requires explicit recorded consent and does not implement a soft opt-in. Before connecting a sender, verify the destination and underlying evidence, implement address-wide suppression and recipient opt-out handling, establish retention and erasure procedures, and recheck the latest preference at send time. Treat any promotional content in a service message as marketing for the purpose of the product's policy. [ICO direct marketing and PECR guidance](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/) · [ICO lawful bases guidance](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/lawful-basis/)

Local verification passed all 59 automated tests on disposable PostgreSQL 18.7. The tests covered concurrent entitlement consumption, draft privacy, saved progress and stale writes, cross-tenant provider eligibility, readiness-gated activation, FAQ and alias booking following activation, advertised and enforced closure dates, owner-only communication preferences, independent consent purposes, destination mismatch, opt-out precedence and reminder context. A mocked Chromium check at 390 px verified setup readiness, closure entry and marketing opt-out. Hosted migration, activation and communications verification have not run.

### Communication and retention simulation

The communication dashboard builds on the owner-only preference workflow and does not change the existing booking webhook. Owners can configure a channel, a local delivery window, terminal history retention, and independent rules for confirmations, reminders, cancellations, reschedules, post-appointment follow-ups, rebooking and campaigns. Operational rules offer fixed service wording and a selectable tone. Custom templates use bounded, allowlisted placeholders and require the marketing preference. Each tenant has its own settings and previewable simulation history.

A PostgreSQL trigger writes notification jobs in the same transaction as the booking mutation. Booking revisions invalidate queued work for older versions. Campaigns use a replay-safe request ID and deduplicate normalized addresses in a bounded cohort of at most 500. The worker rechecks booking version and current preferences, including matching address opt-outs recorded on another customer row in the same business. A future booking suppresses rebooking and campaign jobs. Scheduled delivery respects the business-local window, including clock changes. Date/time wording uses the appointment's saved time zone.

The simulated adapter performs no network I/O. Attempts use a stable idempotency key and bounded exponential retry. Terminal job metadata is pruned after the business retention period of 7 to 90 days. The queue and history store no rendered messages or destinations. Minimal campaign replay receipts and underlying preference evidence are retained separately. Provider handoff will require a durable dispatch claim strategy, provider idempotency and distinct delivered/failure reporting. The simulated worker executes a short database transaction, which a real network sender should not hold open.

The initial simulation used the scheduled end. The attendance increment below replaces that rule with confirmed completion or an explicit no-show. Marketing release needs approved purpose and retention rules, verified destinations, suppression and recipient opt-out handling, legal copy and sender identity, and separate approval of provider, channel costs and throughput. SMS and email preference channels are available locally. WhatsApp requires its own verified channel, provider templates and migration. No paid service is configured.

Local verification passed all 63 tests on disposable PostgreSQL 18.7 and a mocked 390 px Chromium check. Coverage includes lifecycle scheduling, obsolete cancellation, concurrent dispatch, bounded retries, campaign replay, duplicate addresses, late suppression, local time windows, history pruning and delivery of simulated reminder, follow-up and rebooking jobs. The widget can be collapsed and reopened by keyboard without losing its pending quote. Hosted verification remains open.

### Appointment attendance and mobile usability

Attendance is tracked separately from the existing booking status so older rows, legacy status enums and the normal cancellation control retain their meaning. The calendar displays scheduled, arrived, in progress, completed, no-show or cancelled. Owners and staff explicitly granted attendance for the booking's assigned provider can update the state. Attendance permission does not grant contact access, cancellation or changes to the booking time.

The supported path is scheduled → arrived → in progress → completed, or scheduled → no-show. Arrival is available from two hours before the stored start, and no-show is available at the end of the stored interval if arrival was never recorded. A legacy row without a stored interval requires review. Cancellation remains an explicit booking action while scheduled. Terminal attendance states cannot be overwritten through this workflow. A supervisor correction process with durable evidence is a separate decision.

Attendance updates take the same business lock as booking changes, check the caller's current session, membership and provider grant, and require the latest attendance version. Each successful change writes its actor and transition to an append-only audit table in the same transaction. Competing updates and stale booking confirmations are rejected. Attendance does not move appointments or release their booked intervals.

Post-service follow-ups and rebooking jobs now originate at confirmed completion. Arrival and later attendance changes obsolete queued appointment reminders. An optional no-show follow-up is separately configurable, disabled by default, and treated as marketing with the same consent, suppression, local-window and already-booked guards. Cancelled appointments cannot generate post-service or no-show work. Transition history is visible on demand to the same authorized owner or provider. CSV and appointment cards display the attendance state.

Mobile calendar improvements include directly visible state badges, appointment-level actions, wrapped tools, and consistent focus indicators on the owner pages including onboarding and provider settings. The widget offers prefilled opening-hours and services questions that customers can edit before sending. It does not send anything merely because a suggestion was selected.

Local verification passed all 64 tests on disposable PostgreSQL 18.7. Coverage included provider and tenant isolation, grant revocation, concurrent transitions, stale cancellation, invalid early no-show, rolled-back audit failure, completion-only scheduling, cancelled and elapsed appointment exclusions, and consent-gated no-show simulation. A mocked 390 px Chromium check passed for attendance actions, the read-only provider view, live badge changes and the widget suggestions. Hosted migration and acceptance have not run.

### Product experience refinement

The audit found a functioning tenant calendar, provider schedules, onboarding, front desk knowledge, communications tools, and embedded chat. The recurring experience gaps were scattered navigation, a different visual vocabulary in chat, dense opening-hours and catalogue replies, and no landing view for owners who need current activity at a glance.

The shared workspace theme now uses the same palette, panel treatments, touch targets and focus states across owner tools. Calendar and Overview have explicit navigation that preserves the chosen business. Onboarding has in-page links to its setup sections. Chat preserves the original booking commands and confirmation requirements. Replies are easier to scan, and the widget uses the business name, optional accent, initial question suggestions and a visible waiting state. The widget respects its existing session and quote token when opened or closed.

The read-only overview requires a live owner session and returns appointment totals and recorded attendance by business-local day. Customer activity counts distinct tenant-linked customer records with a non-cancelled appointment in the previous 30 complete local days. It excludes contact data and is a count of records, not a claim about attendance or engagement. The upcoming list limits the next seven local calendar days to eight verified-time appointments, excluding cancellation and terminal attendance states. Legacy rows with no stored instant can appear in date-based totals but not in the verified-time list. The dashboard presents unavailable, loading, empty and retry states explicitly. No metrics are inferred from unavailable sources.

Local verification passed all 65 tests on disposable PostgreSQL 18.7. The overview was checked against real SQL fixtures for attendance, exclusions, distinct customer records, local dates in two time zones, owner-only access, stale membership and omitted customer data. Mocked Chromium passed at 390 px and 1280 px for the overview, tenant switching, empty states, retry and the branded widget. Additional mobile smoke checks passed for calendar attendance, provider availability and onboarding. No hosted verification ran.

### Functional and commercial readiness

The [implementation audit](PRODUCT_READINESS_AUDIT.md) records launch-critical, desirable and later work across customer journeys, owner/provider operations, onboarding, communication, accessibility, recovery and commercial scope. The immediate readiness sequence is verified staging PostgreSQL TLS, migration and recovery rehearsal on the actual staging candidate, managed sign-in acceptance, then scoped tenant and live-AI validation. Customer privacy and cancellation-intent hardening can ship with the next reviewed staging candidate without another schema change.

### Commercial launch foundations

The [commercial launch plan](COMMERCIAL_LAUNCH_PLAN.md) requires one approved live communication channel for appointment and retention delivery, and professional subscription collection and account administration before taking payment. It specifies an operator-assisted payments path, provider and cost assumptions, approvals, operating responsibilities and a synthetic rehearsal. Real providers remain disabled.

The owner-only follow-up inbox accepts a customer's explicit, versioned permission to share a short enquiry and email. It creates an inbox item rather than a customer, appointment, consent-for-marketing record or outbound message. Replayed requests from the same chat session are idempotent. Intake is opt-in per business, requires published front-desk knowledge, and is subject to chat limits. Closing a request immediately clears its contact and enquiry text. A bounded cleanup removes remaining expired records after 30 days. Hosted authorization and a documented support workflow are still required.

Live setup now permits changes to branding and business identity, wider hours, removal of closures, additive provider eligibility and activation of a prepared, unchanged service once an active provider can deliver it. The same business lock and setup version used for booking and onboarding serialize updates. Changing a live timezone or currency, reducing availability, adding closures, removing provider eligibility and repricing active catalog entries remain operator-reviewed changes. Existing bookings and original interval snapshots are preserved.

Published FAQs can now match conservative paraphrases by normalized terms. Exact questions and aliases take priority. Near matches require a single qualifying published answer and exclude booking intents. Unmatched or ambiguous enquiries keep the existing fallback. No model-generated factual answer is introduced.

Local verification passed all 67 tests on disposable PostgreSQL 18.7. Mocked Chromium at 390 px and 1280 px verified owner inbox visibility, contact removal on close, and that the embedded form requires consent before submitting. Hosted validation and additional browser and assistive technology coverage remain open.
