# Staging snapshot and disposable restore

The operator confirmed the active Railway staging deployment at 12:38 UK time on 20 December 2026. Project faithful-love, environment staging, backend reliable-patience, database Postgres-iCy9. Active Git revision `7f0cc24971d21f342777a7d7245a50bd6dd0992b`, deployment `bf636373-35ba-431a-a902-defa20c738c5`, title “Automate live staging owner edit acceptance”. This revision is an ancestor of the accumulated candidate, which includes the managed identity code behind the existing flag. Keep that flag off and defer its migration.

## Backup in the authenticated Postgres-iCy9 SSH tab

This uses the database container’s Unix socket, so no network connection or TLS override is involved. Use only the dedicated synthetic staging database. If the guard, role or local tools fail, stop and report the error. Keep the output in the operator's terminal and local private storage.

```bash
(
  set -eu
  umask 077
  if [ "${RAILWAY_PROJECT_NAME:-}" != faithful-love ] ||
     [ "${RAILWAY_ENVIRONMENT_NAME:-}" != staging ] ||
     [ "${RAILWAY_SERVICE_NAME:-}" != Postgres-iCy9 ] ||
     [ "${RAILWAY_PRIVATE_DOMAIN:-}" != postgres-icy9.railway.internal ]; then
    echo 'STOP: wrong Railway target' >&2
    exit 1
  fi
  unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS
  export PGHOST=/var/run/postgresql PGPORT=5432 PGDATABASE=railway
  export PGUSER="${POSTGRES_USER:-postgres}"
  checked=$(psql -XwAt -v ON_ERROR_STOP=1 -c "SELECT current_database() || ':' || (current_setting('server_version_num')::int / 10000) || ':' || (inet_server_addr() IS NULL)::text")
  [ "$checked" = 'railway:18:true' ] || { echo 'STOP: unexpected database or transport' >&2; exit 1; }
  backup_dir=$(mktemp -d /tmp/zyra-staging-backup.XXXXXXXX)
  trap 'rm -rf -- "$backup_dir"' EXIT
  pg_dump -w -Fc -f "$backup_dir/staging.dump"
  pg_restore --list "$backup_dir/staging.dump" >/dev/null
  printf 'SHA-256: '
  sha256sum "$backup_dir/staging.dump"
  if [ "$(wc -c < "$backup_dir/staging.dump")" -gt 131072 ]; then
    echo 'STOP: archive exceeds terminal transfer limit. Use an approved binary SSH transfer.' >&2
    exit 1
  fi
  printf '%s\n' 'BEGIN_STAGING_ARCHIVE'
  openssl base64 -in "$backup_dir/staging.dump"
  printf '%s\n' 'END_STAGING_ARCHIVE'
)
```

Copy the Base64 lines between the markers into a local file named `zyra-staging.dump.b64` inside a private directory. Do not paste archive contents into chat. Record the displayed digest separately. The temporary container copy is removed on exit. This is a consistent rehearsal snapshot. Capture and verify another snapshot after writer drain for the actual cutover.

## Restore and rehearse on the operator’s local PostgreSQL 18 tools

Run from the pinned candidate checkout with PostgreSQL 18 client and server tools on PATH. Use the absolute path to the private Base64 file. This creates and later removes its own disposable cluster, disables TCP listening and uses only its private Unix socket. Keep the source backup and digest for recovery. The restored clone skips hosted object ownership and ACL replay, so validate privileges separately before rollout.

```bash
(
  set -eu
  umask 077
  unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGSERVICE PGSERVICEFILE PGOPTIONS
  case "$(initdb --version)" in *' 18.'*) ;; *) echo 'STOP: PostgreSQL 18 tools required' >&2; exit 1 ;; esac
  printf 'Absolute path to private Base64 file: '
  IFS= read -r archive_b64
  case "$archive_b64" in /*) ;; *) exit 1 ;; esac
  printf 'SHA-256 digest from database tab: '
  IFS= read -r expected
  printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' || exit 1
  work=$(mktemp -d /tmp/zyra-rehearsal.XXXXXXXX)
  trap 'pg_ctl -D "$work/pg" -m fast -w stop >/dev/null 2>&1 || :; rm -rf -- "$work"' EXIT
  openssl base64 -d -in "$archive_b64" -out "$work/staging.dump"
  actual=$(shasum -a 256 "$work/staging.dump" | awk '{print $1}')
  [ "$actual" = "$expected" ] || { echo 'STOP: archive checksum mismatch' >&2; exit 1; }
  pg_restore --list "$work/staging.dump" > "$work/archive.list"
  initdb -D "$work/pg" -U zyra_clone --auth-local=trust --auth-host=reject --no-locale >/dev/null
  pg_ctl -D "$work/pg" -l "$work/server.log" -o "-h '' -k $work -p 55491" -w start >/dev/null
  export PGHOST="$work" PGPORT=55491 PGUSER=zyra_clone PGDATABASE=zyra_restore_drill
  createdb "$PGDATABASE"
  pg_restore -w --exit-on-error --no-owner --no-privileges -d "$PGDATABASE" "$work/staging.dump"

  invariant() {
    psql -XwAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT label, count, fingerprint FROM (
  SELECT 'bookings' AS label, count(*) AS count,
         md5(COALESCE(string_agg((to_jsonb(b)-'attendance_state'-'attendance_version'-'attendance_changed_at'-'communication_revision')::text, E'\n' ORDER BY id), '')) AS fingerprint FROM public.bookings b
  UNION ALL SELECT 'clients', count(*), md5(COALESCE(string_agg(to_jsonb(c)::text, E'\n' ORDER BY id), '')) FROM public.clients c
) AS checks ORDER BY label;
SQL
  }
  invariant > "$work/before"
  printf 'Restored fixture counts and fingerprints\n'
  cat "$work/before"

  for name in businesses clients bookings providers services provider_services owner_accounts owner_memberships; do
    psql -XwAt -v ON_ERROR_STOP=1 -c "SELECT '$name', count(*) FROM public.$name"
  done
  present=$(psql -XwAt -v ON_ERROR_STOP=1 -c "
    SELECT concat_ws(',',to_regclass('public.zyra_chat_admission'),
      to_regclass('public.provider_schedule_grants'),to_regclass('public.business_front_desk'),
      to_regclass('public.customer_communication_events'),to_regclass('public.communication_jobs'),
      to_regclass('public.appointment_attendance_audit'),to_regclass('public.human_follow_up_requests'),
      (SELECT 'businesses.assistant_active' FROM pg_attribute
        WHERE attrelid='public.businesses'::regclass AND attname='assistant_active' AND NOT attisdropped))")
  if [ -n "$present" ]; then
    printf 'STOP: migration markers already present: %s\n' "$present" >&2
    exit 1
  fi

  for name in chat-admission provider-availability front-desk-knowledge business-onboarding \
    communication-preferences communication-engine appointment-attendance human-follow-up; do
    printf 'Rehearsing %s\n' "$name"
    psql -Xw -v ON_ERROR_STOP=1 -f "db/$name.sql"
  done
  invariant > "$work/after"
  diff -u "$work/before" "$work/after"
  psql -Xw -v ON_ERROR_STOP=1 -c "SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid OR NOT indisready" \
    -c "SELECT kind,state,result_code,count(*) FROM public.communication_jobs GROUP BY 1,2,3 ORDER BY 1,2,3"
  printf 'PASS: disposable restore and ordered migration rehearsal completed.\n'
)
```

If any migration marker is present or a DDL statement fails, stop and report only the marker or sanitized SQL error. Review full definitions against the candidate and derive a reduced manifest before retrying. The loop is only for a clone with all eight increments absent. Review recovered counts and invariant checks against the synthetic staging baseline. The attendance migration intentionally obsoletes queued post-service jobs without completion evidence. Separately verify DDL privileges, application-role access and representative appointment behavior on the rehearsal path.

For a failed hosted cutover, close staging ingress and stop writers. Keep committed compatible schema and recover to a verified strict-TLS-compatible app release if available. Otherwise keep staging offline. Any hosted data restore requires separate authorization, reconciliation of writes after the backup, and first proving recovery on a disposable target. The recorded active revision is a rollback reference, not an approved way to reopen staging with weaker TLS.
