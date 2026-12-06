#!/usr/bin/env bash
# One-time move of the RADIUS database from the OS (libc) collation to PostgreSQL's builtin C.UTF-8 provider, so
# sorting and text indexes behave the same on Ubuntu 26.04 (br-prod) and 24.04 (acs-prod). Run on the PRIMARY, in a
# quiet hour, BEFORE the standby replica is built (HA Part 1, task 1.7):
#   sudo bash deploy/ubuntu/standby/collation-migrate.sh                 dry run: preflight + plan, changes nothing
#   sudo bash deploy/ubuntu/standby/collation-migrate.sh --apply         migrate (FreeRADIUS down ~1-3 min for 130 MB)
#   sudo bash deploy/ubuntu/standby/collation-migrate.sh --rollback [--apply]   put the old database back
#   sudo bash deploy/ubuntu/standby/collation-migrate.sh --drop-old [--apply]   drop <db>_old (after 7 days)
#   --instance staging   radius_staging instead of radius (default production)
# --apply: preflight (PostgreSQL >= 17, disk, C.UTF-8, no replica attached) → stop the isp-radius-* housekeeping
# timers (wait for running jobs), FreeRADIUS and isp-workers; block new connections → count rows → pg_dump →
# CREATE DATABASE <db>_new (builtin C.UTF-8, template0) → pg_restore → re-apply owner, grants, ALTER DATABASE/ROLE …
# IN DATABASE settings (pg_db_role_setting: pg_dump does not carry them) → compare row counts, functions, indexes →
# ANALYZE → swap names (<db> → <db>_old, <db>_new → <db>) → login test as the FreeRADIUS and app roles → start
# exactly what was stopped.
# Any failure before the swap leaves <db> untouched and restarts what was stopped; a failed login test swaps back.
# Idempotent: a database already on the builtin provider is left alone; a second migration is refused while <db>_old
# exists. Sessions on the routers stay up; logins and accounting pause while FreeRADIUS is stopped.
set -Eeuo pipefail
LOG_TAG=collation
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

INSTANCE=production; ACTION=migrate; APPLY=0
while (($#)); do
  case "$1" in
    --apply) APPLY=1 ;;
    --rollback) ACTION=rollback ;;
    --drop-old) ACTION=drop-old ;;
    --instance) INSTANCE="${2:-}"; shift ;;
    -h | --help) sed -n '2,19p' "$0"; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
  shift
done
case "$INSTANCE" in
  production) DB=radius; FR_ROLE=fr_radius; APP_ROLE=app_radius; SERVICE=freeradius ;;
  staging) DB=radius_staging; FR_ROLE=fr_radius_staging; APP_ROLE=app_radius_staging; SERVICE=freeradius-staging ;;
  *) die "--instance must be production or staging" ;;
esac
NEW="${DB}_new"; OLD="${DB}_old"
ETC_DIR="${ETC_DIR:-/etc/isp-radius}"
WORK_DIR="${WORK_DIR:-/var/lib/isp-radius/collation-migrate}"
DUMP_DIR="${DUMP_DIR:-/var/backups/isp-radius}"
KEEP_DAYS=7
TS="$(date +%Y%m%d-%H%M%S)"
PG_RUN=(runuser -u postgres --)

# ------------------------------------------------------------------ services
# Writers to stop: FreeRADIUS, isp-workers, and the housekeeping timers (they write as postgres, which ignores
# CONNECTION LIMIT 0, so a write could land in the old database after pg_dump).
WORKERS_STOPPED=0; FR_STOPPED=0
fr_stop() {
  # shellcheck disable=SC2046
  if ! timers_stop $(radius_timers "$INSTANCE"); then
    timers_start
    die "a housekeeping job did not finish within ${TIMER_WAIT_SECS:-60} s: nothing changed, timers restarted; retry in a minute"
  fi
  if systemctl is-active -q "$SERVICE" 2>/dev/null; then systemctl stop "$SERVICE"; FR_STOPPED=1; log "stopped $SERVICE"; fi
  if command -v docker >/dev/null && [[ "$(docker inspect -f '{{.State.Running}}' isp-workers 2>/dev/null)" == true ]]; then
    docker stop isp-workers >/dev/null; WORKERS_STOPPED=1; log "stopped isp-workers (outbox retries what it missed)"
  fi
}
fr_start() {
  if ((FR_STOPPED)); then systemctl start "$SERVICE" && log "started $SERVICE"; FR_STOPPED=0; fi
  if ((WORKERS_STOPPED)); then docker start isp-workers >/dev/null && log "started isp-workers"; WORKERS_STOPPED=0; fi
  timers_start
}
# Tests source the script up to here to exercise fr_stop / fr_start with stand-ins.
[[ ${COLLATION_SOURCE_ONLY:-0} != 1 ]] || return 0

need_root

q() { "${PG_RUN[@]}" psql -XtA -v ON_ERROR_STOP=1 -d "${2:-postgres}" -c "$1"; }
qf() { "${PG_RUN[@]}" psql -X -q -v ON_ERROR_STOP=1 -d "${1:-postgres}"; }
db_exists() { [[ "$(q "SELECT 1 FROM pg_database WHERE datname = '$1'")" == 1 ]]; }
pgbin() { local b="$PG_BIN/$1"; [[ -x $b ]] || b="$1"; printf '%s' "$b"; }

"${PG_RUN[@]}" psql -XtAc 'SELECT 1' >/dev/null 2>&1 || die "PostgreSQL is not answering (systemctl status postgresql)"
PG_NUM="$(q 'SHOW server_version_num')"; PG_MAJOR=$((PG_NUM / 10000))
PG_BIN="${PG_BIN:-/usr/lib/postgresql/$PG_MAJOR/bin}"
[[ "$(q 'SELECT pg_is_in_recovery()')" == f ]] || die "this PostgreSQL is a replica: run on the primary"

provider() { q "SELECT datlocprovider FROM pg_database WHERE datname = '$1'"; }
size_bytes() { q "SELECT pg_database_size('$1')"; }
free_bytes() { df -PB1 "$1" | awk 'NR == 2 {print $4}'; }
human() { numfmt --to=iec "$1" 2>/dev/null || echo "$1 B"; }

block_connections() { # <db> <limit>
  q "ALTER DATABASE \"$1\" CONNECTION LIMIT $2" >/dev/null
  q "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '$1' AND pid <> pg_backend_pid()" >/dev/null
}

# ------------------------------------------------------------------ catalog snapshots
# Per-table exact row counts (plain tables and partitions).
row_counts() {
  q "SELECT format('%I.%I', n.nspname, c.relname) || ' ' ||
            (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
      ORDER BY 1" "$1"
}
objects() {
  q "SELECT 'functions ' || (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                                WHERE n.nspname NOT IN ('pg_catalog', 'information_schema'))
     UNION ALL SELECT 'indexes ' || (SELECT count(*) FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema'))
     UNION ALL SELECT 'constraints ' || (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
                                WHERE n.nspname NOT IN ('pg_catalog', 'information_schema'))
     UNION ALL SELECT 'extensions ' || (SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension)" "$1"
}

# Statements that give <target> the same owner, grants and settings as <source>. pg_dump (without --create) carries
# none of them: ALTER ROLE … IN DATABASE and ALTER DATABASE … SET live in pg_db_role_setting, grants in datacl.
# Role-wide settings (ALTER ROLE … SET, e.g. app.pw_key from install.sh) are not per-database and stay as they are.
db_settings_sql() { # <source> <target>
  q "WITH d AS (SELECT oid, datdba, datacl FROM pg_database WHERE datname = '$1'),
          s AS (SELECT s.setrole, split_part(c, '=', 1) AS name, substr(c, strpos(c, '=') + 1) AS val
                  FROM pg_db_role_setting s JOIN d ON d.oid = s.setdatabase, unnest(s.setconfig) c),
          v AS (SELECT setrole, name, CASE WHEN name IN ('search_path', 'temp_tablespaces') THEN val ELSE quote_literal(val) END AS val
                  FROM s WHERE name ~ '^[A-Za-z_][A-Za-z0-9_.]*\$')
     SELECT format('ALTER DATABASE %I OWNER TO %I;', '$2', pg_get_userbyid(datdba)) FROM d
     UNION ALL SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC;', '$2')
     UNION ALL SELECT format('GRANT %s ON DATABASE %I TO %s;', a.privilege_type, '$2',
                             CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END)
                 FROM d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee <> d.datdba
     UNION ALL SELECT format('ALTER DATABASE %I SET %s = %s;', '$2', name, val) FROM v WHERE setrole = 0
     UNION ALL SELECT format('ALTER ROLE %I IN DATABASE %I SET %s = %s;', pg_get_userbyid(setrole), '$2', name, val)
                 FROM v WHERE setrole <> 0"
}
# Names only (values may be secrets), for the plan and the log.
settings_report() {
  q "SELECT CASE WHEN s.setrole = 0 THEN 'database ' ELSE 'role ' || pg_get_userbyid(s.setrole) || ' in database ' END
            || split_part(c, '=', 1)
       FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c
      WHERE d.datname = '$DB'
     UNION ALL
     SELECT 'role ' || pg_get_userbyid(s.setrole) || ' (role-wide, unaffected) ' || split_part(c, '=', 1)
       FROM pg_db_role_setting s, unnest(s.setconfig) c
      WHERE s.setdatabase = 0 AND pg_get_userbyid(s.setrole) IN ('$FR_ROLE', '$APP_ROLE')"
}
bad_setting_names() {
  q "SELECT split_part(c, '=', 1) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c
      WHERE d.datname = '$DB' AND split_part(c, '=', 1) !~ '^[A-Za-z_][A-Za-z0-9_.]*\$'"
}

# Log in as an app role over the local socket with its own password (as FreeRADIUS and the API do).
login_test() {
  local env_file=$1 var=$2 role=$3 sql=$4 pw
  [[ -r $env_file ]] || { log "login test as $role skipped: $env_file not found"; return 0; }
  pw="$(sed -n "s/^$var=//p" "$env_file")"
  [[ -n $pw ]] || { log "login test as $role skipped: no $var in $env_file"; return 0; }
  PGPASSWORD="$pw" psql -XtA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$role" -d "$DB" -c "$sql" >/dev/null 2>&1 \
    || PGPASSWORD="$pw" psql -XtA -v ON_ERROR_STOP=1 -h /var/run/postgresql -U "$role" -d "$DB" -c "$sql" >/dev/null
}

# ------------------------------------------------------------------ preflight
preflight() {
  local size need free_pg free_dump datadir
  ((PG_MAJOR >= 17)) || die "PostgreSQL $PG_MAJOR: the builtin locale provider needs 17 or later"
  db_exists "$DB" || die "database $DB does not exist"
  locale -a 2>/dev/null | grep -Eqi '^c\.utf-?8$' || die "the C.UTF-8 OS locale is missing (apt-get install locales)"
  [[ "$(q 'SELECT count(*) FROM pg_stat_replication')" == 0 ]] \
    || die "a replica is attached (pg_stat_replication): migrate before the standby is built, or rebuild it afterwards"
  [[ -z "$(q "SELECT string_agg(slot_name, ',') FROM pg_replication_slots")" ]] \
    || die "replication slot(s) $(q "SELECT string_agg(slot_name, ',') FROM pg_replication_slots") exist: a replica was built from this cluster. Run this before primary-setup.sh, or drop the slots and rebuild the replica afterwards"
  [[ -z "$(bad_setting_names)" ]] || die "unusual setting names in pg_db_role_setting for $DB: $(bad_setting_names)"
  size="$(size_bytes "$DB")"; need=$((size * 3 + 1073741824))
  datadir="$(q 'SHOW data_directory')"
  free_pg="$(free_bytes "$datadir")"; install -d -m 0700 "$DUMP_DIR" "$WORK_DIR"; free_dump="$(free_bytes "$DUMP_DIR")"
  ((free_pg >= need)) || die "need $(human "$need") free for $datadir (2 copies + headroom), have $(human "$free_pg")"
  ((free_dump >= size + 536870912)) || die "need $(human $((size + 536870912))) free in $DUMP_DIR for the dump, have $(human "$free_dump")"
  log "preflight ok: PostgreSQL $PG_MAJOR, $DB $(human "$size"), free $(human "$free_pg") (data) / $(human "$free_dump") (dump)"
}

# ------------------------------------------------------------------ migrate
SWAPPED=0; NEW_CREATED=0; OLD_LIMIT=-1
on_fail() {
  local rc=$?
  trap - ERR
  printf '\033[1;31m[%s] ERROR:\033[0m failed at line %s: %s\n' "$LOG_TAG" "${BASH_LINENO[0]}" "$BASH_COMMAND" >&2
  if ((SWAPPED == 0)); then
    log "restoring: $DB unchanged"
    q "ALTER DATABASE \"$DB\" CONNECTION LIMIT $OLD_LIMIT" >/dev/null 2>&1 || true
    ((NEW_CREATED)) && q "DROP DATABASE IF EXISTS \"$NEW\" WITH (FORCE)" >/dev/null 2>&1
  fi
  fr_start || true
  exit "$rc"
}

migrate() {
  if db_exists "$DB" && [[ "$(provider "$DB")" == b ]]; then
    log "$DB already uses the builtin provider ($(q "SELECT datlocale FROM pg_database WHERE datname = '$DB'")): nothing to do"
    [[ -s $WORK_DIR/$DB.done ]] && log "migrated $(cat "$WORK_DIR/$DB.done"); $OLD kept until --drop-old"
    exit 0
  fi
  if db_exists "$OLD"; then
    die "$OLD exists from an earlier run but $DB is not builtin: inspect, then --rollback or drop $OLD by hand"
  fi
  preflight
  echo
  echo "Plan for $DB ($INSTANCE):"
  echo "  now: provider $(provider "$DB") ($(q "SELECT datcollate FROM pg_database WHERE datname = '$DB'")), $(q "SELECT count(*) FROM pg_stat_activity WHERE datname = '$DB'") connection(s)"
  echo "  settings to carry over:"
  settings_report | sed 's/^/    /'
  echo "  housekeeping timers: $(radius_timers "$INSTANCE" | tr '\n' ' ')"
  echo "  stop those timers, $SERVICE and isp-workers, dump to $DUMP_DIR/collation-$DB-$TS.pgdump, restore into $NEW (builtin C.UTF-8),"
  echo "  verify, rename $DB → $OLD and $NEW → $DB, login test, start $SERVICE. $OLD is kept $KEEP_DAYS days."
  if db_exists "$NEW"; then echo "  $NEW exists (an interrupted earlier run): it is dropped first"; fi
  if ((!APPLY)); then echo; log "dry run: nothing changed. Rerun with --apply in a quiet hour."; exit 0; fi

  trap on_fail ERR
  local dump="$DUMP_DIR/collation-$DB-$TS.pgdump" before after
  q "DROP DATABASE IF EXISTS \"$NEW\" WITH (FORCE)" >/dev/null
  OLD_LIMIT="$(q "SELECT datconnlimit FROM pg_database WHERE datname = '$DB'")"
  fr_stop
  block_connections "$DB" 0
  log "counting rows in $DB"
  before="$(row_counts "$DB")"; printf '%s\n' "$before" >"$WORK_DIR/$DB.counts.$TS"
  log "pg_dump $DB → $dump"
  "${PG_RUN[@]}" "$(pgbin pg_dump)" -Fc -d "$DB" >"$dump"
  chmod 0600 "$dump"
  log "CREATE DATABASE $NEW (builtin C.UTF-8, template0)"
  q "CREATE DATABASE \"$NEW\" WITH TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'
       LOCALE 'C.UTF-8' CONNECTION LIMIT 0" >/dev/null
  NEW_CREATED=1
  log "pg_restore into $NEW"
  "${PG_RUN[@]}" "$(pgbin pg_restore)" --exit-on-error --single-transaction -d "$NEW" <"$dump"
  log "owner, grants and per-database settings"
  db_settings_sql "$DB" "$NEW" | qf postgres
  log "verifying"
  after="$(row_counts "$NEW")"
  if [[ "$before" != "$after" ]]; then
    diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") >&2 || true
    false # row counts differ
  fi
  [[ "$(objects "$DB")" == "$(objects "$NEW")" ]] || { diff <(objects "$DB") <(objects "$NEW") >&2 || true; false; }
  [[ "$(db_settings_sql "$DB" x)" == "$(db_settings_sql "$NEW" x)" ]] || { log "settings differ after re-apply"; false; }
  [[ "$(q 'SELECT radius_nas_hash()' "$DB")" == "$(q 'SELECT radius_nas_hash()' "$NEW")" ]]
  log "rows: $(wc -l <<<"$after") tables match; $(objects "$NEW" | tr '\n' ' ')"
  log "ANALYZE $NEW (planner statistics are not in the dump)"
  q "ANALYZE" "$NEW" >/dev/null

  log "swapping: $DB → $OLD, $NEW → $DB"
  q "ALTER DATABASE \"$DB\" RENAME TO \"$OLD\"" >/dev/null
  q "ALTER DATABASE \"$NEW\" RENAME TO \"$DB\"" >/dev/null
  SWAPPED=1
  q "ALTER DATABASE \"$DB\" CONNECTION LIMIT $OLD_LIMIT" >/dev/null
  q "COMMENT ON DATABASE \"$OLD\" IS 'collation-migrate $TS: libc original, drop after $(date -d "+$KEEP_DAYS days" +%F)'" >/dev/null
  printf '%s (dump %s)\n' "$TS" "$dump" >"$WORK_DIR/$DB.done"
  echo "$OLD_LIMIT" >"$WORK_DIR/$DB.limit"
  trap - ERR

  if ! login_test "$ETC_DIR/$INSTANCE.env" PGPASSWORD "$FR_ROLE" \
      "SELECT radius_pw_key() IS NOT NULL, radius_online_count('127.0.0.2', '__collation_probe__'), (SELECT count(*) FROM nas)" \
    || ! login_test "$ETC_DIR/$INSTANCE.app.env" APP_DB_PASSWORD "$APP_ROLE" 'SELECT 1'; then
    log "login test FAILED on the new $DB: swapping back"
    q "ALTER DATABASE \"$DB\" RENAME TO \"${DB}_failed_$TS\"" >/dev/null
    q "ALTER DATABASE \"$OLD\" RENAME TO \"$DB\"" >/dev/null
    q "ALTER DATABASE \"$DB\" CONNECTION LIMIT $OLD_LIMIT" >/dev/null
    q "COMMENT ON DATABASE \"$DB\" IS NULL" >/dev/null
    rm -f "$WORK_DIR/$DB.done" "$WORK_DIR/$DB.limit"
    fr_start
    die "rolled back; the new copy is kept as ${DB}_failed_$TS for inspection"
  fi
  fr_start
  if [[ $INSTANCE == production ]] && command -v docker >/dev/null && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx isp-api; then
    if docker exec isp-api node -e "fetch('http://127.0.0.1:4100/healthz').then(r => r.text()).then(console.log)" 2>/dev/null \
      | grep -q '"status":"ok"'; then log "API healthy"
    else log "API not healthy yet: its pool reconnects on its own; else docker restart isp-api"; fi
  fi
  cat <<EOF

Done: $DB now uses builtin C.UTF-8 ($(q "SELECT datlocprovider::text || ' ' || coalesce(datlocale, '') FROM pg_database WHERE datname = '$DB'")).
Check: a test login (sudo /opt/isp-radius/scripts/probe.sh run), accounting rows arriving, panel session lists.
Rollback (before the replica is built; accounting since the swap is lost):
  sudo bash $0 --instance $INSTANCE --rollback --apply
After $KEEP_DAYS days: sudo bash $0 --instance $INSTANCE --drop-old --apply
EOF
}

# ------------------------------------------------------------------ rollback / drop-old
rollback() {
  db_exists "$OLD" || die "$OLD does not exist: nothing to roll back to"
  local limit; limit="$(cat "$WORK_DIR/$DB.limit" 2>/dev/null || echo -1)"
  [[ $limit =~ ^-?[0-9]+$ ]] || limit=-1
  [[ "$(q 'SELECT count(*) FROM pg_stat_replication')" == 0 ]] \
    || log "WARNING: a replica is attached; it follows the rename (physical replication)"
  echo "Rollback plan: stop $SERVICE, isp-workers and the housekeeping timers, rename $DB → ${DB}_rolledback_$TS,"
  echo "  $OLD → $DB (connection limit $limit, as before the migration), start what was stopped."
  echo "Rows written to $DB since the migration (accounting, auth log) stay only in ${DB}_rolledback_$TS."
  ((APPLY)) || { log "dry run: rerun with --rollback --apply"; exit 0; }
  trap 'fr_start; die "rollback failed at line $LINENO: $BASH_COMMAND"' ERR
  fr_stop
  block_connections "$DB" 0
  q "ALTER DATABASE \"$DB\" RENAME TO \"${DB}_rolledback_$TS\"" >/dev/null
  q "ALTER DATABASE \"$OLD\" RENAME TO \"$DB\"" >/dev/null
  q "ALTER DATABASE \"$DB\" CONNECTION LIMIT $limit" >/dev/null
  q "COMMENT ON DATABASE \"$DB\" IS NULL" >/dev/null
  rm -f "$WORK_DIR/$DB.done" "$WORK_DIR/$DB.limit"
  fr_start
  log "rolled back: $DB is the libc original again; the builtin copy is ${DB}_rolledback_$TS (drop it when done)"
}

drop_old() {
  db_exists "$OLD" || { log "$OLD does not exist: nothing to drop"; exit 0; }
  [[ "$(provider "$DB")" == b ]] || die "$DB is not on the builtin provider: refusing to drop $OLD"
  local done_ts age_days
  done_ts="$(awk '{print $1}' "$WORK_DIR/$DB.done" 2>/dev/null || true)"
  if [[ -n $done_ts ]]; then
    age_days=$(( ($(date +%s) - $(date -d "${done_ts:0:8} ${done_ts:9:2}:${done_ts:11:2}" +%s)) / 86400 ))
    ((age_days >= KEEP_DAYS || ${FORCE:-0} == 1)) || die "$OLD is $age_days day(s) old; kept $KEEP_DAYS days (FORCE=1 to override)"
  fi
  echo "Drop $OLD ($(human "$(size_bytes "$OLD")"))."
  ((APPLY)) || { log "dry run: rerun with --drop-old --apply"; exit 0; }
  q "DROP DATABASE \"$OLD\" WITH (FORCE)" >/dev/null
  log "dropped $OLD"
}

case "$ACTION" in
  migrate) migrate ;;
  rollback) rollback ;;
  drop-old) drop_old ;;
esac
