# Shared by the standby scripts (sourced). Two hosts joined by WireGuard:
#   primary  10.99.0.1  (br-prod: behind NAT, dials out, keeps the tunnel alive)
#   standby  10.99.0.2  (acs-prod: listens on UDP 51820)
# shellcheck shell=bash disable=SC2034
WG_IF=isp-wg
WG_PORT="${WG_PORT:-51820}"
PRIMARY_WG=10.99.0.1
STANDBY_WG=10.99.0.2
STATE=/etc/isp-standby
ROLE_FILE=$STATE/role.env
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TEXTFILE_DIR=/var/lib/prometheus/node-exporter

log() { printf '\033[1;34m[%s]\033[0m %s\n' "${LOG_TAG:-standby}" "$*"; }
die() { printf '\033[1;31m[%s] ERROR:\033[0m %s\n' "${LOG_TAG:-standby}" "$*" >&2; exit 1; }

need_root() { [[ $EUID -eq 0 ]] || die "run as root"; }

valid_wg_key() { [[ $1 =~ ^[A-Za-z0-9+/]{43}=$ ]]; }
valid_ipv4() { [[ $1 =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; }

ufw_active() { command -v ufw >/dev/null && ufw status | grep -q "Status: active"; }

wg_keys() {
  install -d -m 0700 "$STATE"
  command -v wg >/dev/null || { apt-get update -qq; apt-get install -y -qq wireguard-tools >/dev/null; }
  if [[ ! -s $STATE/wg.key ]]; then
    (umask 077; wg genkey >"$STATE/wg.key")
  fi
  wg pubkey <"$STATE/wg.key" >"$STATE/wg.pub"
}

# wg_up <self-ip> <peer-ip> <peer-pubkey> [peer-endpoint-host]
# With an endpoint this side dials out (keepalive through NAT); without one it listens on WG_PORT.
wg_up() {
  local self=$1 peer=$2 key=$3 endpoint=${4:-} conf=/etc/wireguard/$WG_IF.conf
  wg_keys
  install -d -m 0700 /etc/wireguard
  {
    echo "# Managed by isp-platform deploy/ubuntu/standby."
    echo "[Interface]"
    echo "Address = $self/24"
    echo "PrivateKey = $(cat "$STATE/wg.key")"
    [[ -n $endpoint ]] || echo "ListenPort = $WG_PORT"
    echo
    echo "[Peer]"
    echo "PublicKey = $key"
    echo "AllowedIPs = $peer/32"
    if [[ -n $endpoint ]]; then
      echo "Endpoint = $endpoint:$WG_PORT"
      echo "PersistentKeepalive = 25"
    fi
  } >"$conf.new"
  chmod 0600 "$conf.new"; mv "$conf.new" "$conf"
  # Containers publish ports on the tunnel address; they must start even when the tunnel is not up yet.
  echo 'net.ipv4.ip_nonlocal_bind = 1' >/etc/sysctl.d/60-isp-wg.conf
  sysctl -q -p /etc/sysctl.d/60-isp-wg.conf
  install -d /etc/systemd/system/docker.service.d
  printf '[Unit]\nWants=wg-quick@%s.service\nAfter=wg-quick@%s.service\n' "$WG_IF" "$WG_IF" \
    >/etc/systemd/system/docker.service.d/isp-wg.conf
  systemctl daemon-reload
  systemctl enable -q "wg-quick@$WG_IF"
  systemctl restart "wg-quick@$WG_IF"
}

wg_wait_peer() {
  local peer=$1
  for _ in $(seq 1 30); do ping -c1 -W1 "$peer" >/dev/null 2>&1 && return 0; sleep 2; done
  return 1
}

set_role() {
  install -d -m 0700 "$STATE"
  printf 'ROLE=%s\nPEER=%s\n' "$1" "$2" >"$ROLE_FILE"
  chmod 0600 "$ROLE_FILE"
}

role() { sed -n 's/^ROLE=//p' "$ROLE_FILE" 2>/dev/null; }

# set_kv <file> <key> <value>: replace or append KEY=value.
set_kv() {
  local f=$1 k=$2 v=$3
  touch "$f"
  if grep -q "^$k=" "$f"; then sed -i "s|^$k=.*|$k=$v|" "$f"; else echo "$k=$v" >>"$f"; fi
}

# Mongo shell as root inside isp-mongo (password read inside the container).
msh() {
  docker exec -i isp-mongo sh -c 'mongosh --quiet -u root -p "$(cat /etc/mongo/root_pw)" --authenticationDatabase admin "$@"' _ "$@"
}
