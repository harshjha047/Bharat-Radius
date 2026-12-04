#!/usr/bin/env bash
# Add the standby's MongoDB to replica set rs-isp as a hidden, non-voting member (run on the primary, quiet hour,
# after `standby-setup.sh mongo` on the standby):   sudo bash deploy/ubuntu/standby/mongo-join.sh
# 1. Members get host names that work from both servers: mongo-a (this host, a network alias of isp-mongo) and
#    mongo-b (the standby, through the tunnel). Recreating isp-mongo with the alias = a few seconds of API reconnects.
# 2. rs.reconfig renames this member isp-mongo:27017 → mongo-a:27017 (no data change).
# 3. rs.add mongo-b:27017 with priority 0, votes 0, hidden: it never becomes primary on its own, never slows writes,
#    and the app never reads from it. It copies everything once, then follows the oplog.
# Undo: rs.remove("mongo-b:27017") (and optionally rename back). Idempotent.
set -Eeuo pipefail
LOG_TAG=mongo-join
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR
need_root
[[ "$(role)" == primary ]] || die "run primary-setup.sh first"
SETTINGS=/etc/isp-app/settings.env
ENV="$REPO_DIR/deploy/ubuntu/app/.env"
COMPOSE=(docker compose -f "$REPO_DIR/deploy/ubuntu/app/docker-compose.yml")

wg_wait_peer "$STANDBY_WG" || die "standby $STANDBY_WG not reachable through the tunnel"
timeout 5 bash -c "exec 3<>/dev/tcp/$STANDBY_WG/27017" 2>/dev/null \
  || die "MongoDB on the standby ($STANDBY_WG:27017) not reachable: run 'standby-setup.sh mongo' there"

if [[ "$(sed -n 's/^MONGO_SELF_NAME=//p' "$SETTINGS")" != mongo-a ]]; then
  log "recreating isp-mongo with the mongo-a alias and the mongo-b host entry (API reconnects for a few seconds)"
  for f in "$SETTINGS" "$ENV"; do
    set_kv "$f" MONGO_SELF_NAME mongo-a
    set_kv "$f" MONGO_PEER_NAME mongo-b
    set_kv "$f" MONGO_PEER_ADDR "$STANDBY_WG"
    set_kv "$f" MONGO_PEER_BIND "$PRIMARY_WG"
  done
  "${COMPOSE[@]}" up -d --wait mongo
fi

hello() { docker exec isp-mongo mongosh --quiet --host "$1" --eval 'db.hello().setName || db.hello().ok' 2>/dev/null; }
[[ -n "$(hello mongo-a:27017)" ]] || die "isp-mongo cannot reach itself as mongo-a:27017"
[[ -n "$(hello mongo-b:27017)" ]] || die "isp-mongo cannot reach the standby as mongo-b:27017"
docker exec isp-api node -e "require('dns').lookup('mongo-a', e => process.exit(e ? 1 : 0))" \
  || die "isp-api cannot resolve mongo-a: is it on the 'internal' network?"

log "replica set: rename this member to mongo-a:27017"
msh --eval '
  const c = rs.conf(), me = c.members.find(m => m.host === "isp-mongo:27017");
  if (me) { me.host = "mongo-a:27017"; c.version++; rs.reconfig(c); print("renamed"); } else print("already named");'
for _ in $(seq 1 30); do [[ "$(msh --eval 'db.hello().isWritablePrimary')" == true ]] && break; sleep 1; done

log "replica set: add mongo-b:27017 (hidden, priority 0, votes 0)"
msh --eval '
  if (!rs.conf().members.some(m => m.host === "mongo-b:27017")) {
    rs.add({ host: "mongo-b:27017", priority: 0, votes: 0, hidden: true }); print("added");
  } else print("already a member");'

log "waiting for the initial sync (SECONDARY)"
state=""
for _ in $(seq 1 120); do
  state="$(msh --eval 'rs.status().members.find(m => m.name === "mongo-b:27017").stateStr')"
  [[ $state == SECONDARY ]] && break
  sleep 5
done
[[ $state == SECONDARY ]] || die "mongo-b is '$state' after 10 minutes: check 'docker logs isp-mongo' on both hosts"
msh --eval 'rs.status().members.forEach(m => print(m.name, m.stateStr, m.optimeDate))'
health="$(docker exec isp-api node -e "fetch('http://127.0.0.1:4100/healthz').then(r => r.text()).then(console.log)" || true)"
grep -q '"status":"ok"' <<<"$health" || die "API not healthy after the change: $health"
log "done: MongoDB replicates to the standby; API healthy"
