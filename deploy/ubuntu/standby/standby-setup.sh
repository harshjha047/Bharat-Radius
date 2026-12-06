#!/usr/bin/env bash
# Standby side (run on acs-prod). Order: init → (primary-setup.sh on the primary) → clean → join → mongo
#   sudo bash standby-setup.sh init                        keys + packages; prints what primary-setup.sh needs
#   sudo CONFIRM=yes bash standby-setup.sh clean           final local backup, then remove the old isp-platform data
#                                                          (PostgreSQL clusters, "isp" containers + volumes, /etc/isp-*).
#                                                          Other Docker projects (GenieACS) are not touched.
#   sudo [TUNNEL_MODE=primary-listens] bash standby-setup.sh join <bundle> <primary-wg-pubkey> [primary-public-ip]
#                                                          tunnel, PostgreSQL 18 streaming replica, FreeRADIUS standby
#   sudo bash standby-setup.sh mongo                       start the empty MongoDB member; then mongo-join.sh on the primary
#   sudo bash standby-setup.sh status
# primary-public-ip: br-prod's public address (1:1 NAT, in and out); default $PRIMARY_PUBLIC_IP (151.158.118.179).
#   standby-listens (default): only this address may reach UDP 51820 here. primary-listens: this host dials it.
# Before this script: retire-stale.sh (old stack off) and collation-migrate.sh on the primary. Order: docs/runbooks/standby.md.
set -Eeuo pipefail
LOG_TAG=standby
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

PG_VER=18
PGDATA=/var/lib/postgresql/$PG_VER/main
CMD="${1:-}"; shift || true
need_root
[[ "$(role)" != primary ]] || die "this host is the primary"

pg_repo() {
  apt-cache policy "postgresql-$PG_VER" 2>/dev/null | grep -q 'Candidate: [0-9]' && return 0
  log "adding the PostgreSQL (PGDG) apt repository for PostgreSQL $PG_VER"
  apt-get install -y -qq curl ca-certificates >/dev/null
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  . /etc/os-release
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $VERSION_CODENAME-pgdg main" \
    >/etc/apt/sources.list.d/pgdg.list
  apt-get update -qq
}

cmd_init() {
  . /etc/os-release
  [[ $ID == ubuntu ]] || die "Ubuntu required"
  command -v docker >/dev/null || die "docker not installed"
  apt-get update -qq
  apt-get install -y -qq wireguard-tools age >/dev/null
  pg_repo
  wg_keys
  [[ -s $STATE/age.key ]] || age-keygen -o "$STATE/age.key" 2>/dev/null
  chmod 0600 "$STATE/age.key"
  local pub; pub="$(age-keygen -y "$STATE/age.key")"
  local ip; ip="$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')"
  cat <<EOF

Standby keys ready. On the primary (br-prod), in ~/isp-platform:
  sudo bash deploy/ubuntu/standby/primary-setup.sh $(cat "$STATE/wg.pub") <this-host-public-ip> $pub

This host's address on its default route is $ip (use the public IP routers and br-prod reach: $STANDBY_PUBLIC_IP).
Add TUNNEL_MODE=primary-listens in front of that command if NetForChoice still blocks inbound UDP $WG_PORT here.
EOF
}

cmd_clean() {
  [[ ${CONFIRM:-} == yes ]] || die "removes this host's isp-platform databases and containers: rerun with CONFIRM=yes"
  local ts dir; ts="$(date +%Y%m%d-%H%M%S)"; dir=/var/backups/isp-standby-clean/$ts
  install -d -m 0700 "$dir"
  log "final backup to $dir"
  if runuser -u postgres -- pg_isready -q 2>/dev/null; then
    runuser -u postgres -- pg_dumpall | gzip >"$dir/pg_dumpall.sql.gz"
  fi
  if docker ps -a --format '{{.Names}}' | grep -qx isp-mongo; then
    docker start isp-mongo >/dev/null 2>&1 || true; sleep 5
    docker exec isp-mongo sh -c 'c=$(mktemp); printf "password: %s\n" "$(cat /etc/mongo/root_pw)" >"$c"
      mongodump --quiet --config "$c" --username root --authenticationDatabase admin --archive --gzip; rc=$?; rm -f "$c"; exit $rc' \
      >"$dir/mongo.archive.gz" || log "mongodump failed (kept going): $dir/mongo.archive.gz may be empty"
  fi
  tar -C / -czf "$dir/etc.tgz" --ignore-failed-read etc/isp-radius etc/isp-app etc/isp-backup 2>/dev/null || true
  log "backup: $(du -sh "$dir" | cut -f1). Copy it off this host if any of it matters."

  log "stopping isp-platform services"
  for u in $( { systemctl list-units --all --plain --no-legend 'isp-*'; systemctl list-unit-files --no-legend 'isp-*'; } | awk '{print $1}' | sort -u); do
    systemctl disable --now "$u" >/dev/null 2>&1 || true
  done
  systemctl stop freeradius freeradius-staging 2>/dev/null || true
  systemctl disable freeradius-staging 2>/dev/null || true
  log "removing the isp containers and volumes (Docker project \"isp\" only)"
  docker ps -a --filter label=com.docker.compose.project=isp -q | xargs -r docker rm -f >/dev/null
  docker volume ls --filter label=com.docker.compose.project=isp -q | xargs -r docker volume rm >/dev/null
  log "dropping PostgreSQL clusters"
  local c
  for c in /etc/postgresql/*/main; do
    [[ -d $c ]] || continue
    pg_dropcluster --stop "$(basename "$(dirname "$c")")" main
  done
  rm -rf /etc/isp-radius /etc/isp-app /var/lib/isp-radius /etc/freeradius-staging
  log "clean. Next: standby-setup.sh join <bundle> <primary-wg-pubkey>"
}

cmd_join() {
  local bundle="${1:-}" pkey="${2:-}" psrc="${3:-$PRIMARY_PUBLIC_IP}" mode
  [[ -s $bundle ]] && valid_wg_key "$pkey" && valid_ipv4 "$psrc" \
    || die "usage: $0 join <standby-bundle.tar.age> <primary-wg-pubkey> [primary-public-ip]"
  mode="${TUNNEL_MODE:-$(tunnel_get TUNNEL_MODE)}"; mode="${mode:-standby-listens}"
  valid_tunnel_mode "$mode" || die "TUNNEL_MODE must be standby-listens or primary-listens"
  [[ -s $STATE/age.key ]] || die "run '$0 init' first"
  [[ ! -s /etc/isp-radius/production.env || -e $STATE/unpacked ]] \
    || die "/etc/isp-radius exists from an earlier install: run '$0 clean' first"
  pg_repo

  log "unpacking secrets"
  age -d -i "$STATE/age.key" "$bundle" | tar -C / -xzf -
  touch "$STATE/unpacked"
  mv -f /etc/isp-app/settings.env /etc/isp-app/settings.primary.env 2>/dev/null || true
  chown 999:999 /etc/isp-app/mongo.keyfile /etc/isp-app/mongo_root_pw
  chmod 0400 /etc/isp-app/mongo.keyfile /etc/isp-app/mongo_root_pw

  tunnel_apply standby "$STANDBY_WG" "$PRIMARY_WG" "$pkey" "$psrc" "$mode"
  set_role standby "$PRIMARY_WG"
  wg_wait_peer "$PRIMARY_WG" || die "primary $PRIMARY_WG not reachable through the tunnel ($mode: did primary-setup.sh run with the same TUNNEL_MODE? UDP $WG_PORT open at the listening side's provider?)"
  log "tunnel up"

  log "PostgreSQL $PG_VER + FreeRADIUS (install.sh, standby role)"
  # clean dropped the clusters; the package only creates one on its first install.
  if dpkg -s "postgresql-$PG_VER" >/dev/null 2>&1 && [[ ! -d /etc/postgresql/$PG_VER/main ]]; then
    pg_createcluster "$PG_VER" main --start >/dev/null
  fi
  PG_VER=$PG_VER RADIUS_ROLE=standby STANDBY_PEER='' PG_TLS_HOSTNAME="$(hostname)" \
    bash "$REPO_DIR/radius/scripts/install.sh" production

  if [[ "$(runuser -u postgres -- psql -XtAc 'SELECT pg_is_in_recovery()')" != t ]]; then
    log "copying the primary's database (pg_basebackup over the tunnel)"
    local pw home
    pw="$(sed -n 's/^REPLICATOR_PASSWORD=//p' /etc/isp-radius/replication.env)"
    home="$(getent passwd postgres | cut -d: -f6)"
    # Password in the postgres user's passfile, never in postgresql.auto.conf.
    printf '%s:5432:replication:replicator:%s\n' "$PRIMARY_WG" "$pw" >"$home/.pgpass"
    chown postgres:postgres "$home/.pgpass"; chmod 0600 "$home/.pgpass"
    systemctl stop freeradius
    systemctl stop "postgresql@$PG_VER-main"
    mv "$PGDATA" "$PGDATA.pre-standby-$(date +%Y%m%d%H%M%S)"
    install -d -o postgres -g postgres -m 0700 "$PGDATA"
    runuser -u postgres -- pg_basebackup -D "$PGDATA" -X stream -S standby -R -P \
      -d "host=$PRIMARY_WG user=replicator sslmode=verify-ca sslrootcert=/etc/isp-radius/tls/ca.crt"
    systemctl start "postgresql@$PG_VER-main"
    for _ in $(seq 1 30); do runuser -u postgres -- pg_isready -q && break; sleep 1; done
    [[ "$(runuser -u postgres -- psql -XtAc 'SELECT pg_is_in_recovery()')" == t ]] || die "PostgreSQL did not start as a replica"
    rm -rf "$PGDATA".pre-standby-*
    log "rendering the standby FreeRADIUS config (install.sh again, now on the replica)"
    bash "$REPO_DIR/radius/scripts/install.sh" production
  fi
  date -u +%FT%TZ >"$STATE/joined"
  cmd_status
}

cmd_mongo() {
  [[ "$(role)" == standby ]] || die "run '$0 join' first"
  local compose="$REPO_DIR/deploy/ubuntu/app/docker-compose.yml" env="$REPO_DIR/deploy/ubuntu/app/.env" image
  image="$(sed -n 's/^MONGO_IMAGE=//p' /etc/isp-app/settings.primary.env 2>/dev/null)"
  set_kv "$env" MONGO_IMAGE "${image:-mongo:8.0}"
  set_kv "$env" MONGO_SELF_NAME mongo-b
  set_kv "$env" MONGO_PEER_NAME mongo-a
  set_kv "$env" MONGO_PEER_ADDR "$PRIMARY_WG"
  set_kv "$env" MONGO_PEER_BIND "$STANDBY_WG"
  set_kv "$env" EDGE_NETWORK edge
  docker network inspect edge >/dev/null 2>&1 || docker network create edge >/dev/null
  log "starting an empty MongoDB member (same keyfile, no users: they replicate from the primary)"
  docker compose -f "$compose" up -d --wait mongo
  log "listening on $STANDBY_WG:27017. Next, on the primary: sudo bash deploy/ubuntu/standby/mongo-join.sh"
}

cmd_status() {
  echo "role:       $(role)"
  local hs; hs="$(wg show "$WG_IF" latest-handshakes 2>/dev/null | awk '{print $2}')"
  if [[ ${hs:-0} -gt 0 ]]; then echo "tunnel:     handshake $(( $(date +%s) - hs ))s ago"; else echo "tunnel:     no handshake"; fi
  echo "postgres:   $(runuser -u postgres -- psql -XtAc "SELECT CASE WHEN pg_is_in_recovery() THEN 'replica, ' || coalesce((SELECT status FROM pg_stat_wal_receiver), 'not receiving') || ', lag ' || coalesce(round(extract(epoch FROM now() - pg_last_xact_replay_timestamp()))::text || 's', 'n/a') ELSE 'PRIMARY (not a replica!)' END" 2>/dev/null || echo down)"
  echo "freeradius: $(systemctl is-active freeradius 2>/dev/null)"
  if docker ps --format '{{.Names}}' | grep -qx isp-mongo; then
    echo "mongo:      $(msh --eval 'const s = rs.status(); s.myState === 2 ? "SECONDARY" : "state " + s.myState' 2>/dev/null || echo "running, not joined yet (mongo-join.sh on the primary)")"
  else
    echo "mongo:      not started (standby-setup.sh mongo)"
  fi
}

case "$CMD" in
  init) cmd_init ;;
  clean) cmd_clean ;;
  join) cmd_join "$@" ;;
  mongo) cmd_mongo ;;
  status) cmd_status ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
