#!/usr/bin/env bash
# Replication metrics on the primary for the node exporter textfile collector (isp-standby-status.timer, every 30 s).
#   isp_standby_pg_connected            1 = the standby streams WAL from this host
#   isp_standby_pg_replay_lag_seconds   how far behind the standby replays
#   isp_standby_pg_slot_retained_bytes  WAL kept here for the standby (capped by max_slot_wal_keep_size)
#   isp_standby_mongo_configured        1 = a hidden member is in the replica set (mongo-join.sh ran)
#   isp_standby_mongo_ok                1 = that member is SECONDARY
#   isp_standby_mongo_lag_seconds       its oplog delay behind the primary
set -uo pipefail
OUT_DIR="${TEXTFILE_DIR:-/var/lib/prometheus/node-exporter}"
OUT="$OUT_DIR/isp_standby.prom"
PEER="${PEER:-10.98.0.2}"
q() { runuser -u postgres -- psql -XtA -F' ' -c "$1" 2>/dev/null; }

read -r connected lag <<<"$(q "SELECT count(*), coalesce(max(extract(epoch FROM replay_lag)), 0)
  FROM pg_stat_replication WHERE client_addr = '$PEER' AND state = 'streaming'")"
retained="$(q "SELECT coalesce(max(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), 0)::bigint
  FROM pg_replication_slots WHERE slot_name = 'standby'")"

mongo="$(docker exec isp-mongo sh -c 'mongosh --quiet -u root -p "$(cat /etc/mongo/root_pw)" --authenticationDatabase admin --eval "
  const s = rs.status(), p = s.members.find(m => m.state === 1), h = s.members.find(m => m.state !== 1 && m.name.startsWith(\"mongo-b\"));
  print(h ? [1, h.state === 2 ? 1 : 0, Math.max(0, (p.optimeDate - h.optimeDate) / 1000)].join(\" \") : \"0 0 0\")"' 2>/dev/null)"
read -r m_conf m_ok m_lag <<<"${mongo:-0 0 0}"

tmp="$(mktemp "$OUT_DIR/.isp_standby.XXXXXX")"
cat >"$tmp" <<EOF
# HELP isp_standby_pg_connected Standby streaming WAL from this primary.
# TYPE isp_standby_pg_connected gauge
isp_standby_pg_connected ${connected:-0}
# TYPE isp_standby_pg_replay_lag_seconds gauge
isp_standby_pg_replay_lag_seconds ${lag:-0}
# TYPE isp_standby_pg_slot_retained_bytes gauge
isp_standby_pg_slot_retained_bytes ${retained:-0}
# TYPE isp_standby_mongo_configured gauge
isp_standby_mongo_configured ${m_conf:-0}
# TYPE isp_standby_mongo_ok gauge
isp_standby_mongo_ok ${m_ok:-0}
# TYPE isp_standby_mongo_lag_seconds gauge
isp_standby_mongo_lag_seconds ${m_lag:-0}
EOF
chmod 0644 "$tmp"; mv "$tmp" "$OUT"
