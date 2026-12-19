# Railway staging booking rollout

The booking changes were reviewed locally from `staging` at `2912320`. This plan is for a separately authorized release. No Railway services or hosted databases were accessed during the review.

## 1. Verify the staging target and rehearse

- In Railway, verify the project, **staging** environment, backend service, PostgreSQL service, public domain, and branch together. Confirm that the backend's `DATABASE_URL` references the staging PostgreSQL service. Inspect the variable reference and service identity without copying credentials. Suspend any automatic release path while preparing the migration.
- Identify every writer to staging's booking table, including the previous app revision, background jobs and admin tools. Schedule a closed booking window and drain all old app replicas and external writers before opening the new release. The engine's business-row lock coordinates new app replicas. A direct writer that bypasses that lock and availability check can still introduce an overlap.
- Take a staging-only backup and verify a restore into an isolated PostgreSQL clone. Use the same PostgreSQL major version, role privileges, and schema/search path as staging. Include existing staging data only if it is cleared for that isolated clone. Use synthetic test customers throughout live AI checks.
- Inspect column types, defaults, table ownership, triggers, constraints and indexes for `businesses`, `services`, `providers`, `provider_services`, `clients`, and `bookings`. Confirm one stable business ID per slug, nullable additions on legacy rows, support for `booked` and `cancelled`, and the actual date, time and status types. Check pre-existing columns or indexes with the same names for matching definitions because `IF NOT EXISTS` does not reconcile them. Inspect write permissions for the app role and DDL permissions for the migration role separately.
- Inventory active legacy rows for malformed or missing times and dates, unsupported durations, missing providers, inconsistent business references, overlaps and ambiguous customer records. Non-ISO or missing legacy dates and unresolvable intervals can conservatively block availability. Resolve ambiguities with the staging data owner. Avoid guessing appointment durations or distributing references from personal data. Existing bookings can continue to be handled by authorized staff.
- Run the full local suite, then rehearse [the forward migration](db/booking-audit.sql) with `psql -X -v ON_ERROR_STOP=1 -f db/booking-audit.sql` using the clone connection selected outside the command. Record relation sizes, execution time, lock behavior, index validity and preserved row counts. Run the migration twice on the clone and test app writes against it. If ordinary index builds or validation exceed the planned window, prepare and rehearse a separate staged migration with concurrent indexes before scheduling the release.

## 2. Migrate and configure staging with booking traffic closed

- Reconfirm the staging target and fresh backup immediately before the authorized change. Run the same migration with the clone-verified schema/search path and stop on any error. The migration wraps its changes in one transaction with a three-second lock timeout and a 60-second statement timeout. A lock timeout is a reason to check remaining traffic or competing DDL before attempting again.
- Verify the app role can read the new booking fields and write session records. Verify the three booking interval fields and their check constraint, the booking reference uniqueness index, expiry index, legacy row counts and the new interval index. Keep legacy columns intact. A confirmed booking stores its original local date, time, time zone, UTC interval, duration and price. A later time-zone configuration change does not shift its UTC interval.
- Seed one or two dedicated test businesses, providers and services. Set a valid IANA `timezone`, BCP 47 `locale`, and currency. Set `booking_hours` for each staged tenant allowed to take bookings. Validate hours with the business owner, including breaks and closures. Omitted weekdays are closed, times are local, and `24:00` is a supported closing time. Windows are within one day.
- Use staging-scoped `OPENAI_API_KEY` and an approved JSON-mode-compatible `OPENAI_MODEL`. Leave `BOOKING_API_URL` unset unless the destination is independently verified as a staging-only sink. Use `CHAT_ALLOWED_ORIGINS` with comma-separated exact origins for the staging demo and test websites. Browser origin filtering does not authenticate direct API traffic. Restrict ingress to approved testers or apply the staging rate limit and AI spend controls before exposing the endpoint. Keep session UUIDs, quote tokens, reference values and customer fields out of access logs and monitoring.
- Release the backend and embed together only after approval. The embed script URL must point to the verified staging host. Reload any open widget tabs because older scripts and the old backend used a different chat contract. Use HTTPS on the embedding site and service. Verify the browser posts to the staging `/chat` endpoint and that the tester's browser origin is allowed.

Example opening hours for the dedicated staged slug `booking-audit-fixture`. Replace these with verified fixture values and confirm exactly one row updates.

```sql
BEGIN;
UPDATE businesses
SET booking_hours = '{"mon":[["09:00","12:00"],["13:00","17:00"]],"tue":[["09:00","17:00"]],"sat":[["09:00","12:00"]]}'::jsonb,
    booking_currency = 'GBP',
    timezone = 'Europe/London',
    locale = 'en-GB'
WHERE slug = 'booking-audit-fixture'
RETURNING id, slug, timezone, locale, booking_currency, booking_hours;
-- Commit only after verifying the returned row. Otherwise roll back.
```

## 3. Live AI acceptance through staging

Use fictitious people and phone numbers. Record the model ID, app revision, test tenant, pass or failure, and redacted database evidence. Perform normal conversational turns alongside direct API retry and race checks.

| Scenario | Gate |
| --- | --- |
| Partial details and corrections across messages, explicit provider, free-text name and phone, and localized dates | The assistant keeps valid details, asks for ambiguity, and shows the intended provider, service, duration, local time and price. Check zero booking and client writes before confirmation. |
| Abandonment, decline, changed time, invalid time and an old token | No calendar claim. A fresh summary and confirmation are needed after changes. Check the stored booking count. |
| Closed hours, split windows, off-grid opening, ineligible provider, and an overlapping interval | The assistant offers valid choices only. Verify a second business with a different time zone and prices. |
| Confirm, repeat the same confirmation, then race two conflicting quotes through independent sessions | Success follows the commit, retries preserve one row, and only one conflicting booking wins. Verify interval and price snapshots in PostgreSQL. |
| Shared phone, unknown past booking, authorized repeat, reschedule and cancel | Shared phones do not expose history or reuse the wrong client. A valid reference scopes the operation. A successful reschedule retains the booking ID and client. Cancellation releases the slot. |
| Wrong tenant, stale reference or token, model outage, and disallowed browser origin | No cross-tenant access or false success. Invalidating edits still require confirmation. The browser cannot call from an unlisted origin. |

Review booking counts and HTTP 429/5xx rates, model timeouts and usage, database lock waits, and duplicate/overlap checks before opening staging to wider testing. Confirm the notification endpoint stayed disabled during the acceptance run.

## 4. Stop and recover

Close booking traffic if any write occurs before confirmation, a duplicate or overlap is found, a wrong appointment or tenant is affected, or database writes and replies disagree. Preserve the staging backup, revision, and redacted evidence. Prefer a forward repair with the additive schema intact. The original `2912320` app can write without explicit confirmation, so an emergency revert to it requires keeping booking traffic closed. Restore from backup only after reconciling confirmed writes made since the snapshot and obtaining authorization. Reopen only after clean acceptance checks and reconciliation.

## Operator checklist and evidence

### Calendar writer inventory

| Path | Verification |
| --- | --- |
| `POST /chat` → confirm new booking | The transaction locks the session and then the business row before entering confirmation. The handler rereads catalog and calendar under the business lock and inserts the client and booking in the same transaction as the receipt. |
| `POST /chat` → confirm reschedule | Takes the same lock in the same order. Checks that the original appointment still matches the quote and is future and active, excludes only the original booking from the overlap check, and updates that booking by business, client and ID. |
| `POST /chat` → confirm cancellation | Takes the same lock and verifies the original appointment and confirmed action. Cancellation releases an interval, so it does not need a destination availability check. |
| Chat preview, widget, demo, session cleanup | No calendar writes. The widget and demo only call the chat route. Session cleanup touches expired chat sessions. |
| Optional booking notification | Sends a post-commit request for a new booking only. Its receiver is outside this repository. Leave forwarding disabled for rollout. |
| Original staging revision and other writers | The original revision can write without this locking protocol. Hosted replicas, admin SQL, jobs, triggers and external service writers require a staging inventory. Drain or disable any nonparticipating writer before the new endpoint accepts booking traffic. |

To inspect the connected staging clone or staging database with a read-only account, run [staging-preflight.sql](db/staging-preflight.sql). It reports schema, types, indexes, grants, triggers, client application names and aggregate legacy anomalies. Review scheduled or intermittent writers in Railway separately. A quiet database connection list cannot establish that none exist. Reconcile PostgreSQL grants, ownership, role membership, and Railway service credentials with the service inventory.

### Backup and restore rehearsal

Configure two PostgreSQL client service aliases through the approved staging connection or secret store. These examples use `zyra-staging-backup` and `zyra-restore-rehearsal`. Verify their database and service identities independently. The restore target must be empty and disposable, with its own credentials and a separate database name. Use a PostgreSQL client compatible with the staging server major version. Keep files private and outside the repo.

```sh
set -eu
umask 077
backup_dir=$(mktemp -d "${TMPDIR:-/tmp}/zyra-staging-backup.XXXXXX")

psql -X -v ON_ERROR_STOP=1 -d 'service=zyra-staging-backup' -f db/staging-preflight.sql > "$backup_dir/preflight.txt"
pg_dump -Fc --file="$backup_dir/staging.dump" --dbname='service=zyra-staging-backup'
pg_restore --list "$backup_dir/staging.dump" > "$backup_dir/archive-contents.txt"
sha256sum "$backup_dir/staging.dump" > "$backup_dir/staging.dump.sha256"

pg_restore --exit-on-error --single-transaction --no-owner --no-acl \
  --dbname='service=zyra-restore-rehearsal' "$backup_dir/staging.dump"

psql -X -v ON_ERROR_STOP=1 -d 'service=zyra-restore-rehearsal' -f db/staging-preflight.sql
psql -X -v ON_ERROR_STOP=1 -d 'service=zyra-restore-rehearsal' -f db/booking-audit.sql
psql -X -v ON_ERROR_STOP=1 -d 'service=zyra-restore-rehearsal' -f db/staging-preflight.sql
```

Record the backup timestamp, source identity, checksum, archive listing and clone restore result. The logical dump covers database contents and schema. Record staging roles, grants, environment references and infrastructure configuration separately. The clone restore skips original ownership and grants, so rehearse the migration and application with equivalent staging permissions. Run clone-only smoke tests, then take a fresh staging backup after writers are drained for migration.

### Live AI execution and rollback decision

Select two fixture slugs and note the service, provider, interval duration, opening windows and a future local date per tenant. Reserve a distinct synthetic customer and unused slot for each case. Run the scenarios above through the staging embed using free-form messages such as “Could I book an assessment next Tuesday morning with Alex?” and “Actually, make that 10:30.” Supply the fixture details across several messages, then use the explicit confirmation that the assistant requests. Record the displayed summary and redact its contact details. Use separate sessions for each side of a race and wait for both quotes before submitting both confirmations. Retain reference and quote token values only in the active test session.

For every case, capture before/after evidence via `psql -X -v ON_ERROR_STOP=1 -d 'service=zyra-staging-readonly' -v audit_slug=YOUR_FIXTURE_SLUG -f db/staging-acceptance.sql`. Compare rows and counters, check no provider or client overlaps among stored intervals, and record whether a cancellation made the original slot available again. The acceptance script excludes customer contact fields and reference values. After acceptance, cancel synthetic bookings through the normal booking flow. Preserve the staged data when rolling the app back and prefer a forward fix. For a database restore, first restore to a separate target, verify it, reconcile any confirmed bookings after the backup, and obtain explicit approval for switching targets.

### Access and approval required

1. Identify the exact Railway staging project, environment, backend service, PostgreSQL service, public domain, and any workers or booking consumers. Share staging-only Railway access that can inspect these without exposing production secrets, or provide a staging service inventory and sanitized configuration and replica evidence. Supply the two fixture slugs and their intended local hours or approve dedicated synthetic fixtures.
2. Provide a staging-only read-only database connection through the approved secret store, or run the preflight SQL and provide its output privately. For rehearsal and eventual release, an authorized operator needs staging backup access, an isolated restore destination, and temporary permission to apply DDL and configure fixture hours. Credential values should stay in Railway or the approved secret store.
3. Confirm the staging OpenAI model and provision a staging-scoped OpenAI key in Railway. Grant access to the staging test endpoint and embedding origin to the acceptance tester. No credential needs to be pasted into chat.
4. After reviewing the writer inventory and rehearsal evidence, explicitly approve the staging change window, who will drain old writers, the planned staging Git push if required by Railway, migration, app rollout, and live AI acceptance. Production and main are outside the release scope.

### Completed local rehearsal

On disposable PostgreSQL 16, the preflight and acceptance SQL ran successfully. A custom-format backup restored to a separate database with matching legacy booking data. The migration succeeded twice on the restored copy. A separate rehearsal held an exclusive lock on `bookings`; the migration timed out and rolled back the earlier column addition on `businesses`. All 31 automated tests passed, with model and notification services mocked. The disposable PostgreSQL instance was removed. Railway's staging writer inventory, staging-schema rehearsal, and live AI acceptance remain pending access and release approval.

### Hosted staging preflight supplied by the operator

The Beekeeper report for `faithful-love / staging / Postgres-iCy9` shows PostgreSQL 18.7, database `railway`, and schema `public`. No migration columns or session table were present. The `zyra-test-salon` fixture uses Europe/London and en-GB and has two booked rows, with no anomalies in the reported date or time format, provider or client linkage, or catalog duration checks. These checks do not establish that legacy bookings never overlap.

The `unique_business_phone` constraint exists. With the current engine, a booking that submits a different name for an already-used phone in the same business is referred to staff without reassigning the client or writing a booking. Include this case in staging acceptance. The report shows no custom triggers or listed write grants outside the `postgres` role. Since multiple services can share that role, Railway writer inventory is still required. Rehearse the migration on PostgreSQL 18 before scheduling the hosted rollout.

### PostgreSQL 18.7 release rehearsal and fixture configuration

The operator confirmed the Railway staging canvas contains only `reliable-patience` and `Postgres-iCy9`, with no other known automated calendar writer. Beekeeper Studio is used for manual inspection. During cutover, leave Beekeeper read-only, close booking traffic, and drain the old `reliable-patience` replica before allowing the new build to write. Verify that any automatic deploy is paused or controlled before a staging push.

The rehearsal used PostgreSQL **18.7 (Debian 18.7-1.pgdg13+5)** and reconstructed the reported columns, nullability, keys, foreign-key actions, and the unique phone constraint from the Beekeeper export. The export reported the presence of defaults without their expressions, so the rehearsal used conventional sequence and timestamp defaults and the documented status and locale values. It used two synthetic legacy bookings in place of the hosted rows.

A custom-format dump restored successfully to a separate local database, and the original and restored booking rows matched. The migration ran twice on the restore. The fixture transaction succeeded once and rejected repetition. The full 31-test suite passed with mocked AI and notifications. The live staging backup, restore verification and live OpenAI cases remain pending.

For the authorized cutover, run [the synthetic fixture transaction](db/staging-fixtures.sql) only after the migration succeeds. It adds the separate `zyra-staging-booking-audit` business, `Synthetic Consultation` at USD 59.00 for 45 minutes, and `Alex Fixture`. New York hours contrast with the London fixture's hours and include a 09:07 opening and Monday lunch break. The original `zyra-test-salon` keeps its catalog and legacy bookings. Its temporary hours are written only if its original hours are still SQL NULL and its locale, timezone and GBP currency match the preflight. The original hours value was NULL before the migration. When retiring the temporary hours, verify the current JSON equals the seeded value before restoring NULL. This closes online booking for that fixture. Keep the synthetic history for audit and use the booking flow to cancel test appointments.

Start live acceptance with the second tenant because it has no legacy appointments. For a future Monday in New York, send the service, date, name and synthetic number in separate turns and ask for the earliest opening with Alex Fixture. Expect 09:07 local, USD 59.00 and 45 minutes. Verify no booking or client row appears before confirmation, and verify the UTC interval and scope afterward. Test the London fixture next, using an existing London service/provider and a time away from the legacy rows. Run the shared-phone, closed-window, race, stale-token, reschedule and cancellation cases from the acceptance table.

The next manual gate is a fresh staging-only backup with a verified restore, before any migration or deployment. Record the timestamp, PostgreSQL version, archive verification and restore outcome in the rollout record. Then obtain explicit cutover approval covering the staged push if required, old-writer drain, hosted migration, fixture configuration, deployment, and acceptance.

On PostgreSQL 18.7, a deliberate exclusive lock on `bookings` caused the migration to time out and roll back the earlier `businesses` column addition. A local HTTP smoke test against the restored schema also confirmed the New York fixture's 09:07 slot, USD price, no write before confirmation, correct 14:07–14:52 UTC interval on a winter date, and successful cancellation with both London bookings preserved. This smoke test used mocked AI. The disposable server was removed.

### Hosted backup and cutover status

On 15 December 2026, the operator reported a successful staging-only dump and restore from `Postgres-iCy9` into a separate local PostgreSQL 18 database. The archive is `zyra-staging-20261215-212408.dump`. Restored and live staging counts matched for all six tables: 1 business, 1 client, 2 bookings, 2 providers, 3 services, and 5 provider-service assignments. The operator reported no visible restore errors. This completes the row-count backup and restore gate.

The cutover is pending access from the execution workspace. The Mac tunnel on port 52654 refused workspace loopback connections. The workspace HTTP proxy returned 403 while opening the staging hostname, and no staging Railway or PostgreSQL connection was configured in the workspace. With an authorized staging operator, first close booking traffic, drain the old backend, and control pending automatic deployments. Recheck the staging database identity and counts before migration. If staging contains any writes since the archive was made, refresh and verify the backup after the writer is drained. Then apply the approved migration and fixture transaction before activating the updated backend.

### Hosted cutover progress

The operator removed staging deployment `0e2f9ba7` (commit `2912320`) and verified `reliable-patience` offline. The staging drain query returned zero other client sessions, zero prepared transactions, and counts matching the verified backup. After applying the migration, the operator verified the two business columns, seven booking columns, valid interval constraint, four valid indexes, empty session table and matching legacy row counts. The fixture transaction committed. Beekeeper showed both synthetic businesses with their expected time zones, currencies and configured hours. Backend publication and live acceptance are pending.

## Audit closeout checklist

- [x] Staging backup restored with all six legacy table counts matching.
- [x] Staging writer drained, migration verified, and synthetic fixtures configured.
- [x] `ff09891` active on staging and full 33-test automated suite passed against local PostgreSQL 18.7.
- [x] Live staging checks passed for quote-only behavior, quote expiry, confirmation, written-date overlap, reschedule on the same row, cancellation, and slot release.
- [x] Closeout candidate passed all 36 automated tests against local PostgreSQL 18.7.
- [x] Publish the approved closeout commit to `staging` and verify Railway activates the exact revision. No additional migration applies.
- [x] In the New York fixture, request a quote with “New York time” and verify that the time-zone wording stays out of Notes. Include an explicit appointment instruction in another quote and verify it is retained. Leave both unconfirmed.
- [x] Verify alternative spacing with a synthetic conflict. Keep the earliest available slot and verify that displayed alternatives are at least 15 minutes apart. No alternatives were confirmed.
- [ ] Confirm remaining operational controls before public launch, including request limits, model spend controls, verified database TLS, and a fresh backup and legacy data review for the intended environment. Any production access or release requires separate authorization.

- [x] Cancel the temporary staging booking used for the spacing test and verify the stored status and slot release. The tenant-scoped Beekeeper query returned `true | 1 | 1 | 0 | 0` for fixture, matching rows, cancelled row, active overlaps and active legacy rows.

### Mandatory public-release security gates

- [ ] Verify request rate limits and enforce model spend caps at the public ingress.
- [ ] Verify the database server identity with TLS and the expected trust configuration.
- [ ] Perform separately authorized production data and membership preflight. Reconcile legacy bookings, ambiguous customer records and UTC interval snapshots where required.
- [ ] Inventory all calendar writers and verify they use the same transaction and availability rules.
- [ ] Keep session credentials and booking references out of logs, transcripts, notification payloads and screenshots. Verify retention and revocation.
- [ ] Before enabling the owner dashboard, verify trusted owner provisioning, tenant scope, revocation, expiry cleanup, and denial of unauthorized reads.


### Owner pilot evidence and launch decision

- [x] Staging owner schema, synthetic memberships and opt-in deployment verified for `79eb5f2`.
- [x] Live internal regression passed at 18:11 on 19 December 2026. It verified anonymous and cross-site denial, owner/staff sign-in, cookie flags, one-time code rejection, business isolation, provider and calendar accuracy, owner-only contact permissions, and logout invalidation.
- [ ] Configure and verify the trusted PostgreSQL CA and hostname. The live pilot used encrypted private PostgreSQL transport, and certificate verification remains pending.
- [x] Verified the synthetic staging calendar edit controls. Owner authorization under the business lock, transactional audit records, stale previews, and chat-versus-owner contention passed automated tests and live staging acceptance.

The read-only synthetic pilot acceptance is complete. All unchecked mandatory public-release gates above remain open.


### Owner edits release checklist

- [x] Owner-only confirmation and an atomic audit record passed the local 42-test suite, including a competing chat booking and audit-insert rollback.
- [x] Mobile Chromium verified review, explicit confirmation and calendar refresh with mocked responses.
- [x] Verified Railway staging revision `238e0d8` active with the edit flag unset.
- [x] Applied the additive staging owner edit migration at 18:52. The guarded command verified two tables and three valid indexes, with edits disabled.
- [x] Live owner edits acceptance passed at 19:23 on 19 December 2026 on staging revision `7f0cc24`. All four groups passed, including fixture and credential cleanup.

Public release remains gated on the mandatory controls above, including database certificate verification.


### Managed owner sign-in checklist

- [x] Local tests verify signed ID tokens, PKCE S256, nonce, state, one-time callback use and explicit issuer/subject membership.
- [ ] Select and configure the organisation identity provider on staging. Verify the exact issuer, callback origin and client settings.
- [ ] Apply the managed identity migration and link only synthetic accounts by verified issuer and subject.
- [ ] Run live staging checks for sign-in, tenant access, staff permissions, logout and unlink revocation. Verify the pilot login-code policy for the managed environment.
- [ ] Verify production launch requirements independently. In particular, PostgreSQL certificate and hostname verification remain mandatory and open.
