#!/usr/bin/env bash
# Stop the OLD production stack still running on acs-prod on 20 Nov data (HA Part 1, task 1.2; audit F4), so routers
# that fall back to 154.49.142.251 and the old workers cannot act on live customers with stale data:
#   sudo bash deploy/ubuntu/standby/retire-stale.sh                  dry run: shows what would stop, changes nothing
#   sudo bash deploy/ubuntu/standby/retire-stale.sh --apply          stop + disable
#   sudo bash deploy/ubuntu/standby/retire-stale.sh --apply --include-staging   also freeradius-staging and its timers
# Stops and disables (restart policy "no", so a reboot or Docker restart does not bring them back): containers
# isp-api, isp-workers, isp-web; systemd units freeradius, isp-radius-{nas-watch,events,stale,partitions}@production.timer
# and isp-radius-probe.timer (staging ones only with --include-staging). Nothing else: GenieACS (acs-*), isp-walled-garden,
# monitoring, isp-mongo and the old PostgreSQL stay as they are (standby-setup.sh clean removes the old data later).
# Check routers' /radius lists for 154.49.142.251 first (task 1.1). Rollback commands are printed and saved.
set -Eeuo pipefail
LOG_TAG=retire-stale
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

APPLY=0; STAGING=0
for a in "$@"; do
  case "$a" in
    --apply) APPLY=1 ;;
    --include-staging) STAGING=1 ;;
    -h | --help) sed -n '2,11p' "$0"; exit 0 ;;
    *) die "unknown argument '$a' (see --help)" ;;
  esac
done
CONTAINERS=(isp-api isp-workers isp-web)
# The RADIUS housekeeping timers go with FreeRADIUS: the probe would hit a stopped server every minute and the old
# monitoring would send RADIUS-down alerts; the others work on the stale database.
mapfile -t UNITS < <(echo freeradius; radius_timers production)
if ((STAGING)); then mapfile -t -O "${#UNITS[@]}" UNITS < <(echo freeradius-staging; radius_timers staging); fi
# Never stopped here, whatever the lists above say.
PROTECTED='^(acs-.*|isp-walled-garden|isp-prometheus|isp-alertmanager|isp-grafana|isp-blackbox|isp-mongo|edge-caddy)$'
EXPECT_HOST="${EXPECT_HOST:-acs-prod}"

need_root
command -v docker >/dev/null || die "docker not installed"
[[ "$(hostname -s)" == "$EXPECT_HOST" ]] || die "this is $(hostname -s), not $EXPECT_HOST (EXPECT_HOST=<name> to override)"
case "$(role)" in
  primary) die "this host is the primary" ;;
  standby) die "this host already joined as the standby: its FreeRADIUS answers from the live replica; nothing stale to stop" ;;
esac
for c in "${CONTAINERS[@]}"; do [[ ! $c =~ $PROTECTED ]] || die "refusing: $c is protected"; done

restart_policy() { docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$1" 2>/dev/null || true; }
state() { docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo absent; }

echo "Containers:"
printf '  %-22s %-10s %-16s %s\n' NAME STATE RESTART ACTION
todo_c=()
for c in "${CONTAINERS[@]}"; do
  st="$(state "$c")"; rp="$(restart_policy "$c")"
  if [[ $st == absent ]]; then act="none (absent)"
  elif [[ $st != running && $rp == no ]]; then act="none (already stopped)"
  else act="stop, restart=no"; todo_c+=("$c"); fi
  printf '  %-22s %-10s %-16s %s\n' "$c" "$st" "${rp:--}" "$act"
done
echo "Units:"
todo_u=()
for u in "${UNITS[@]}"; do
  active="$(systemctl is-active "$u" 2>/dev/null || true)"; enabled="$(systemctl is-enabled "$u" 2>/dev/null || true)"
  if [[ $active == active || $enabled == enabled ]]; then act="disable --now"; todo_u+=("$u"); else act="none"; fi
  printf '  %-22s %-10s %-16s %s\n' "$u" "${active:-unknown}" "${enabled:-unknown}" "$act"
done
((STAGING)) || echo "  freeradius-staging and isp-radius-*@staging.timer: left alone (CHR lab; --include-staging to stop)"
echo "Kept running (not touched):"
docker ps --format '{{.Names}}' | grep -vxF -f <(printf '%s\n' "${CONTAINERS[@]}") | sort | sed 's/^/  /' || true

if ((${#todo_c[@]} + ${#todo_u[@]} == 0)); then log "nothing to do: the old stack is already stopped"; exit 0; fi
if ((!APPLY)); then echo; log "dry run: nothing changed. Rerun with --apply."; exit 0; fi

install -d -m 0700 "$STATE"
REC="$STATE/retire-stale.$(date +%Y%m%d-%H%M%S).env"
for c in "${todo_c[@]}"; do printf 'CONTAINER %s %s %s\n' "$c" "$(restart_policy "$c")" "$(state "$c")" >>"$REC"; done
for u in "${todo_u[@]}"; do
  printf 'UNIT %s %s %s\n' "$u" "$(systemctl is-enabled "$u" 2>/dev/null || true)" "$(systemctl is-active "$u" 2>/dev/null || true)" >>"$REC"
done
chmod 0600 "$REC"

for c in "${todo_c[@]}"; do
  docker update --restart=no "$c" >/dev/null
  docker stop "$c" >/dev/null
  log "stopped $c (restart=no)"
done
for u in "${todo_u[@]}"; do
  systemctl disable --now "$u" >/dev/null 2>&1
  log "disabled $u"
done

echo
echo "Now running:"; docker ps --format '  {{.Names}}' | sort
for u in "${UNITS[@]}"; do echo "$u: $(systemctl is-active "$u" 2>/dev/null || true)"; done
echo
echo "Rollback (saved in $REC):"
while read -r kind name policy was; do
  if [[ $kind == CONTAINER ]]; then
    echo "  docker update --restart=${policy:-unless-stopped} $name$([[ $was == running ]] && echo " && docker start $name")"
  else
    echo "  systemctl $([[ $policy == enabled ]] && echo "enable --now" || echo start) $name"
  fi
done <"$REC"
