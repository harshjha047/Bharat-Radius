#!/usr/bin/env bash
# Show or switch which side of the isp-wg tunnel listens (run on BOTH hosts, listening side first):
#   sudo bash deploy/ubuntu/standby/tunnel.sh status
#   sudo bash deploy/ubuntu/standby/tunnel.sh primary-listens   # br-prod listens on UDP 51820, acs-prod dials out
#   sudo bash deploy/ubuntu/standby/tunnel.sh standby-listens   # acs-prod listens (default), br-prod dials out
# Uses what primary-setup.sh / standby-setup.sh join saved in /etc/isp-standby/tunnel.env (peer key, peer public IP).
# primary-listens needs V-Connect to forward inbound UDP 51820 to br-prod; standby-listens needs NetForChoice to
# allow inbound UDP 51820 on 154.49.142.251. The ufw rule "isp-standby wireguard" moves to the listening side.
# Tunnel addresses, PostgreSQL and MongoDB are unchanged; replication resumes once the handshake is back.
set -Eeuo pipefail
LOG_TAG=tunnel
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR
need_root
CMD="${1:-status}"
[[ -s $TUNNEL_FILE ]] || die "$TUNNEL_FILE missing: run primary-setup.sh (br-prod) or standby-setup.sh join (acs-prod) first"
ME="$(role)"; [[ $ME == primary || $ME == standby ]] || die "role unknown (no $ROLE_FILE)"

status() {
  local hs
  echo "role:        $ME"
  echo "mode:        $(tunnel_get TUNNEL_MODE)"
  echo "self/peer:   $(tunnel_get SELF_WG) / $(tunnel_get PEER_WG) (peer public $(tunnel_get PEER_PUBLIC))"
  hs="$(wg show "$WG_IF" latest-handshakes 2>/dev/null | awk '{print $2}')"
  if [[ ${hs:-0} -gt 0 ]]; then echo "handshake:   $(($(date +%s) - hs))s ago"; else echo "handshake:   none"; fi
  if ping -c1 -W1 "$(tunnel_get PEER_WG)" >/dev/null 2>&1; then echo "peer ping:   ok"; else echo "peer ping:   FAIL"; fi
}

case "$CMD" in
  status) status ;;
  standby-listens | primary-listens)
    tunnel_apply "$ME" "$(tunnel_get SELF_WG)" "$(tunnel_get PEER_WG)" "$(tunnel_get PEER_KEY)" "$(tunnel_get PEER_PUBLIC)" "$CMD"
    if wg_wait_peer "$(tunnel_get PEER_WG)"; then log "tunnel up in $CMD mode"
    else log "peer not answering yet: switch the other host too (listening side first), then check the provider firewall"; fi
    status
    ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
