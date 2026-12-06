# Shared by the standby scripts (sourced). Hosts joined by WireGuard on 10.98.0.0/24 (10.99.0.0/24 is the CHR lab):
#   primary  10.98.0.1  br-prod  (V-Connect, public 151.158.118.179, 1:1 NAT)
#   standby  10.98.0.2  acs-prod (NetForChoice, public 154.49.142.251)
#   10.98.0.3 witness laptop, 10.98.0.4 Windows server: reserved for HA Parts 2-3, not configured here.
# TUNNEL_MODE: standby-listens (default: acs-prod listens on UDP 51820, br-prod dials out) or primary-listens
# (fallback while NetForChoice blocks UDP 51820: br-prod listens, acs-prod dials out). Switch: tunnel.sh.
# shellcheck shell=bash disable=SC2034
WG_IF=isp-wg
WG_PORT="${WG_PORT:-51820}"
WG_NET=10.98.0.0/24
PRIMARY_WG=10.98.0.1
STANDBY_WG=10.98.0.2
WITNESS_WG=10.98.0.3
WINDOWS_WG=10.98.0.4
PRIMARY_PUBLIC_IP="${PRIMARY_PUBLIC_IP:-151.158.118.179}"
STANDBY_PUBLIC_IP="${STANDBY_PUBLIC_IP:-154.49.142.251}"
TUNNEL_MODE="${TUNNEL_MODE:-}"
STATE="${STANDBY_STATE_DIR:-/etc/isp-standby}"
ROLE_FILE=$STATE/role.env
TUNNEL_FILE=$STATE/tunnel.env
WG_UFW_COMMENT="isp-standby wireguard"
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

valid_tunnel_mode() { [[ $1 == standby-listens || $1 == primary-listens ]]; }

# Refuse a tunnel subnet that another interface already uses (acs-prod's brlab0 holds 10.99.0.1/24).
wg_subnet_free() {
  local clash
  clash="$(ip -4 -o addr show 2>/dev/null | awk -v ifc="$WG_IF" '$2 != ifc {print $2, $4}' | python3 -c '
import ipaddress, sys
net = ipaddress.ip_network(sys.argv[1])
for line in sys.stdin:
    name, addr = line.split()
    if ipaddress.ip_interface(addr).network.overlaps(net):
        print(name, addr)' "$WG_NET")"
  [[ -z $clash ]] || die "tunnel subnet $WG_NET overlaps another interface: $clash"
}

# Delete ufw rules carrying exactly this comment (highest number first).
ufw_delete_comment() {
  local n
  ufw_active || return 0
  for n in $(ufw status numbered | python3 -c '
import re, sys
want = sys.argv[1]
nums = [int(m.group(1)) for m in (re.match(r"^\[\s*(\d+)\].*#\s*(.*)$", l.rstrip()) for l in sys.stdin)
        if m and m.group(2) == want]
print(" ".join(str(n) for n in sorted(nums, reverse=True)))' "$1"); do
    ufw --force delete "$n" >/dev/null
  done
}

# tunnel_save <self-wg> <peer-wg> <peer-pubkey> <peer-public-ip> <mode>: what tunnel.sh needs to re-render the tunnel.
tunnel_save() {
  install -d -m 0700 "$STATE"
  printf 'SELF_WG=%s\nPEER_WG=%s\nPEER_KEY=%s\nPEER_PUBLIC=%s\nTUNNEL_MODE=%s\n' "$@" >"$TUNNEL_FILE"
  chmod 0600 "$TUNNEL_FILE"
}

tunnel_get() { sed -n "s/^$1=//p" "$TUNNEL_FILE" 2>/dev/null; }

# tunnel_apply <self-role primary|standby> <self-wg> <peer-wg> <peer-pubkey> <peer-public-ip> <mode>
# The listening side opens UDP WG_PORT in ufw for the peer's public address only; the dialling side needs no rule.
tunnel_apply() {
  local me=$1 self=$2 peer=$3 key=$4 peer_pub=$5 mode=$6 listener
  valid_tunnel_mode "$mode" || die "TUNNEL_MODE must be standby-listens or primary-listens (got '$mode')"
  listener=standby; [[ $mode == primary-listens ]] && listener=primary
  ufw_delete_comment "$WG_UFW_COMMENT"
  if [[ $me == "$listener" ]]; then
    log "WireGuard $self ← $peer: listening on UDP $WG_PORT for $peer_pub ($mode)"
    if ufw_active; then
      ufw allow from "$peer_pub" to any port "$WG_PORT" proto udp comment "$WG_UFW_COMMENT" >/dev/null
    fi
    wg_up "$self" "$peer" "$key"
  else
    log "WireGuard $self → $peer: dialling $peer_pub:$WG_PORT ($mode)"
    wg_up "$self" "$peer" "$key" "$peer_pub"
  fi
  tunnel_save "$self" "$peer" "$key" "$peer_pub" "$mode"
}

# wg_up <self-ip> <peer-ip> <peer-pubkey> [peer-endpoint-host]
# With an endpoint this side dials out (keepalive through NAT); without one it listens on WG_PORT.
wg_up() {
  local self=$1 peer=$2 key=$3 endpoint=${4:-} conf=/etc/wireguard/$WG_IF.conf
  wg_subnet_free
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

# Housekeeping timers that write to the RADIUS database. Their jobs run as the postgres superuser (maint.sh,
# log-events.sh, probe.sh), which ignores CONNECTION LIMIT, so they must be stopped, not just blocked.
radius_timers() { # <instance>
  local t
  for t in nas-watch events stale partitions; do echo "isp-radius-$t@$1.timer"; done
  [[ $1 != production ]] || echo isp-radius-probe.timer
}

# timers_stop <timer>...: stop the active ones (remembered in STOPPED_TIMERS), then wait up to TIMER_WAIT_SECS
# (60) for every matching .service to finish. Returns 1 on timeout; the caller restarts them (timers_start).
STOPPED_TIMERS=()
timers_stop() {
  local t svc st deadline
  for t in "$@"; do
    systemctl is-active -q "$t" 2>/dev/null || continue
    systemctl stop "$t"; STOPPED_TIMERS+=("$t"); log "stopped $t"
  done
  deadline=$((SECONDS + ${TIMER_WAIT_SECS:-60}))
  for t in "$@"; do
    svc="${t%.timer}.service"
    while :; do
      st="$(systemctl is-active "$svc" 2>/dev/null || true)"
      [[ $st == active || $st == activating || $st == deactivating || $st == reloading ]] || break
      ((SECONDS < deadline)) || { log "$svc still $st after ${TIMER_WAIT_SECS:-60} s"; return 1; }
      sleep 1
    done
  done
}

timers_start() {
  local t
  for t in "${STOPPED_TIMERS[@]}"; do systemctl start "$t" && log "started $t"; done
  STOPPED_TIMERS=()
}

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
