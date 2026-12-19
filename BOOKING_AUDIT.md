# Booking engine audit

Local work is based on `staging` at `2912320639f869385db70ff5830dd13c37c9a2ba` in `Zyra-ai14/zyra-master-bot`. The audit covered all tracked runtime code, the widget and demo, and the schema and integration contracts described in the repository. Repository documentation describes an external Bun endpoint. Its implementation and data are outside this repository.

## Findings and changes

| Finding | Change |
| --- | --- |
| A complete model response could trigger an insert, and the prompt expressly permitted immediate booking. | The backend validates the draft, checks availability, and returns an itemized summary covering the service, provider, local date and time, name, phone, duration, price, and any notes. An accepted standalone confirmation must include the token for that summary. Edits, declines, expiry, and material catalog changes require a fresh summary. The model extracts fields and cannot authorize a write or report success. |
| Draft details were inconsistently retained. The IP fallback could merge unrelated users, and a widget stored and replayed phone numbers. | PostgreSQL holds drafts and confirmation state by business slug and opaque session UUID. A session expires after 30 minutes of inactivity and a summary after 15 minutes. Writes to a session are serialized across workers. Expired state is pruned in bounded batches. The widget and demo each generate a fresh UUID on load and send only the current message. |
| Phone-only matching could expose past appointments, attach unrelated customers, or carry forward a stored name. Placeholder names could enter the booking path. | New bookings require a customer-supplied name and phone. Within the business, a single normalized name-and-phone match is reused, a different name on the same phone gets a separate record, and ambiguous duplicate records require staff verification. Changing the number clears the previous name. Booking history and mutations use a random private booking reference or the prior reference obtained in the same session. |
| Calendar queries checked exact start times, excluded null-status appointments, used fixed suggestion hours, and could assign an ineligible or null provider. Tenant constraints were missing from some history and joins. | Catalog and calendar reads are scoped to the business. Availability validates the provider/service relationship, checks half-open intervals against provider and known customer bookings, and respects configured opening windows, service duration, time zone, elapsed time, and ambiguous or skipped daylight-saving times. Suggestions and earliest availability use the same checks on a 15-minute grid. |
| Availability checks, client creation, and booking writes could race. A conflict or failed write could leave an orphan client or yield misleading success. | Confirmation takes a PostgreSQL row lock on the business, rereads the catalog and calendar, and writes client, booking, and confirmation receipt in one transaction. Duration and price are stored with the booking. Repeated confirmation in the same active session returns the committed receipt without another write or notification. |
| Rescheduling could discard intent and target the newest customer appointment based on phone alone. Cancellation had no full flow. | Both operations target a referenced appointment and require a new confirmation. Rescheduling preserves the original client and excludes only the target booking when checking conflicts. Both operations verify that the original appointment is still current, future, and active. The original slot remains occupied until a change commits. |
| The widget always posted to the production host, and the demo omitted sessions. | The widget derives its API origin from the script URL. The demo uses same-origin `/chat` and accepts `?businessSlug=...`. Both track the displayed quote's confirmation token. |
| Optional outbound forwarding could send reschedules to a create-only endpoint. | The optional `BOOKING_API_URL` notification runs after a successful new booking commit. Notifications are best effort. PostgreSQL remains authoritative for booking changes. |

## Configuration and rollout

1. Compare the documented legacy schema and status conventions with a **non-production** schema export or disposable copy. The repository contains no authoritative base migration. The test fixture reconstructs the legacy tables from their documented and queried columns.
2. Apply [db/booking-audit.sql](db/booking-audit.sql) before starting the updated app. Configure `businesses.booking_hours` for each business. For example, `{"mon":[["09:00","12:00"],["13:00","17:00"]],"tue":[["09:00","17:00"]]}`. Keys are `mon` through `sun`, and omitted days are closed. Times are local, `24:00` is allowed as closing time, and opening windows are per calendar day. Unconfigured businesses cannot accept online bookings. Set `booking_currency` to the business's three-letter code. It defaults to GBP for the existing cents-based schema. Existing `timezone` and `locale` are used, with their prior London and en-GB fallbacks.
3. Serve the embed from the intended backend, using `<script src="https://YOUR-STAGING-HOST/public/widget.js" data-slug="YOUR-BUSINESS"></script>`. The hostname in existing embedding markup determines which environment receives requests. Direct clients must supply a session UUID on every turn and echo the most recent `confirmationToken` with the explicit confirmation message. A page reload starts a new browser session. A booking reference can recover an existing appointment.
4. Keep `OPENAI_MODEL` configurable. The default is `gpt-4.1-mini`. Use isolated credentials for any later live check. Leave `BOOKING_API_URL` unset in disposable environments. `DATABASE_SSL=disable` is available for a local PostgreSQL connection.

## Automated verification

| Layer | Result |
| --- | --- |
| Pure JavaScript and mocked browser | 4 passed. Date and time parsing, business-local dates, mocked widget and demo network requests, endpoint routing, session IDs, confirmation tokens, and phone handling. |
| Real disposable PostgreSQL 16 with mocked AI and notifications | 19 passed. Tests used two independent Express apps and two database pools. They verified partial drafts, cross-worker continuity, valid identity, tenant and session isolation, stale and abandoned quotes, repricing, hours, DST, provider eligibility, overlaps, concurrency, cancellation, rescheduling, database rollback and safe retries. The additive migration ran twice in the disposable schema. |
| Live AI, live notification service, and hosted environment | Unverified. No live service calls, deployment, or push were made. |

Run `npm test` for the pure JavaScript and mocked browser checks. To include the database scenarios, start disposable PostgreSQL 16 on loopback, create a database named `zyra_audit`, and set `ZYRA_TEST_DATABASE_URL` to its local connection string before running `npm test`. The suite accepts only the loopback host and that database name, creates its own isolated schema, and drops it at teardown.

## Outstanding issues and limits

- Existing bookings have no private reference. Staff must verify those customers and manage their appointments until a verified reference-issuance or other ownership-verification workflow exists. Sharing a booking reference grants access to manage that booking. Phone punctuation is normalized, but domestic and international forms are kept distinct unless the business standardizes its records.
- Audit existing rows for missing names, duplicate client identities, non-ISO dates, unknown durations, missing provider assignments, and overlaps. The migration preserves existing rows. Legacy intervals use the catalog duration when available and block conservatively where intervals cannot be interpreted. Appointment duration and price snapshots apply to writes through the new code.
- The transaction lock coordinates all writers through this booking engine. Any separate calendar writer or admin tool must participate in the same business lock or move to a shared database-level overlap constraint before it writes to this calendar. The legacy schema and direct writers were unavailable for validation. The new hours support single-day windows and recurring weekly breaks. Provider-specific rosters, date exceptions, and appointments spanning midnight are outside the implemented calendar contract.
- Live AI extraction quality and compatibility with the hosted staging schema, business hours, and external embedding markup remain to be verified in staging. The optional notification endpoint has no durable delivery or reschedule/cancel synchronization.

## Second-pass review

The review found and fixed cross-action confirmation, token disclosure on stale attempts, stale success receipts after an appointment changed, reused slugs inheriting session drafts, ambiguous cancellation targets, and negated commands leading into management. Private booking references are stripped from model input. Chat responses use `Cache-Control: no-store`, sessions require UUID v4, local concurrency is bounded, and staging can configure an origin allowlist. An explicit database URL is required at startup, and outbound booking notifications reject redirects.

Confirmed appointments now store UTC intervals and the original time zone, preserving calendar conflicts and appointment descriptions through time-zone changes. Availability merges adjacent hours, searches minute-aligned openings, handles legacy seconds and both cancellation spellings, and conservatively checks malformed dates. Legacy unique phone constraints fail safely without attaching the booking to another client. The migration bounds lock and statement wait time, checks interval consistency, and avoids an enum-to-text expression in the calendar index. PostgreSQL still contains the source of truth. The new app continues to require all independent writers to follow the same calendar transaction protocol.

See [Railway staging rollout](RAILWAY_STAGING_ROLLOUT.md) for migration rehearsal, opening hours, live AI acceptance and rollback. Existing hosted schema details and live results remain unverified.

Second-pass automated results supersede the initial test counts above. **31 passed** on the final local implementation. The run included 27 disposable PostgreSQL 16 integration checks with mocked AI and notifications and four JavaScript or mocked browser checks. The migration ran twice on both text-based and native date/time/enum fixtures, including a non-ISO database date style. Live OpenAI, hosted Railway and outbound notification behavior were outside the run.

## Live staging follow-up

Live staging rejected the 09:30 New York request after receiving the date in ISO format. The existing booking ran from 09:07 to 09:52, and the first alternative was exactly 09:52. The other alternatives, 09:53 and 09:54, were valid but too close together to give the caller meaningful choices. A UX follow-up should preserve the earliest valid slot and space subsequent suggestions farther apart while still offering options within narrow opening windows. No alternative was confirmed.

The first overlap attempt also exposed a date-parsing issue. The parser now handles a model-extracted written date with a weekday prefix and checks that the weekday matches. The full 33-test suite passed locally on PostgreSQL 18.7. Live validation of the new revision remains pending.

### Live staging verification

The operator verified on Railway staging that a quote created no client or booking row, an expired quote could not be confirmed, and explicit confirmation created one client and booking. Deployment `ff09891` passed the written-date overlap retest. Booking ID 3 stayed at 09:07 until rescheduling was confirmed. Beekeeper then verified one row with the same ID at 10:30 New York time, Alex Fixture, 45 minutes, USD 59.00 and a 15:30–16:15 UTC interval.

Cancellation left booking 3 active until explicit confirmation. Beekeeper then showed the same row as cancelled, and a fresh session quoted the freed 10:30 slot without a new confirmation. The release quote classified “New York time” as a note. This is a field-extraction UX follow-up alongside spacing alternative time suggestions.

## Closeout candidate

The full suite passed on an isolated checkout of the published staging revision `ff09891` against disposable PostgreSQL 18.7. All 33 tests passed. The closeout candidate passed 36 tests on PostgreSQL 18.7, including three new regressions. Both runs used mocked OpenAI and notifications. Live evidence above applies to the earlier deployed revision.

The closest valid alternative is still offered at minute precision. Subsequent options are at least 15 minutes from any listed option. A narrow opening can produce fewer options. The model is instructed to capture only explicit extra instructions as notes, and the server suppresses standalone time-zone wording and ignores notes absent from the caller's text. Existing genuine notes survive turns that merely restate the zone.

Confirmation now takes a business row lock only with a matching, unexpired pending token. It also checks that the locked business still owns the requested slug after any lock wait. Booking transactions use UTC for database timestamp handling across workers. The engine still serializes qualifying writes by business and rechecks overlap and appointment state before committing.

| Risk reviewed | Closeout finding |
| --- | --- |
| Public chat abuse | Confirmation tokens and references are opaque capabilities. Keep them out of logs and shared screenshots. The process-level concurrency limit bounds local pressure. Rate limits and model spend controls must be verified at the ingress before public launch. A browser origin allowlist alone is not an API access barrier. |
| Calendar concurrency | PostgreSQL tests cover conflicts across replicas and rollback on failure. The business lock coordinates application writers. Direct SQL or future dashboard writers must use the same mutation service or an equivalent database-enforced invariant. |
| Tenant isolation | Sessions, catalog, availability, client lookup and reference lookup are tenant-scoped. Confirmation revalidates the slug after acquiring the business lock. Future owner access requires authenticated membership checks independent of chat capabilities. |
| Customer identity | Chat requires supported name and phone evidence. Conflicting legacy matches fail safely. Phone matching strips punctuation but does not unify domestic and international representations or prove control. Staff identity verification is required for ambiguous records and legacy appointments without references. |
| Integrity and deployment | Confirmed rows retain duration, price, local zone and UTC interval. The staging migration and actual backup restore were verified separately. Public release still requires a verified database TLS configuration and production data preflight in an independently authorized release. |

Local acceptance passed. The prior staged deployment passed the core live lifecycle. The closeout candidate still needs a staging deploy and live checks of the two UX fixes before marking the release accepted. The next phase is scoped in [Business owner dashboard and calendar](BUSINESS_OWNER_DASHBOARD_PLAN.md).

## Live closeout acceptance

Railway staging ran `3c1d3f7`. The operator verified that the notes quote retained the side-entrance instruction and excluded the time-zone wording while keeping the correct price, duration and local time. The quote displayed a duplicate full stop after the note. The alternative-spacing test rejected 10:45 against a 10:30–11:15 synthetic booking and offered 11:15, 09:45 and 09:30. The suggestions were at least 15 minutes apart, and none was confirmed. Both UX acceptance checks passed. Cancellation of the temporary spacing fixture is tracked separately until the operator verifies it.

The operator reported recovering Morgan’s temporary staging booking by reference in a fresh session and completing explicit cancellation. The final read-only Beekeeper query returned `fixture_ok=true, matches=1, cancelled=1, overlaps=0, legacy=0`. This verifies the cancellation of the expected 15:30–16:15 UTC interval and the absence of active overlaps and active legacy rows on the checked calendar. Booking-engine staging acceptance is complete. The mandatory public-release controls remain pending in the [staging rollout checklist](RAILWAY_STAGING_ROLLOUT.md).
