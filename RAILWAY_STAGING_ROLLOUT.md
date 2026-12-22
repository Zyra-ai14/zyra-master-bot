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
- [x] Select Amazon Cognito Essentials in London for the staging proof of fit.
- [ ] Confirm AWS account and costs, provision the [Cognito staging pilot](COGNITO_STAGING_PILOT.md), and verify live discovery, exact issuer, callback origin and client settings.
- [ ] Apply the managed identity migration and link only synthetic accounts by verified issuer and subject.
- [ ] Run live staging checks for invitation redemption, mandatory TOTP, operator recovery, tenant access, staff permissions, logout and unlink revocation. Confirm pilot login codes stay disabled.
- [ ] Verify production launch requirements independently. In particular, PostgreSQL certificate and hostname verification remain mandatory and open.

### Approved staging tenant quota pilot

The operator approved the additive tenant quota migration and the grant on its new table to the existing restricted runtime role. Initial values are `CHAT_REQUESTS_PER_MINUTE=60`, `CHAT_MODEL_CALLS_PER_UTC_DAY=500`, and `CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY=100`. All three are runtime settings. Keep the tester gate, strict TLS, dedicated login and existing feature flags unchanged. Leave the public-launch profile off in staging.

Ship schema first. Verify the shared counter table and restricted role, create only the tenant counter table, and grant SELECT, INSERT, UPDATE and DELETE on that one table in the same transaction. The migration requires no writes to booking data and no database restart. If startup or acceptance fails, restore the previous approved tester-gated source and its original quota-variable state with strict TLS and the restricted login retained. Leave the additive table in place during rollback.

Hosted test order: verify deployed flags and gate; run controlled synthetic concurrent requests; confirm a saturated tenant does not consume a shared reservation and another synthetic tenant remains eligible; verify an existing quote can still confirm after model budget exhaustion. Use a coordinated tester window for any shared-counter saturation and restore only test-owned state. Preserve existing counters and never erase real usage. Hosted activation and acceptance remain pending.

### PostgreSQL server identity and chat admission rollout

Local verification passed all 49 tests on disposable PostgreSQL 18.7 with mocked model calls. A separate real PostgreSQL TLS rehearsal accepted a trusted matching certificate and rejected both a wrong hostname and an untrusted certificate. Admission tests exercised competing pools, a quota-store outage, exhausted request and model limits, and confirmed that the model ceiling does not block a valid confirmation while request capacity remains.

**Verify the Railway certificate separately.** Obtain the trusted CA or chain and certificate-matching database hostname from the staging database operator or Railway's documented configuration. Use the current private staging database target. A certificate inspected from an unverified connection is insufficient as a trust source. If the certificate does not cover the private hostname, leave this gate open until the database has a trusted certificate for the intended endpoint. Never substitute encrypted-only transport for the launch check.

Set `DATABASE_SSL=verify-full` in the staging backend only after the connection settings are ready. If the provider's root is private, supply its trusted PEM chain in `DATABASE_SSL_CA`. Otherwise Node uses its normal root trust store. Keep the verified hostname in the authority portion of `DATABASE_URL` and remove host, port, and TLS query overrides. The backend must establish a verified connection before listening in this mode. For a read-only check before enabling the setting on the service, run from the reviewed application checkout in the private staging environment with the trusted CA already available and the staging database target verified.

```sh
DATABASE_SSL=verify-full node --input-type=module <<'JS'
import pg from "pg";
import { databaseConnectionOptions } from "./database-connection.js";

const pool = new pg.Pool({ ...databaseConnectionOptions(process.env), connectionTimeoutMillis: 5000 });
try {
  const { rows: [transport] } = await pool.query(
    "SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
  );
  if (!transport?.ssl) throw new Error("TLS required");
  console.log("PASS: verified PostgreSQL TLS " + transport.version);
} catch (error) {
  console.error("FAIL: PostgreSQL TLS check", /^[A-Z0-9_]+$/.test(error?.code ?? "") ? error.code : "verification_failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
JS
```

For chat admission, take the staging backup and apply [the additive counter migration](db/chat-admission.sql) before setting the flags. Set both `CHAT_REQUESTS_PER_MINUTE` and `CHAT_MODEL_CALLS_PER_UTC_DAY` to positive limits chosen for staging. Use the same values on all replicas. Requests share a fixed UTC-minute window. Model calls share a UTC-day window. A reservation is charged before a provider call and remains charged if the call fails, so outages do not permit unmetered retry bursts. While enabled, the model payload has a 16 KiB serialized input bound and a 384 completion-token ceiling. Verify the configured model supports the completion-token setting. These controls bound chat model usage for this database. Provider-level limits and public ingress enforcement remain mandatory for launch.

The shared caps apply across all businesses in the same deployment, so one busy tenant can consume shared capacity. Validate synthetic chat across both staging businesses, rejection under deliberately low limits, and calendar and owner API availability. Confirm Cloud or Railway ingress limits before using a public business. The counter table stores only the window, counter type, and count. It stores no customer identifiers.

For staging rollback, remove both admission variables together and leave the additive table in place. If TLS validation blocks startup, restore the prior staging service configuration only for the isolated pilot and keep verified TLS marked as outstanding. Document which settings were active during each live check.

The repository inventory found chat confirmations and owner confirmations as the two application calendar writers, both calling `commitBookingChange`. The function locks the business and rechecks current availability before writes. Hosting jobs, manual SQL and any external writable integrations still require inventory before public launch.

### Operator verification on the deployed staging backend

Use Railway's SSH action for `faithful-love / staging / reliable-patience`. The [read-only probe](scripts/staging-postgres-tls-check.js) authenticates only after verified TLS, requires the exact private Postgres-iCy9 target and prints only TLS status or a sanitized error code. It can be pasted into the deployed backend as a Node ESM heredoc from the application working directory, without deploying the script. Use the existing Node installation path if it is missing from PATH. The probe accepts the already-configured trusted `STAGING_DATABASE_CA` or `DATABASE_SSL_CA`, otherwise it uses Node's normal trust store. It strips database URL query overrides for the probe only. If verification succeeds, clean up any such overrides before enabling the runtime setting. If the provider CA is unavailable or the private hostname does not match, obtain the CA or matching private certificate from the database operator. The server's presented leaf certificate is not a trust source.

The staging operator ran the strict Railway SSH probe against private Postgres-iCy9. Node returned `SELF_SIGNED_CERT_IN_CHAIN` before establishing a verified database session. The trusted CA chain and private hostname coverage remain unverified. Obtain the trust anchor through the authenticated database operator or provider channel before retrying.

On 19 December 2026 at 22:32, the operator submitted a Railway support request for the trusted PostgreSQL CA chain, private hostname certificate coverage and the recommended strict TLS configuration. Status is Awaiting Railway Response.

Railway’s automated response reported that the default PostgreSQL service does not provide a downloadable trusted CA chain, recommended a custom PostgreSQL image for full certificate and hostname verification, and stated that private network traffic is encrypted with WireGuard. The operator requested human confirmation at 22:35 on 19 December 2026. Status is Awaiting Railway Response. WireGuard transport encryption does not establish verified PostgreSQL server identity for Zyra. No infrastructure changes or database migration were authorized. Keep the verified TLS gate open while confirming the least disruptive supported option with Railway.

At approximately 12:13 UK time on 20 December 2026, the operator checked both support cases. Neither had a human response. The Railway case remains open for the staging PostgreSQL trust chain, private hostname and supported rotation procedure. The AWS case remains open for Cognito Essentials eligibility in London under the existing project-based Free plan. Keep Cognito provisioning and the verified PostgreSQL TLS gate pending.

Railway’s public SSL Postgres template source documents a volume-local public `root.crt` and a server certificate covering the private Railway domain in the current image. This establishes a candidate path for the existing database. The deployed image, effective paths, CA and SAN still need to be checked in the authenticated staging database container. [Railway Postgres SSL image](https://github.com/railwayapp-templates/postgres-ssl#certificates)

Use Railway SSH for `faithful-love / staging / Postgres-iCy9`. The following checks the running PostgreSQL configuration over the local Unix socket, then checks public certificate metadata. If the existing socket access or certificate reads fail, stop and record the error. Do not change authentication, permissions, services or certificates.

```bash
(
  set -eu
  if [ "${RAILWAY_PROJECT_NAME:-}" != faithful-love ] ||
     [ "${RAILWAY_ENVIRONMENT_NAME:-}" != staging ] ||
     [ "${RAILWAY_SERVICE_NAME:-}" != Postgres-iCy9 ] ||
     [ "${RAILWAY_PRIVATE_DOMAIN:-}" != postgres-icy9.railway.internal ]; then
    echo 'Stopped: wrong Railway service or private hostname.' >&2
    exit 1
  fi

  host=postgres-icy9.railway.internal
  if ! settings=$(PGCONNECT_TIMEOUT=5 psql -X -w -h /var/run/postgresql \
    -p 5432 -U "${POSTGRES_USER:-postgres}" -d railway \
    -At -F '|' -v ON_ERROR_STOP=1 -c "
      SELECT current_setting('ssl'), current_setting('data_directory'),
             current_setting('ssl_cert_file'), current_setting('ssl_ca_file')
    " 2>/dev/null); then
    echo 'Stopped: PostgreSQL local socket inspection failed.' >&2
    exit 1
  fi
  IFS='|' read -r ssl data_dir cert_path client_ca <<< "$settings"
  if [ "$ssl" != on ] || [ -z "$data_dir" ] || [ -z "$cert_path" ]; then
    echo 'Stopped: active PostgreSQL TLS configuration is incomplete.' >&2
    exit 1
  fi
  case "$cert_path" in /*) ;; *) cert_path="$data_dir/$cert_path" ;; esac
  ca_path="$(dirname -- "$cert_path")/root.crt"

  printf 'SSL: %s\nServer cert: %s\nClient CA setting: %s\nCandidate server CA: %s\n' \
    "$ssl" "$cert_path" "${client_ca:-unset}" "$ca_path"
  leaf=$(openssl x509 -in "$cert_path" -noout -subject -issuer -dates -ext subjectAltName)
  printf '%s\n' "$leaf"
  if ! printf '%s\n' "$leaf" | grep -q 'DNS:'; then
    echo 'Stopped: server certificate has no DNS subject alternative name.' >&2
    exit 1
  fi
  ca=$(openssl x509 -in "$ca_path" -noout -subject -issuer -dates \
    -fingerprint -sha256 -ext basicConstraints)
  printf '%s\n' "$ca"
  if ! printf '%s\n' "$ca" | grep -q 'CA:TRUE'; then
    echo 'Stopped: root.crt is not marked as a CA.' >&2
    exit 1
  fi
  openssl verify -no-CAfile -no-CApath -no-CAstore -trusted "$ca_path" \
    -purpose sslserver -verify_hostname "$host" "$cert_path"
  echo 'PASS: staging certificate files verify for postgres-icy9.railway.internal.'
)
```

The server-side `ssl_ca_file` setting controls validation of client certificates. Use the image-documented CA only after confirming provenance and successful verification against the active certificate. Obtain only its public PEM from the authenticated container and match the SHA-256 fingerprint before using it as a process-scoped CA for the existing backend SSH probe. The live probe remains mandatory because the certificate on disk may differ from the one the running server presents. If the private hostname is absent, or the CA is missing or untrusted, leave the gate open. Confirm the supported CA rotation procedure before persisting any runtime configuration. Never export private keys or bootstrap trust from the certificate presented by an unverified network connection.


### Staging PostgreSQL certificate inspection evidence

At 12:24 UK time on 20 December 2026, the operator reported a successful authenticated inspection over Railway SSH on `faithful-love / staging / Postgres-iCy9`. PostgreSQL reported SSL on. The configured server certificate was `/var/lib/postgresql/data/certs/server.crt`. The server certificate contained DNS SANs `localhost` and `postgres-icy9.railway.internal`. The adjacent `root.crt` had `CA:TRUE`, and OpenSSL verified the server certificate for the private hostname against that CA.

CA SHA-256 fingerprint

```text
C0:3D:0B:ED:EF:73:8D:11:DA:86:69:1F:5D:3F:59:8E:AF:20:EB:FE:08:69:76:66:45:02:76:52:41:25:F8:72
```

The reported pass covers the certificate files on disk. Retrieve the single public CA certificate over authenticated database SSH, check the fingerprint again on the backend, and use it only for the one-off strict read-only probe against the private endpoint. The probe must verify the peer chain and hostname before PostgreSQL authentication. Keep migration and deployment blocked pending the live backend PASS. No infrastructure change was made.

### Public launch startup checks

The local `ZYRA_PUBLIC_LAUNCH=true` profile fails startup if strict database TLS, a restricted database runtime, both chat ceilings, or an exact HTTPS browser-origin allowlist are missing. It rejects simulation and requires managed owner sign-in with bootstrap codes disabled when the owner dashboard is enabled. This is an application startup check for the future approved public release. Do not enable it on the restricted Railway staging pilot. It does not establish edge enforcement, provider account limits, customer privacy, messaging delivery or billing acceptance. No hosted flag was changed. The full local suite passed 70 tests on disposable PostgreSQL 18.7. A separate database exercise accepted the restricted login and rejected an owner and a role with schema creation rights.

### Public ingress and provider spend acceptance

Before public release, verify the chosen edge limit for `POST /chat` ahead of JSON parsing and database access. Confirm the public Railway origin cannot bypass the edge policy. If the origin remains directly reachable, configure equivalent enforcement there before closing the gate. Check the widget on each allowed site, shared-network traffic, spoofed forwarding headers, and the expected bounded 429 response using synthetic requests. Browser origin configuration is separate from request limiting. The application enforces its shared admission budget on direct chat POSTs before JSON parsing when enabled. It bounds outstanding admission checks per replica and also counts malformed POSTs that pass the origin check. Browser preflights consume no admission slots. This is a backstop for direct-origin handling. Edge capacity and protection of the database admission path remain part of live acceptance.

Verify the OpenAI key is scoped to the staging project before testing. In that project, record the configured model, permitted models, request/token rates and project budget. Treat budget alerts as notifications unless the provider explicitly enforces a cutoff. The application reserves each model call in the database and caps the serialized payload and completion tokens. Estimate the maximum model cost using the provider's prices and tokenization for the selected model, with a margin for prompt overhead. Set the application quota from the approved spending envelope and account for any other callers sharing the provider project. Confirm quota exhaustion in a synthetic staging rehearsal, including that a previously quoted confirmation still succeeds while chat request capacity remains. Do not record or rotate the key as part of reviewing the settings.

Local follow-up added a per-tenant UTC-day model ceiling. The tenant is the business row resolved by booking chat. The tenant and shared reservations commit together before a model call. A denied or failed tenant reservation rolls back its shared charge. Deterministic confirmations continue without a model call. Before an approved hosted rollout, apply `db/chat-tenant-model-admission.sql`, reapply `db/runtime-role-grants.sql` to grant the existing restricted role access, and set `CHAT_MODEL_CALLS_PER_TENANT_PER_UTC_DAY` together with the existing shared ceilings. The public-launch profile requires the tenant ceiling to be below the shared model ceiling. The pre-parse request limiter still shares a global budget, and the model ceilings do not promise a minimum allocation per tenant. Provider account limits and direct-origin enforcement are separate gates.

The application and quota pools now handle idle PostgreSQL connection loss and emit a sanitized diagnostic. A disposable PostgreSQL test terminated an idle connection and verified the pool served the next query through a replacement connection. The full local suite passed 72 tests, including competing tenant reservations, scoped model denial, confirmation after quota exhaustion, and rollback on counter failure. A separate non-owner runtime check verified tenant reservation and expiry cleanup. The production dependency audit returned zero known vulnerabilities. The new migration, variable and code changes are local. The accepted staging deployment and production remain unchanged.

Local HTTP privacy regression passed in the full 50-test PostgreSQL 18.7 suite. Malformed and oversized payloads return bounded, uncacheable errors without reflecting submitted data. Chat reflects only allowed origins when an allowlist is configured. Owner parser errors keep the owner page's security headers. Hosted edge logs, retention, direct-origin protections, and provider spend settings remain separate launch gates.

The full suite increased from 50 to 51 passing tests on disposable PostgreSQL 18.7. Direct chat POSTs hit the configured shared limit before body parsing, and a per-replica ceiling bounds outstanding admission checks. Cross-site owner writes are rejected before parsing. The database-backed quota test still passed across separate pools, including valid confirmation after the model quota was exhausted. Live edge, spend and database identity gates remain open.

### Calendar export and change history acceptance

- [x] Disposable PostgreSQL regression verified owner export, date and provider filters, optional cancelled rows, legacy intervals, formula neutralization, and denial to staff, unauthenticated users and other tenants.
- [x] Disposable PostgreSQL regression verified audit history order and its limited response fields, plus staff, anonymous and cross-tenant denial. Calendar reads recheck live session and membership in the same query as data retrieval.
- [ ] Verify CSV download and change history with synthetic staging accounts after an approved deployment. Confirm the private-data policy covers downloaded calendar files. No new database migration is required for these two features.

### Provider availability and customer access rollout

The [provider availability migration](db/provider-availability.sql) adds inherited provider schedule defaults, owner-only customer-access defaults, and tenant-constrained provider grants. It does not rewrite booking rows. Leave `PROVIDER_SCHEDULES_ENABLED` unset during migration and backend rollout. The startup schema check keeps provider tools disabled if any required object is unavailable.

- [x] All 55 automated tests passed on disposable PostgreSQL 18.7. Verification included legacy schema compatibility, cross-tenant and cross-provider denial, grant revocation, contact/search separation, pending and immediate leave, approval conflict recovery, recurring windows, inherited hours, local clock boundaries, and simultaneous chat confirmation and schedule changes across separate pools. A stale owner reschedule preview was rejected after a provider block was applied.
- [x] Mocked Chromium at 390 px verified provider hours editing, owner-only approval and permissions controls, conflict links, and the inclusive-to-exclusive holiday date conversion.
- [ ] Review and approve the staging rollout. Drain any writers running revisions without provider availability enforcement before accepting approved overrides. Back up the staging database, apply the migration, deploy the reviewed backend, and verify all booking writers before enabling provider tools.
- [ ] Use two synthetic tenants, two provider-linked staff accounts and an owner to verify grant boundaries, customer permissions, mobile editing, conflicts and owner approval. Verify chat and owner booking confirmations against the active schedule and replay one stale quote. Keep the provider dashboard's schedule permission grants separate from booking mutation privileges.
- [ ] For rollback, disable provider tools first. The existing schedule rules remain enforced by compatible booking code. Before reverting to a revision that predates schedule enforcement, reconcile active overrides and future bookings under an explicit staging rollback decision. Keep the additive schema unless separately authorized to remove it.

The existing PostgreSQL certificate, public ingress, provider spend and live Cognito gates remain open. No hosted migration, provisioning or deployment was part of this implementation.

#### Approved staging cutover and recovery

The operator approved the additive migration and a staging-only deployment. This does not authorize a TLS exception. The last hosted strict probe returned `SELF_SIGNED_CERT_IN_CHAIN`; trust and hostname coverage are still awaiting Railway confirmation. No authenticated Railway access is available in the development workspace. The remote `staging` branch was observed at `7f0cc24` before cutover preparation. Verify the active Railway deployment independently before any write.

1. In `faithful-love / staging / reliable-patience`, rerun the strict read-only SSH probe after obtaining the trusted certificate chain and certificate-matching private hostname for `Postgres-iCy9`. Record only the PASS line or sanitized failure. Confirm `DATABASE_URL` references that staging service and the backend points to the staging branch. Keep provider tools disabled.
2. Run [the read-only provider preflight](db/staging-provider-preflight.sql) through the verified connection. Expect `railway`, `public`, TLS, both expected synthetic fixtures, the owner schema, and the provider migration absent. Record the current deployment ID and Git revision for recovery. Drain known app writers before the migration and repeat the preflight, expecting zero other client sessions and zero prepared transactions. Resolve unexpected sessions, partial schema or identity mismatches before attempting DDL.
3. Through a client that enforces the same CA and hostname, create a fresh staging-only custom-format backup, then restore to a separate disposable PostgreSQL instance. Compare the six core table counts and owner accounts, memberships and audit counts, and verify fixture booking states. Keep the dump private. The earlier booking-engine backup predates this cutover. If the backend service is the only available SSH entry, keep or use a verified maintenance execution path before taking it offline.
4. Apply [the provider migration](db/provider-availability.sql) once with the old writers drained. The migration adds three columns, one unique constraint and one grants table in a transaction. It contains no destructive statement or booking-row write. The provider constraint builds an index and DDL can take table locks. Lock and statement timeouts bound waits. On failure, roll back, check the catalog, and preserve the original revision until the blocker is resolved. Do not rerun against partial schema.
5. Deploy the reviewed staging release revision with `PROVIDER_SCHEDULES_ENABLED` unset. Verify normal chat and owner reads against the old fixtures and verify new provider rows inherit hours, memberships have both customer grants false, and the grants table is empty. Keep other pending features, infrastructure flags and AWS settings at their established values. Enable provider tools only after the schema and compatible booking writers are verified.
6. Run the synthetic acceptance matrix. Verify default owner access and tenant-wide control. Grant one staff member one provider, then verify mobile editing, recurring split hours, boundaries, blocked time, leave pending and approval, grant revocation and direct API denial for another provider and another business. Verify search-only, contact-only, default denial and revocation. Test the London and New York fixtures, local-date and UTC conversion, and an ambiguous local time. Create a disposable appointment, attempt a conflicting change, and verify the row is preserved. Resolve explicitly and retry. Race a pending booking confirmation and availability change across separate sessions, and test an owner reschedule preview invalidated by a newly approved block. Exercise the previous booking and calendar regression cases with the same verified staging target.
7. Cancel only the acceptance bookings through the shared booking flow. Remove temporary schedule overrides and grants, revoke temporary sessions and login codes, and remove test-only accounts and memberships. Verify the fixture baselines and report any intentionally retained cancellation or audit history. Never delete unrelated rows to get matching counts.

Before schedules are edited, the preferred recovery is to turn off provider tools and return to the recorded staging backend with the additive schema intact. After an override exists, keep a backend revision that still enforces provider availability while disabling edits. Reverting to an older writer could reopen blocked slots. Reconcile overrides and intervening bookings before approving such a revert. Restore a backup only after confirming the target and handling writes made after the backup. First rehearse any restoration in a separate disposable database.

Cutover rehearsal passed all 56 tests on disposable PostgreSQL 18.7. The migration test verified row equality for synthetic bookings, clients, providers and memberships, the inheritance and permission defaults, complete rollback after a deliberately injected late DDL conflict, and preservation of the applied schema on a rejected repeat. The mocked mobile Chromium smoke check passed again. Hosted preflight, backup, migration, deployment, acceptance and cleanup have not run.

### Front desk knowledge pilot

- [x] Local PostgreSQL 18.7 regression passed all 57 tests. Mocked mobile Chromium verified owner FAQ editing, public contact publishing and exclusion of a staff-only business from the settings picker.
- [ ] Treat [the front desk migration](db/front-desk-knowledge.sql) as a separate additive change. Apply only with staging migration approval and verified PostgreSQL TLS. Existing provider-availability cutover evidence and recovery steps remain unchanged.
- [ ] Set `FRONT_DESK_KNOWLEDGE_ENABLED=true` in staging only after verifying the table exists and the owner dashboard is available. Publish different synthetic FAQs and contacts for the two synthetic tenants. Confirm each sees its own answers, that unknown enquiries and explicit handover show the intended fallback, and that staff cannot edit unless a future permission policy explicitly enables it.
- [ ] Verify opening hours and service questions, a pending quote interrupted by an FAQ, and booking confirmation in the demo and embedded widget. Confirm the enquiry does not create a client, booking or outbound message. Unpublish synthetic answers after testing. To roll back, unset the feature flag and retain the additive table.

This pilot did not change the pending Railway TLS, Cognito, ingress or provider spend gates.

### Business setup and communication preference pilots

- [ ] Separately review and approve [business onboarding](db/business-onboarding.sql) and [communication preferences](db/communication-preferences.sql) migrations. Apply following the verified TLS and backup process. The provider availability and front desk prerequisites must already be deployed and verified. Existing businesses remain active by default.
- [ ] Rehearse owner entitlement, private draft, saved settings, catalogue and provider eligibility, published contact and FAQ, preview and explicit synthetic activation through the shared deployment. Enable `BUSINESS_ONBOARDING_ENABLED=true` only on the reviewed staging backend alongside the provider and front desk features. Allocate one test setup slot to a verified synthetic owner account through the controlled internal operator workflow. Check the slot is consumed once and remove test credentials after acceptance. Keep synthetic draft/public data isolated from customer traffic.
- [ ] Enable `COMMUNICATION_PREFERENCES_ENABLED=true` for synthetic acceptance only. Verify current preferences, customer and tenant isolation, separate appointment and marketing purposes, evidence requirements, opt-out, and reminder preview. Verify no outbound provider or worker is configured by this migration. Document lawful basis, verified destination controls, address-wide suppression, retention and erasure before any delivery approval.
- [ ] To disable these dashboard pilots, unset their flags and leave the additive schema in place. Unsetting onboarding does not change the existing activation state. Before reverting to code predating the draft privacy guard, isolate unactivated draft records from old booking writers. Preserve communication evidence and apply the separately approved retention policy.

Hosted certificates, ingress, provider spend, Cognito and earlier pilot acceptance remain open. Nothing in these pilots authorizes hosted migration, production access or paid messaging.

### Communications simulation rollout

- [x] Passed the 63-test disposable PostgreSQL 18.7 suite. Mocked mobile Chromium verified per-business communication settings, campaign queue confirmation and widget reopen focus.
- [ ] Review and separately approve [the communication engine migration](db/communication-engine.sql) after the verified TLS and staging backup gates. It depends on communication preferences. Its triggers add durable outbox writes to booking transactions, so rehearse lock timing and verify existing booked, cancelled and rescheduled flows before enabling any business rule.
- [ ] Keep `COMMUNICATION_SIMULATION_ENABLED` unset until hosted authorization. With verified staging only, enable the preference tools and simulation, then use synthetic bookings, synthetic destination preferences and a capped synthetic audience to verify lifecycle scheduling, opt-out, retries, history and expiration. Disable synthetic rules after acceptance and verify no test jobs remain queued. Do not connect a provider or issue credentials.
- [ ] For rollback, disable the affected business rules to obsolete queued jobs, then stop the simulation flag. Unsetting the flag alone stops simulated processing but does not disable booking triggers for previously enabled rules. Preserve queue history and consent evidence per the chosen policy. Migration reversal requires explicit approval because it affects recorded delivery evidence.

Existing PostgreSQL certificate, public ingress, spending, and managed identity gates remain open. This work did not migrate hosted data or authorize real messages.

### Appointment attendance and completion pilot

- [ ] Review and separately approve [the attendance migration](db/appointment-attendance.sql) after the provider grant and communication outbox schemas exist. It leaves booking statuses in place and obsoletes older queued post-service jobs that lack attendance evidence. Pause simulation before applying it. Verify opt-in rules after migration and keep no-show communication off unless explicitly configured for synthetic tests.
- [ ] Set `APPOINTMENT_ATTENDANCE_ENABLED=true` on the staging backend only after schema verification. Grant attendance to one synthetic provider for one provider record. Verify access denial for other providers and tenants, the mobile controls, valid transitions, stale submissions, audit history, and that existing booking and cancellation flows remain intact.
- [ ] Verify completion-triggered and no-show simulations with consent and suppression cases. Compare pending reminder states before and after arrival, cancellation and completion. Verify an untouched past appointment never generates a post-service message.
- [ ] To pause, disable attendance editing and simulation and preserve attendance state, audit records and delivery history. Do not roll back to a worker that schedules post-service messages from elapsed time alone. Review terminal-state corrections or migration reversal separately.

PostgreSQL TLS, Cognito, ingress and provider spend gates remain open. This pilot uses only simulated messaging.

### Product experience acceptance

- [ ] After an approved staging deployment, verify the overview against known appointments on both business time zones and test owner, staff and cross-tenant reads. Check empty data, expired sessions, tenant switching, and navigation to the correct business-local calendar day.
- [ ] Review contrast, keyboard focus, layout and long labels on hosted desktop and mobile views. Confirm the embedded widget displays the correct tenant name and configured accent, and that FAQ, service, hours and booking confirmation paths remain intact.
- [ ] Privacy review the activity metric and verify hosted load on larger tenant fixtures before public release. This increment requires no database migration and does not change hosted infrastructure or real messaging gates.

### Commercial pilot gate review

- [ ] Resolve all applicable launch-critical findings in the [functional and commercial readiness audit](PRODUCT_READINESS_AUDIT.md) before a paying-customer rollout. Document the supported languages, markets, contact/referral expectations and whether live customer messaging is in scope.
- [ ] On the reviewed staging candidate, verify how-to enquiries cannot propose cancellation, conflicting times or dates require clarification, reference-based repeat/reschedule preserve privacy, and the configured model does not receive raw phone-like spans.
- [ ] Assign owners for tenant provisioning, post-activation configuration, identity recovery, support, data retention and rollback. Verify widget integration and public limits for the intended tenant cohort. Keep existing hosted TLS, MFA, ingress, spend and messaging authorization gates open until independently satisfied.

### Paid pilot commercial gates

- [ ] Approve and verify one live channel for customer communication and retention before taking payment. Approve provider, costs, consent, suppression, sender setup, security, and actual delivery acceptance separately.
- [ ] Approve and rehearse professional subscription collection and account management before charging clients. An operator-assisted payment and support process is acceptable. See [commercial plan and synthetic rehearsal](COMMERCIAL_LAUNCH_PLAN.md).
- [ ] Review the [human follow-up migration](db/human-follow-up.sql) after verified TLS and staging backup. Enable `HUMAN_FOLLOW_UP_ENABLED` only for the approved staging rehearsal, and enable intake separately per synthetic business. Review consent wording, expiry and human ownership before launch. Closing deletes the email and summary. Disable intake first and preserve or expire staged metadata according to policy.
- [ ] Rehearse safe additive post-activation updates and document the operator path for changes that can affect existing bookings. Keep hosted TLS, Cognito, ingress, spending and delivery gates open.

## Accumulated staging release after verified PostgreSQL TLS

### Hosted evidence and remaining gate

- [x] At 12:30 UK time on 20 December 2026, the operator reported the exact result `PASS: live staging PostgreSQL chain and hostname verified (TLSv1.3).` The authenticated public CA fingerprint is recorded above. The read-only backend probe verified the existing private Postgres-iCy9 endpoint from reliable-patience.
- [ ] Stage permanent application configuration and repeat verification after the reviewed deployment. The one-off probe did not change Railway variables, restart the app or validate the deployed application pool. Production verification remains separate and open.

### Actual staging backup rehearsal

- [x] At 14:20 UK time on 20 December 2026, the operator reported that the actual staging archive restored to disposable PostgreSQL 18.7 on their Mac. The original archive stayed private. Its SHA-256 matched `82d60cbbb2b7a6121905d3a22ba93e4e175e5f56288555f2194f3ced8f44f3ee`. All eight SQL file checksums matched candidate `55cc0febe3e95d9eb990003801579978e29aa7ed`.
- [x] Restored counts were 2 businesses, 4 clients, 5 bookings, 3 providers, 4 services and 6 provider-service relationships. The runner reached `PASS: disposable restore and ordered migration rehearsal completed.` This required all eight migration markers to be absent before migration, all files to run successfully, existing booking and client fingerprints to match afterwards, and no invalid or unready indexes. The communication jobs query returned zero rows. The snapshot did not exercise the attendance migration against an existing communication queue.
- [x] Confirmed pending on the restored snapshot, in order: `chat-admission`, `provider-availability`, `front-desk-knowledge`, `business-onboarding`, `communication-preferences`, `communication-engine`, `appointment-attendance`, `human-follow-up`. Keep `owner-managed-identity` out of this cutover. The exact live list remains subject to a fresh read-only catalog check.
- [ ] Before hosted writes, reconfirm the active staging SHA/deployment ID, target and private TLS probe. Check the live migration inventory against the snapshot. Verify DDL privileges and runtime role access separately because the rehearsal used `--no-owner --no-privileges`. Record the previous flags and a schema-compatible strict-TLS rollback SHA or agree to keep staging offline if rollback is required.
- [ ] Obtain cutover approval and a maintenance window. Pause automatic deployment, close ingress, drain writers and verify zero other client/writer sessions and prepared transactions. Reconfirm live markers and take and verify the final post-drain recovery backup before the first migration. Stage strict TLS configuration and keep the new feature flags disabled until the candidate's hosted smoke checks pass.

### Remaining pre-cutover verification

- Targeted PostgreSQL 18.7 migration drill passed in a disposable, network-disabled container. Seeded queued follow-up and rebooking jobs before applying the pinned attendance SQL. Both became obsolete with `completion_required`; a queued reminder and previously simulated follow-up stayed intact. The existing attendance integration test exercises behavior after migration and does not seed the legacy queue before applying the attendance SQL. The candidate SHA and baseline remain unchanged.
- The recorded fallback revision `7f0cc24971d21f342777a7d7245a50bd6dd0992b` explicitly configures `rejectUnauthorized: false`. It is unsuitable as a strict-TLS rollback even if its booking queries remain schema-compatible. No independent strict-TLS rollback revision has been verified. Keep staging offline on startup or TLS failure. For a feature-only failure after a healthy TLS startup, disable the new features and recheck the staging baseline before reopening.
- [x] At 14:41 UK time on 20 December 2026, the operator confirmed the live staging catalog and migration-role checks passed. Seven expected existing tables were present, nine checked new tables were absent, schema permissions passed and prepared transactions were zero. The eight rehearsed migrations remain pending on this inventory. Managed identity remains deferred.
- [x] At 14:48 UK time, the operator reported strict private PostgreSQL TLS passed with TLSv1.3, `URL_OVERRIDE_PRESENT=false`, `SCHEMA_USAGE=true` and `BASELINE_TABLE_PERMISSIONS=true`. `OWNER_DASHBOARD_ENABLED` and `OWNER_BOOKING_CHANGES_ENABLED` were true. All other checked feature flags and configuration variables were unset, including persistent TLS configuration. Keep this as the flag baseline. The strict probe used its process-scoped CA.
- [ ] Confirm the active deployment is still the last recorded `7f0cc24971d21f342777a7d7245a50bd6dd0992b` / `bf636373-35ba-431a-a902-defa20c738c5` and targets the staging branch. Agree the maintenance window and the offline fallback before authorizing cutover. After approval, verify writer drain and the final backup before any migration. Check grants on new objects and sequence access before reopening.

### Permanent settings and certificate renewal

Apply these settings together to the reviewed staging backend release only. Use the authenticated, fingerprint-checked public PEM from Postgres-iCy9. Keep credentials in the existing Railway reference. Inspect the URL structure without logging its value.

| Setting | Reviewed staging value |
| --- | --- |
| `DATABASE_SSL` | `verify-full` |
| `DATABASE_SSL_CA` | Public CA PEM, including BEGIN/END lines and actual line breaks |
| `DATABASE_URL` | Existing private Postgres-iCy9 reference. Authority must resolve to `postgres-icy9.railway.internal:5432` and database `railway`. Remove host, port or TLS query overrides through a reviewed staging-only reference change if present. |
| `NODE_TLS_REJECT_UNAUTHORIZED` | Unset. |

The candidate pools share the same connection options and strict startup checks PostgreSQL before listening. After deployment, run the authenticated SSH probe using the configured CA, then exercise both application booking and admission. Check deployment logs for sanitized startup success or error. Record the commit, deployment ID, CA fingerprint, server/CA expiry and probe result. [Connection options](database-connection.js) · [Backend probe](scripts/staging-postgres-tls-check.js)

Assign a staging operator to record expiry and fingerprint now and check monthly, after PostgreSQL restarts or updates, and at least 60 days before either certificate expires. Verify renewal behavior on the deployed Railway image with Railway support. For leaf renewal under the same CA, check the new validity and private SAN, then rerun strict backend verification. For a planned CA rotation, authenticate the replacement public CA out of band, verify its fingerprint and validity, and use an approved overlap window with both PEMs only if Railway can supply the new CA ahead of cutover. Verify the new live chain and then remove the previous CA. If Railway rotates unexpectedly or cannot provide advance overlap, pause staging traffic and keep the backend fail-closed until the new CA is authenticated and strict verification passes. Never derive trust from the unverified server response. No database image change is part of this plan.

### Ordered cutover and recovery

1. **Pin the release.** Review the accumulated working-tree diff against the actual active Railway staging SHA and current upstream staging ref. Verify ancestry and intended files, exclude dependencies and secrets, and produce a reviewed staging-only candidate SHA. The local `owner-calendar` worktree has uncommitted changes and the local staging ref does not represent the accumulated candidate. Do not deploy directly from either ref. Record the current deploy ID, feature flags, database service and rollback SHA. Ensure a known rollback executable can use strict TLS, or plan for the service to remain offline if the candidate fails.
2. **Rehearse from an actual staging snapshot.** In Railway confirm the staging project, service pair, domain, repo, branch and private hostname. Pause auto-deployment and coordinate closure with all writers. Take a new custom-format PostgreSQL dump using approved tooling on the private network, with an authenticated CA and `sslmode=verify-full` for network connections. Use an authorized backup role and its existing credential mechanism. Protect the artifact, record its SHA-256 and archive listing, and restore to a separate disposable PostgreSQL 18 database with `pg_restore --exit-on-error`. Verify table counts, schema, constraints, indexes, triggers and representative synthetic rows. The December backup predates later pilot migrations and does not satisfy this gate. Rehearse migration and recovery on the restored clone. Measure run time and reconfirm no unexpected booking or customer changes.
3. **Drain and inventory.** Close staging ingress and drain the old backend, jobs and admin writers. Verify no other writer sessions or prepared transactions. Capture a final verified backup after draining if anything changed since the rehearsal snapshot. Capture read-only migration fingerprints from the catalogs, including constraints, triggers, indexes, column defaults and SQL functions. Verify prior booking, owner calendar and owner booking-edit migration signatures. Resolve differences before applying any pending file.
4. **Apply only missing SQL from the reviewed SHA.** Dependency order is `chat-admission`, `provider-availability`, `front-desk-knowledge`, `business-onboarding`, `communication-preferences`, `communication-engine`, `appointment-attendance`, `human-follow-up` under `db/`. Order reflects prerequisites, and actual installed state must be checked by object definition. Leave `owner-managed-identity.sql` to the gated Cognito rollout. Attendance replaces a communication constraint/trigger behavior and marks obsolete scheduled follow-ups in existing data. Rehearse that state change and compare affected rows. The files have individual transactions. Record each commit and verify immediately. If one fails, stop and inventory prior committed files before retrying. Never replay the whole stack blindly.
5. **Deploy strict TLS first with new flags off.** Apply the staged variables and deploy the pinned SHA on the staging service. Verify the active SHA, strict startup, private backend probe, existing booking and owner calendar. Enable the approved staging-only features in dependency order once their schema and permissions pass. Keep OIDC off, retain staging login codes, and keep live email, marketing delivery and payments off. Check simulation target and fixtures before enabling communication simulation. Keep ingress limited to the synthetic rehearsal.
6. **Recover on failure.** Close ingress and disable new flags, stop workers, preserve evidence, and roll back the application only to a schema-compatible strict-TLS deployment. If no such deployment exists, keep staging offline. Preserve committed additive schema where safe. For incompatible data/schema changes, rehearse recovery on the separate clone first and obtain explicit approval before any hosted restore. Use the verified pre-cutover dump, reconcile writes since that snapshot, and reverify row counts, permissions and TLS before reopening. Do not replay a destructive inverse or reconnect with weaker verification.

Use the approved staging connection environment for these commands. Set the CA and verified endpoint before networking, with credentials supplied separately. Set the restore connection only to the disposable target. Run one approved migration file at a time.

```bash
# Backup runner with a verified private staging connection.
umask 077
export PGSSLMODE=verify-full
pg_dump --format=custom --file zyra-staging-pre-cutover.dump
sha256sum zyra-staging-pre-cutover.dump
pg_restore --list zyra-staging-pre-cutover.dump > zyra-staging-pre-cutover.contents

# Separate restore runner with the connection set to the disposable clone.
pg_restore --exit-on-error --dbname=zyra_restore_drill zyra-staging-pre-cutover.dump
```

```bash
# Migration runner only after manifest and hosted cutover approval.
# Run separately for each confirmed pending file.
PGSSLMODE=verify-full psql -X -v ON_ERROR_STOP=1 -f db/NAME-OF-APPROVED-PENDING-MIGRATION.sql
```

### Post-drain recovery and migration execution

At 15:11 UK time on 20 December 2026, the operator confirmed the private post-drain recovery archive restored on disposable PostgreSQL 18, checksum `b88e3e81e980044aa604dd787279a49db9452c895771417fba69cb441f929d01`. The original hosted drain and migration marker check passed, and all six counts matched the restored archive (businesses 2, clients 4, bookings 5, providers 3, services 4, provider-services 6). The backend remains offline.

For this cutover, use the guarded transaction batch generated from the eight SQL files at the pinned candidate SHA. It retains the migration bodies and order and replaces the eight outer transaction boundaries with one boundary. A fresh drain, marker and recovery-count check runs inside it before DDL. A final drain, index and row-count check runs before commit. The SQL transaction passed on disposable network-disabled PostgreSQL 18.7 with synthetic baseline counts. At 15:54 UK time on 20 December 2026 the operator reported the hosted final PASS for the eight committed migrations and unchanged baseline counts. A second confirmation prompt appeared after commit and was not accepted. Never replay the batch. The staging backend remains offline pending read-only catalog and runtime-role grant verification.

### Post-migration audit and staging credential incident

At 16:24 on 20 December 2026, the operator reported all six hosted counts matched the recovery archive, zero catalog and runtime-role exceptions, all eight sequence checks true, zero other sessions and prepared transactions, and read-only rollback. The migration batch must not be replayed.

The staging PostgreSQL password was exposed in a screenshot. The operator rotated the live login through psql, cancelled a manual Railway variable edit after a support warning, then restored the original live password under explicit authorization to match the managed reference. Strict TLS and SCRAM authentication passed with the synchronized reference. The operator has accepted the residual credential risk for this staging environment and withdrawn authorization for further rotation. Keep the public database proxy disabled and preserve the private database, volume and completed migrations. The staging exception does not close the public-release credential or least-privilege gates.

The runtime currently uses the postgres login. If superuser, it can bypass role and row-security controls and manage all database objects and roles within the instance. Verify its role flags without emitting credentials. Rotation contains the exposure but does not reduce privileges. Require a dedicated non-owner runtime login with scoped grants and separate privileged migration access before public release. If rotated postgres continues for the closed synthetic staging rollout, treat it as temporary and keep the least-privilege gate open.

Local follow-up after the deployment pause: the PostgreSQL integration suite now seeds a legacy communication queue before applying attendance. The automated assertion checks that queued follow-up and rebooking jobs become obsolete while a queued reminder and simulated delivery history survive. All 67 tests passed on disposable PostgreSQL 18.7 with mocked model services. This test-only update leaves the approved deployment SHA and migration files unchanged.

### Deployed strict TLS and closed-ingress smoke evidence

The operator reported that the restored Railway-managed staging password authenticated using SCRAM over strict private TLS 1.3, and confirmed the backend's managed reference still targets the private Postgres-iCy9 connection. The original credential was previously exposed, so successful authentication is synchronization evidence and does not close the credential incident.

Candidate `55cc0febe3e95d9eb990003801579978e29aa7ed` was pushed to staging only. The operator reported that the same pinned source export was deployed via Railway CLI as deployment `4bcd3401-890b-4558-9bb5-600c69af0c51` after both strict TLS variables took effect. Operator-reported closed-ingress checks passed: the deployed connection options verified private TLS 1.3; all six table counts matched the recovery backup; owner page, anonymous API denial and malformed booking request validation passed. The operator reported all authenticated calendar and controlled booking regression checks passed, synthetic bookings were cancelled, and temporary credentials were removed. The explicit wrapper used a strict pool constructed by the deployed connection helper. The pinned calendar runner also has a legacy stdin-import entry-point bug. Importing it through stdin invokes its CLI main in parallel, which checks a legacy CA variable and can open a separate TLS connection without certificate verification. Its warning refers to that alternate test connection. The earlier deployed strict TLS probe is valid. Both runner entry points were corrected locally to fail closed and the import side effect was removed. The correction has not been deployed. The current deployment remains available for closed-ingress verification.

The operator confirmed the staging PostgreSQL public TCP proxy is disabled, their local process check found no Railway connection or tunnel processes, private networking remains active, and staging ingress remains closed. No settings were changed. The exposed credential remains active on the private network under the operator’s staging-only exception. Do not regenerate or make further credential changes. The operator’s exception resolves the rotation decision for this staging release. Ingress is still closed. Before reopening for approved testers, verify the selected ingress restriction and confirm the existing strict TLS deployment and feature baseline. Keep the database volume and eight applied migrations intact.

### Restricted tester access and feature acceptance

The external probe from the development workspace failed at its CONNECT proxy with HTTP 403 before reaching Railway. Public staging reachability and access enforcement remain unverified by this probe. From an independent terminal, check the direct Railway hostname and any tester entry point without credentials. Require the direct unauthenticated path to be closed or blocked by the intended access control. A 200 owner shell, 401 application API response, or 400 chat validation response at the direct origin demonstrates that the request reached the app. If an authenticated gateway exists, also verify a tester can reach staging through it. Otherwise keep public ingress closed and use authorized Railway SSH loopback for API acceptance. CORS and owner sign-in are not ingress enforcement for public chat.

The operator's independent Mac probe returned HTTP 200 for the owner shell and HTTP 400 for empty chat on the direct Railway hostname. The application was reachable without an ingress gate. Treat staging feature activation as blocked on closing or protecting this direct route, while leaving the deployed baseline and database unchanged. Prefer removing only the staging backend's generated public domain if it is expendable, then test through authenticated Railway SSH loopback. Record the domain before removal. If the hostname must be retained, require an authenticated gate that also blocks direct-origin bypass before exposing new features. Confirm all staging backend public routes, not just the known generated domain.

The retained-domain implementation places HTTP Basic tester authentication before every application route. It fails staging startup if the digests are missing or malformed. Store only comma-separated SHA-256 digests of each tester's `username:password` in `STAGING_TESTER_DIGESTS`; issue independent randomly generated 256-bit passwords and share them through the approved password manager. Do not reuse any existing credential. The gate lives on the application origin, including assets and preflights, so a direct Railway URL gets the same challenge. Use HTTPS and the same-origin demo for this pilot. The owner API still requires its separate session. The model and database receive no unauthenticated requests through the gate. There is no loopback or forwarded-header exception.

Before deployment, verify that Railway does not use an anonymous HTTP health check on this service, since the gate protects that path too. Stage the digest variable with deployment disabled, then deploy only the reviewed gate revision. The active baseline does not enforce the variable. Keep all new features off during access acceptance. Verify the direct HTTPS hostname rejects omitted and wrong tester credentials before routing, accepts a correct tester login, and keeps the owner API unauthorized until owner login. Check plain HTTP redirects to HTTPS without sending credentials. Use the verified gate for hosted feature acceptance. On failure, keep access closed by stopping the backend, without reverting to an unguarded public revision.

The operator reported deployment `41aae3a7-07c3-4dd1-b084-99ae7647db7d` active for gate candidate `ef6cd6e77170f73379471519c29a92f62bd374c9`. All six direct-origin checks passed: HTTP redirects to HTTPS (301); anonymous owner page, anonymous chat and wrong tester password return 401; authenticated tester owner page returns 200; tester without an owner session receives 401 from the owner API. The generated staging hostname is retained and restricted. Proceed with group 1 only. Reuse the exact tester-gated source and strict database TLS, and preserve currently disabled flags. Hosted group 1 acceptance is pending.

The operator reported deployment `5af93ad5-a053-4405-be42-5a288066e24c` active with only provider schedules and front-desk knowledge newly enabled. Keep the remaining feature flags off pending scoped API acceptance and verification that the tester gate remains active.

Group 1 passed on deployment `5af93ad5-a053-4405-be42-5a288066e24c` as reported by the operator: the tester gate and separate owner sign-in remained effective; provider scope, inherited business hours, staff grant boundaries, stale-update protection and leave approval passed; owner-only FAQ publication, stale-write rejection and tenant isolation passed; synthetic fixtures and credentials were cleaned up. The booking-versus-schedule conflict and concurrency cases remain covered locally and were outside this hosted smoke. Proceed with group 2 acceptance using the unchanged tester-gated revision and existing verified TLS. Leave attendance, communication simulation, OIDC and paid integrations off.

The operator reported group 2 deployment `f5449e98-ec42-4c9b-83ab-be6242f88eb6` active with onboarding, human follow-up and communication preferences enabled. The guarded hosted runner uses a disposable synthetic tenant and temporary owner and staff accounts. Its five feature and cleanup checks passed end to end against disposable PostgreSQL 18.7 and the actual local HTTP handlers, with a local fixture connection in place of the hosted TLS guard. Hosted execution is pending. Keep communication simulation and paid integrations disabled.

Group 2 passed on deployment `f5449e98-ec42-4c9b-83ab-be6242f88eb6` as reported by the operator. The runner verified Node `/mise/installs/node/26.15.0/bin/node` (v26.15.0), tester authentication and separate owner sign-in, private onboarding drafts and entitlement consumption through explicit activation, consent and duplicate prevention for follow-up, owner-only resolution with contact erasure, and tenant-scoped preference evidence and marketing opt-out with zero delivery jobs. The synthetic tenant, fixtures and temporary credentials were cleaned up. Proceed with attendance and simulation only on the same gated source and strict TLS. Paid messaging and payments stay off.

The operator confirmed zero communication settings, jobs or campaigns before enabling group 3 and reported deployment `ef2749d6-1efd-45b3-957f-c897d5d8f479` active. The hosted acceptance runner uses a temporary tenant and tests attendance scopes, transitions, audit history, completion-gated simulation, opt-out suppression, single delivery attempts and cleanup. These runner scenarios passed on disposable PostgreSQL with the local HTTP handlers and an accelerated simulated worker. Hosted execution is pending. Do not enable a real delivery adapter.

Group 3 passed on deployment `ef2749d6-1efd-45b3-957f-c897d5d8f479` as reported by the operator. Node v26.15.0, tester authentication and separate owner sign-in, attendance authorization and transitions, stale-write rejection and audit history, completion-gated simulated delivery, opt-out suppression, one attempt per delivered job, and fixture and credential cleanup all passed. No live delivery was enabled.

Next local stage: [the runtime grant manifest](db/runtime-role-grants.sql) targets a NOLOGIN grant role with a separate non-owner login member. It grants explicit access to staging application tables and relevant legacy sequences, excludes managed identity, and reserves login-code issuance, migrations and role administration for the operator. Local disposable PostgreSQL 18.7 checks used that non-owner login for the application and simulated worker. Groups 2 and 3 passed under the new privileges. Negative checks denied schema creation, booking deletion, login-code minting and role escalation. Existing hosted acceptance is unchanged. The remaining restricted-login exercise passed on disposable PostgreSQL 18.7. Booking and owner writes used the non-owner pool, including concurrent chat booking versus owner reschedule, cancellation, retries and audit writes. Provider tests passed for scoped grants, inherited hours, rejection of an overlapping block, stale writes and owner leave approval. The same runtime housekeeping routine used by the backend timer removed expired admission counters, chat sessions, login codes, owner sessions, booking intents, follow-up records and retained communication history while preserving live fixtures. The local harness needed fixture ordering and pool shutdown corrections. The grant manifest required no expansion. The 69-test automated suite passed after extracting the housekeeping routine for direct exercise. Managed identity remains outside this grant set and test scope.

A hosted role switch requires separate approval because it provisions a new staging login and changes the staging backend connection reference. Before switching, verify actual hosted ownership, effective grants, private strict TLS using the new login, and read-only application readiness. Keep the managed postgres login and current database volume intact. Preserve the existing private connection reference as a staging-only rollback option, with strict TLS retained. No hosted role, credential or configuration was changed by the local rehearsal.

The operator approved staging-only restricted login provisioning and a backend switch after independent strict TLS verification. The guarded provisioning runner creates `zyra_runtime` and `zyra_staging_app` in one transaction, sets the new password through hidden psql prompts and checks effective privileges over separate SCRAM and private verify-full TLS authentication. Keep the managed postgres login, password, database and volume unchanged. Before switching, record the exact current Railway backend `DATABASE_URL` reference expression (unresolved) privately and verify it with the current strict backend. Rollback restores that exact reference and redeploys the same tester-gated source with strict TLS, then verifies access before accepting traffic. The operator reported dedicated staging roles and grants committed and a fresh SCRAM login passed over strict private TLS 1.3 with privilege checks. The old backend reference was saved privately for rollback. The operator reported the backend switch active as deployment `03e04479-32ee-4fdf-8664-a3272ea79535` with the staging database online. Hosted acceptance passed on deployment `03e04479-32ee-4fdf-8664-a3272ea79535` as reported by the operator. The deployed restricted login and effective privileges passed over strict private TLS 1.3. Tester access and separate synthetic owner sign-in held, the in-tenant provider write persisted, the cross-business write was denied, and the temporary provider block and owner session were removed. The smoke used an operator-issued one-time owner code. The managed postgres reference remains the rollback path.

Feature flag groups for a subsequent controlled staging activation, after confirming the ingress state and retaining the existing strict TLS configuration:

1. Provider schedules and front-desk knowledge. Verify tenant/provider grants, business-hour inheritance, leave approval, booking conflict handling, concurrent changes, time zones, and scoped FAQ responses.
2. Business onboarding, human follow-up, and communication preferences. These build on group 1. Verify draft privacy, activation, isolated tenant setup, consent, closure and expiry, and per-purpose preferences.
3. Appointment attendance and communication simulation. Attendance requires provider schedules. Simulation requires communication preferences and the staging guard. Use the simulated adapter only. Verify attendance-gated follow-up, opt-outs, retries and cleanup. Keep managed sign-in, paid delivery and payment collection off.

Existing staging TLS, baseline booking/calendar and cleanup checks passed. Do not repeat those checks for access verification. Recheck deployed strict startup, the intended flags and scoped fixture behavior after each configuration activation. All 68 tests passed locally on disposable PostgreSQL 18.7. Hosted feature acceptance and tester ingress verification remain pending. The credential exception applies only to this synthetic staging release.

### Hosted acceptance and sign-off

Local verification for this preparation passed all 67 tests with no skips against disposable PostgreSQL 18.7 and mocked model services. The actual staging snapshot restore and disposable rehearsal passed on the operator’s Mac. The final post-drain snapshot and hosted acceptance remain pending.

Use only the two synthetic businesses and temporary owner/provider/staff sessions. Record API outcomes and redacted before/after database evidence against the exact candidate. Run local automated tests before approval and hosted tests separately.

| Area | Hosted acceptance |
| --- | --- |
| TLS and ingress | App startup and backend SSH probe use the private CA and expected hostname. Rehearse negative CA/host checks on the clone. Verify staged origins, network bounds, spend admission and outage behavior without enabling paid integrations. |
| Booking and calendar | Run booking creation, stale/changed quote, overlap, pricing, timezone and DST, cancel/release and reschedule. Repeat chat-versus-owner races and audit checks, plus owner/staff contact and cross-tenant denial. |
| Provider and attendance | Exercise own/other provider schedule permissions, business-hours inheritance, leave approval, blocking conflicts and concurrent booking-versus-availability changes. Verify allowed attendance transitions, audits and mobile usability. |
| Tenant setup and front desk | Rehearse two businesses with different locale/hours, draft privacy, readiness/activation, safe changes after activation, FAQs, policies, unsupported questions and consent-aware human handover. Check keyboard and mobile widget/dashboard flows. |
| Communication simulation | Confirm operational vs marketing controls, opt-outs, completion-dependent and no-show messages, obsolete reminders, retry/deduplication and delivery history using simulation only. Verify owner permissions and zero outbound delivery. |
| Cleanup and recovery | Revoke temporary credentials, cancel synthetic bookings, close inbox entries, retire synthetic drafts and reconcile fixture counts and audit evidence. Record any remaining launch gate, including Cognito, live messaging and payments. |

### Operator approval points

First provide the active Railway staging SHA and deployment ID, confirm the maintenance window and approve a fresh private staging backup and disposable restore. Review the exact pending-file list and candidate SHA after that comparison. Separately authorize migration and staging deployment before any write or push. Provide a temporary authenticated staging path or operate Railway manually where required. If a hosted restore is needed, approve it after recovery evidence and the data-loss window are reviewed.
