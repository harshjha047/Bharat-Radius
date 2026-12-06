#!/usr/bin/env bash
# Primary side of the standby (run on br-prod, after `standby-setup.sh init` on the standby printed its keys):
#   sudo [TUNNEL_MODE=primary-listens] bash deploy/ubuntu/standby/primary-setup.sh <standby-wg-pubkey> <standby-public-ip> <standby-age-pubkey>
# 1. WireGuard tunnel to the standby. Default (standby-listens): this side dials out, so NAT in front of it is fine.
#    primary-listens (NetForChoice blocks UDP 51820): this side listens on UDP 51820 for <standby-public-ip>;
#    V-Connect must forward inbound UDP 51820 to br-prod.
# 2. PostgreSQL accepts replication from the standby's tunnel address (slot "standby"). pg_hba change = reload only.
#    install.sh restarts FreeRADIUS at the end (a few seconds): run in a quiet hour.
# 3. Encrypted bundle of the secrets the standby needs, for the standby's age key only: ~/standby-bundle.tar.age.
# 4. Replication metrics for Prometheus (isp-standby-status.timer, every 30 s).
# MongoDB joins separately (mongo-join.sh, quiet hour). Idempotent.
set -Eeuo pipefail
LOG_TAG=primary
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

need_root
STANDBY_KEY="${1:-}"; STANDBY_IP="${2:-}"; STANDBY_AGE="${3:-}"
valid_wg_key "$STANDBY_KEY" && valid_ipv4 "$STANDBY_IP" && [[ $STANDBY_AGE =~ ^age1[0-9a-z]{58}$ ]] \
  || die "usage: $0 <standby-wg-pubkey> <standby-public-ip> <standby-age-pubkey>   (printed by standby-setup.sh init)"
[[ -s /etc/isp-radius/install.env && -s /etc/isp-app/mongo.keyfile ]] || die "not a primary: install.sh and app-up.sh have not run here"
[[ "$(role)" != standby ]] || die "this host is the standby"
[[ "$(runuser -u postgres -- psql -XtAc 'SELECT pg_is_in_recovery()')" == f ]] || die "PostgreSQL here is a replica"
command -v age >/dev/null || { apt-get update -qq; apt-get install -y -qq age >/dev/null; }

MODE="${TUNNEL_MODE:-$(tunnel_get TUNNEL_MODE)}"; MODE="${MODE:-standby-listens}"
tunnel_apply primary "$PRIMARY_WG" "$STANDBY_WG" "$STANDBY_KEY" "$STANDBY_IP" "$MODE"
set_role primary "$STANDBY_WG"
if ufw_active; then
  ufw allow in on "$WG_IF" from "$STANDBY_WG" to any port 5432 proto tcp comment "isp-standby pg replication" >/dev/null
fi
if wg_wait_peer "$STANDBY_WG"; then log "tunnel up: $STANDBY_WG answers"
else log "standby not answering yet (normal until it runs 'standby-setup.sh join'); the tunnel retries on its own"; fi

log "PostgreSQL: allow replication from $STANDBY_WG (install.sh)"
STANDBY_PEER="$STANDBY_WG" bash "$REPO_DIR/radius/scripts/install.sh" production

log "secrets bundle for the standby"
# Only what the standby needs: RADIUS/app secrets and the CA (it issues its own server certificate), the Mongo keyfile
# and users, the app keys (same JWTs and field encryption after promotion), the backup config (public key + rclone).
# Not install.env or server.* (host-specific).
files=(etc/isp-radius/production.env etc/isp-radius/production.app.env etc/isp-radius/replication.env
       etc/isp-radius/tls/ca.crt etc/isp-radius/tls/ca.key
       etc/isp-app/mongo.keyfile etc/isp-app/mongo_root_pw etc/isp-app/mongo_app_pw etc/isp-app/mongo_migrate_pw
       etc/isp-app/app_keys.env etc/isp-app/settings.env)
[[ -s /etc/isp-app/files.env ]] && files+=(etc/isp-app/files.env)
[[ -d /etc/isp-backup ]] && files+=(etc/isp-backup)
OWNER="${SUDO_USER:-root}"; HOME_DIR="$(getent passwd "$OWNER" | cut -d: -f6)"
BUNDLE="$HOME_DIR/standby-bundle.tar.age"
tar -C / -czf - "${files[@]}" | age -r "$STANDBY_AGE" -o "$BUNDLE.new"
chown "$OWNER": "$BUNDLE.new"; chmod 0600 "$BUNDLE.new"; mv "$BUNDLE.new" "$BUNDLE"
log "bundle: $BUNDLE (only the standby's key can open it)"

if [[ -d $TEXTFILE_DIR ]]; then
  log "replication metrics (isp-standby-status.timer)"
  install -d -m 0755 /opt/isp-standby
  install -m 0755 "$(dirname "${BASH_SOURCE[0]}")/repl-status.sh" /opt/isp-standby/repl-status.sh
  cat >/etc/systemd/system/isp-standby-status.service <<'EOF'
[Unit]
Description=Standby replication metrics (isp-platform)
[Service]
Type=oneshot
ExecStart=/opt/isp-standby/repl-status.sh
EOF
  cat >/etc/systemd/system/isp-standby-status.timer <<'EOF'
[Unit]
Description=Standby replication metrics every 30 s
[Timer]
OnBootSec=1min
OnUnitActiveSec=30s
AccuracySec=5s
[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable -q --now isp-standby-status.timer
else
  log "no node exporter textfile directory: replication metrics skipped (run deploy/ubuntu/install-exporters.sh)"
fi

cat <<EOF

Primary ready. WireGuard public key of this host:
  $(cat "$STATE/wg.pub")

Next, on the standby:
  1. copy $BUNDLE to the standby (e.g. scp), then
  2. sudo TUNNEL_MODE=$MODE bash deploy/ubuntu/standby/standby-setup.sh join <bundle> $(cat "$STATE/wg.pub") $PRIMARY_PUBLIC_IP
EOF
