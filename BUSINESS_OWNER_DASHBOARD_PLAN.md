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
