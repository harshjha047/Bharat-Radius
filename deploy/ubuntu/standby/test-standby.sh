#!/usr/bin/env bash
# CI (as root, no servers touched): standby constants, tunnel subnet guard, radius-ufw.sh, retire-stale.sh and
# collation-migrate.sh's writer stop/start against stand-ins for ufw, docker, systemctl, hostname and ip.
#   sudo bash deploy/ubuntu/standby/test-standby.sh
set -Eeuo pipefail
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
R="$(cd "$D/../../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/state"
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

# ------------------------------------------------------------------ constants
(
  # shellcheck source=deploy/ubuntu/standby/common.sh
  . "$D/common.sh"
  [[ $PRIMARY_WG == 10.98.0.1 && $STANDBY_WG == 10.98.0.2 && $WITNESS_WG == 10.98.0.3 && $WINDOWS_WG == 10.98.0.4 ]]
  [[ $WG_NET == 10.98.0.0/24 && $PRIMARY_PUBLIC_IP == 151.158.118.179 && $STANDBY_PUBLIC_IP == 154.49.142.251 ]]
  valid_tunnel_mode standby-listens && valid_tunnel_mode primary-listens && ! valid_tunnel_mode both
) && ok "common.sh: tunnel 10.98.0.0/24, public addresses, tunnel modes" || bad "common.sh constants"
check "PRIMARY_PUBLIC_IP is configurable" \
  bash -c "PRIMARY_PUBLIC_IP=198.51.100.7; . '$D/common.sh'; [[ \$PRIMARY_PUBLIC_IP == 198.51.100.7 ]]"
check "no 10.99.0.x left in the standby scripts (outside comments)" \
  bash -c "! grep -nE '^[^#]*10\.99\.0\.' '$D'/*.sh | grep -v test-standby.sh"
check "no 43.227.186.101 in the standby scripts" bash -c "! grep -n '43\.227\.186\.101' '$D'/*.sh | grep -v test-standby.sh"
check "runbook names 151.158.118.179 and 10.98.0.x, not the old defaults" bash -c "grep -q 151.158.118.179 '$R/docs/runbooks/standby.md' \
  && grep -q 'host=10.98.0.1 ' '$R/docs/runbooks/standby.md' && ! grep -Eq 'default 43\.227|10\.99\.0\.[12] ' '$R/docs/runbooks/standby.md'"
check "CHR lab stays on 10.99.0.x" grep -q '^HOST_IP=10.99.0.1$' "$R/deploy/ubuntu/lab/chr-lab.sh"
check "repl-status.sh watches the new standby address" grep -q 'PEER:-10.98.0.2' "$D/repl-status.sh"

# ------------------------------------------------------------------ tunnel subnet guard
cat >"$T/bin/ip" <<'EOF'
#!/usr/bin/env bash
cat "$IP_ADDRS"
EOF
chmod +x "$T/bin/ip"
printf '1: lo    inet 127.0.0.1/8 scope host lo\n2: eth0    inet 154.49.142.251/24 brd x\n3: brlab0    inet 10.99.0.1/24 brd x\n' >"$T/addrs-lab"
printf '2: eth0    inet 154.49.142.251/24 brd x\n4: wg9    inet 10.98.0.7/24 brd x\n' >"$T/addrs-clash"
guard() { PATH="$T/bin:$PATH" IP_ADDRS="$1" bash -c ". '$D/common.sh'; wg_subnet_free" >/dev/null 2>&1; }
check "subnet guard: lab bridge 10.99.0.1/24 does not block 10.98.0.0/24" guard "$T/addrs-lab"
check "subnet guard: another interface in 10.98.0.0/24 is refused" bash -c "! PATH='$T/bin:$PATH' IP_ADDRS='$T/addrs-clash' bash -c \". '$D/common.sh'; wg_subnet_free\" >/dev/null 2>&1"

# ------------------------------------------------------------------ radius-ufw.sh
# Stateful ufw stand-in: rules in a JSON file, "status numbered" printed like ufw 0.36.
cat >"$T/bin/ufw" <<'EOF'
#!/usr/bin/env python3
import json, os, sys
f = os.environ["UFW_RULES"]
rules = json.load(open(f))
a = sys.argv[1:]
open(os.environ["UFW_CALLS"], "a").write(" ".join(a) + "\n")
if a[:1] == ["status"]:
    print("Status: active\n")
    if a[1:] == ["numbered"]:
        print("     To                         Action      From\n     --                         ------      ----")
        for i, r in enumerate(rules, 1):
            print("[%2d] %-26s ALLOW IN    %-26s # %s" % (i, r["to"], r["from"], r["c"]))
elif a[:1] == ["allow"]:
    c = a[a.index("comment") + 1]
    if a[1] == "from":
        rules.append({"to": a[a.index("port") + 1] + "/udp", "from": a[2], "c": c})
    else:
        rules.append({"to": a[1], "from": "Anywhere", "c": c})
elif a[:2] == ["--force", "delete"]:
    del rules[int(a[2]) - 1]
json.dump(rules, open(f, "w"))
EOF
chmod +x "$T/bin/ufw"
cat >"$T/rules.json" <<'EOF'
[{"to": "56767/tcp", "from": "Anywhere", "c": "ssh"},
 {"to": "1812,1813/udp", "from": "103.21.0.10", "c": "isp-radius production: db-1-Golaghat"},
 {"to": "5432/tcp", "from": "172.16.0.0/12", "c": "isp-radius pg (app containers)"},
 {"to": "1812,1813/udp", "from": "103.109.223.22", "c": "isp-radius production: db-2-Boss-Net"},
 {"to": "51820/udp", "from": "43.227.186.101", "c": "isp-standby wireguard"},
 {"to": "1812,1813/udp", "from": "45.112.0.9", "c": "isp-radius production: db-3-Noida-Nas"},
 {"to": "11812,11813/udp", "from": "10.99.0.2", "c": "isp-radius staging: db-1-Lab-CHR"},
 {"to": "1812,1813/udp", "from": "49.36.0.4", "c": "isp-radius"}]
EOF
cat >"$T/nas.txt" <<'EOF'
43.228.166.246 db-1-Bharta-Nas
103.109.223.22 db-2-Boss-Net
103.109.223.18 db-3-City-broadband
103.109.222.166 db-4-extrem
103.109.223.110 db-5-The-IndiaNet
127.0.0.2 db-6-synthetic-probe
EOF
mkdir -p "$T/etc"; printf '198.51.100.9 hand-added\n45.112.0.9 db-9-old\n' >"$T/etc/production.allow"
export UFW_RULES="$T/rules.json" UFW_CALLS="$T/ufw.calls"
ufwrun() { PATH="$T/bin:$PATH" ETC_DIR="$T/etc" bash "$D/radius-ufw.sh" --nas-file "$T/nas.txt" "$@"; }
: >"$UFW_CALLS"
out="$(ufwrun 2>&1)" && rc=0 || rc=$?
check "radius-ufw report: exit 1 when out of sync" test "$rc" = 1
check "radius-ufw report: changes nothing" bash -c "! grep -Eq '^(allow|--force)' '$UFW_CALLS'"
for ip in 43.228.166.246 103.109.223.18 103.109.222.166 103.109.223.110 198.51.100.9; do
  check "radius-ufw report: ADD $ip" grep -q "ADD   $ip" <<<"$out"
done
check "radius-ufw report: Boss Net already allowed" grep -q "OK    103.109.223.22" <<<"$out"
check "radius-ufw report: probe skipped" grep -q "SKIP  127.0.0.2" <<<"$out"
for ip in 103.21.0.10 45.112.0.9 49.36.0.4; do check "radius-ufw report: DEL $ip" grep -q "DEL .* $ip " <<<"$out"; done
ufwrun --apply >/dev/null 2>&1 && rc=0 || rc=$?
check "radius-ufw apply: succeeds" test "$rc" = 0
final="$(python3 -c 'import json,sys; [print(r["to"], r["from"], r["c"]) for r in json.load(open(sys.argv[1]))]' "$UFW_RULES")"
check "radius-ufw apply: 6 production RADIUS rules (5 routers + hand-added)" \
  test "$(grep -c '^1812,1813/udp' <<<"$final")" = 6
for keep in "56767/tcp Anywhere ssh" "5432/tcp 172.16.0.0/12" "51820/udp 43.227.186.101" "11812,11813/udp 10.99.0.2"; do
  check "radius-ufw apply: kept '$keep'" grep -qF "$keep" <<<"$final"
done
for gone in 103.21.0.10 45.112.0.9 49.36.0.4; do check "radius-ufw apply: removed $gone" bash -c "! grep -q ' $gone ' <<<'$final'"; done
check "radius-ufw apply: allow file has hand-added + 5 db entries" \
  test "$(sort "$T/etc/production.allow" | tr '\n' ' ')" = "103.109.222.166 db-4-extrem 103.109.223.110 db-5-The-IndiaNet 103.109.223.18 db-3-City-broadband 103.109.223.22 db-2-Boss-Net 198.51.100.9 hand-added 43.228.166.246 db-1-Bharta-Nas "
ufwrun >/dev/null 2>&1 && rc=0 || rc=$?
check "radius-ufw: second report is in sync (exit 0)" test "$rc" = 0
# After standby-setup.sh clean: production.allow rebuilt without hand entries; they come back from --keep-file.
grep ' db-' "$T/etc/production.allow" >"$T/allow.db" && mv "$T/allow.db" "$T/etc/production.allow"
printf '198.51.100.9 hand-added\n103.170.81.119 owner-test\n43.228.166.246 db-1-ignored\n' >"$T/keep.txt"
out="$(ufwrun 2>&1)" || true
check "radius-ufw without --keep-file: lost hand entry reported as DEL" grep -q "DEL .* 198.51.100.9 " <<<"$out"
out="$(ufwrun --keep-file "$T/keep.txt" 2>&1)" && rc=0 || rc=$?
check "radius-ufw --keep-file: hand entry kept (OK), new one ADD" \
  bash -c "grep -q 'OK    198.51.100.9 hand-added' <<<\"\$1\" && grep -q 'ADD   103.170.81.119 owner-test' <<<\"\$1\" && ! grep -q '^  DEL' <<<\"\$1\"" _ "$out"
ufwrun --keep-file "$T/keep.txt" --apply >/dev/null 2>&1 && rc=0 || rc=$?
check "radius-ufw --keep-file --apply: succeeds" test "$rc" = 0
check "radius-ufw --keep-file --apply: hand entries written back to production.allow" \
  bash -c "grep -qx '198.51.100.9 hand-added' '$T/etc/production.allow' && grep -qx '103.170.81.119 owner-test' '$T/etc/production.allow' && ! grep -q ignored '$T/etc/production.allow'"

# ------------------------------------------------------------------ retire-stale.sh
cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$DOCKER_CALLS"
case "$1" in
  ps) printf '%s\n' acs-mongo acs-nbi acs-cwmp isp-api isp-workers isp-web isp-walled-garden isp-mongo isp-prometheus ;;
  inspect)
    n="${*: -1}"
    case "$n" in isp-api|isp-workers|isp-web) ;; *) exit 1 ;; esac
    if [[ $* == *RestartPolicy* ]]; then echo unless-stopped; else echo running; fi ;;
esac
EOF
cat >"$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
# Active + enabled: freeradius(-staging) and every isp-radius timer.
echo "systemctl $*" >>"$DOCKER_CALLS"
case "$2" in freeradius | freeradius-staging | isp-radius-*.timer) on=1 ;; *) on=0 ;; esac
case "$1" in
  is-active) ((on)) && { echo active; exit 0; }; echo inactive; exit 3 ;;
  is-enabled) ((on)) && { echo enabled; exit 0; }; echo disabled; exit 1 ;;
esac
EOF
printf '#!/usr/bin/env bash\necho acs-prod\n' >"$T/bin/hostname"
chmod +x "$T/bin/docker" "$T/bin/systemctl" "$T/bin/hostname"
export DOCKER_CALLS="$T/docker.calls" STANDBY_STATE_DIR="$T/state"
: >"$DOCKER_CALLS"
out="$(PATH="$T/bin:$PATH" bash "$D/retire-stale.sh" 2>&1)" || true
check "retire-stale dry run: lists the three containers for stopping" \
  test "$(grep -c 'stop, restart=no' <<<"$out")" = 3
check "retire-stale dry run: freeradius to disable" grep -q 'freeradius .*disable --now' <<<"$out"
check "retire-stale dry run: GenieACS shown as kept" grep -q '  acs-cwmp' <<<"$out"
PROD_TIMERS="isp-radius-nas-watch@production.timer isp-radius-events@production.timer isp-radius-stale@production.timer"
PROD_TIMERS+=" isp-radius-partitions@production.timer isp-radius-probe.timer"
for t in $PROD_TIMERS; do check "retire-stale dry run: $t to disable" grep -q "$t .*disable --now" <<<"$out"; done
check "retire-stale dry run: staging timers not listed for disabling" bash -c "! grep -q '@staging.timer .*disable' <<<\"\$1\"" _ "$out"
check "retire-stale dry run: no stop/update/disable calls" bash -c "! grep -Eq 'docker (stop|update)|systemctl (disable|stop)' '$DOCKER_CALLS'"
: >"$DOCKER_CALLS"
PATH="$T/bin:$PATH" bash "$D/retire-stale.sh" --apply >"$T/retire.out" 2>&1 || true
check "retire-stale apply: stops exactly isp-api isp-workers isp-web" \
  test "$(grep -o 'docker stop [a-z-]*' "$DOCKER_CALLS" | sort | tr '\n' ' ')" = "docker stop isp-api docker stop isp-web docker stop isp-workers "
check "retire-stale apply: restart policy set to no" test "$(grep -c 'docker update --restart=no' "$DOCKER_CALLS")" = 3
check "retire-stale apply: never touches acs-*, walled garden, monitoring, mongo" \
  bash -c "! grep -E 'docker (stop|update|rm|kill).*(acs-|walled|prometheus|isp-mongo)' '$DOCKER_CALLS'"
check "retire-stale apply: freeradius disabled, staging untouched" \
  bash -c "grep -q 'systemctl disable --now freeradius$' '$DOCKER_CALLS' && ! grep -q 'disable --now freeradius-staging' '$DOCKER_CALLS'"
check "retire-stale apply: prints rollback" grep -q 'docker update --restart=unless-stopped isp-api && docker start isp-api' "$T/retire.out"
for t in $PROD_TIMERS; do
  check "retire-stale apply: disables $t" grep -qx "systemctl disable --now $t" "$DOCKER_CALLS"
  check "retire-stale apply: rollback for $t" grep -q "systemctl enable --now $t\$" "$T/retire.out"
done
check "retire-stale apply: staging timers untouched" bash -c "! grep -q 'disable --now .*@staging' '$DOCKER_CALLS'"
check "retire-stale apply: rollback file records the timers" bash -c "grep -q '^UNIT isp-radius-probe.timer enabled active' '$T'/state/retire-stale.*.env"
: >"$DOCKER_CALLS"
PATH="$T/bin:$PATH" bash "$D/retire-stale.sh" --apply --include-staging >/dev/null 2>&1 || true
check "retire-stale --include-staging: freeradius-staging disabled" grep -qx 'systemctl disable --now freeradius-staging' "$DOCKER_CALLS"
check "retire-stale --include-staging: its 4 timers disabled" \
  test "$(grep -c 'disable --now isp-radius-.*@staging.timer' "$DOCKER_CALLS")" = 4
printf '#!/usr/bin/env bash\necho br-prod\n' >"$T/bin/hostname"
check "retire-stale refuses on another host" bash -c "! PATH='$T/bin:$PATH' bash '$D/retire-stale.sh' >/dev/null 2>&1"

# ------------------------------------------------------------------ collation-migrate.sh: writers stop/start
# Sourced up to its service functions (COLLATION_SOURCE_ONLY=1). Stand-in: production timers active except the
# probe, freeradius active, the unit named in STUCK_SVC never finishes.
cat >"$T/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "systemctl $*" >>"$SC_CALLS"
u="${*: -1}"; quiet=0; [[ ${2:-} == -q ]] && quiet=1
if [[ $1 == is-active ]]; then
  if [[ $u == "${STUCK_SVC:-}" ]]; then ((quiet)) || echo activating; exit 0; fi
  case "$u" in
    isp-radius-probe.timer) ;;
    isp-radius-*.timer | freeradius) ((quiet)) || echo active; exit 0 ;;
  esac
  ((quiet)) || echo inactive; exit 3
fi
STUB
printf '#!/usr/bin/env bash\nexit 1\n' >"$T/bin/docker"
chmod +x "$T/bin/systemctl" "$T/bin/docker"
export SC_CALLS="$T/sc.calls"
cm() { # <instance> <commands>
  PATH="$T/bin:$PATH" STANDBY_STATE_DIR="$T/state" COLLATION_SOURCE_ONLY=1 TIMER_WAIT_SECS=2 STUCK_SVC="${STUCK:-}" \
    bash -c ". \"\$0\" --instance \"\$1\"; eval \"\$2\"" "$D/collation-migrate.sh" "$1" "$2"
}
line_of() { grep -nx "systemctl $1" "$SC_CALLS" | head -1 | cut -d: -f1; }
: >"$SC_CALLS"
out="$(cm production 'fr_stop; echo STOPPED; fr_start' 2>&1)" && rc=0 || rc=$?
check "collation fr_stop/fr_start: succeeds" test "$rc" = 0
for t in nas-watch events stale partitions; do
  check "collation: stops and restarts isp-radius-$t@production.timer" \
    bash -c "grep -qx 'systemctl stop isp-radius-$t@production.timer' '$SC_CALLS' && grep -qx 'systemctl start isp-radius-$t@production.timer' '$SC_CALLS'"
done
check "collation: inactive probe timer is neither stopped nor started" \
  bash -c "! grep -Eq '^systemctl (stop|start) isp-radius-probe.timer' '$SC_CALLS'"
check "collation: waits on each timer's service" grep -qx 'systemctl is-active isp-radius-events@production.service' "$SC_CALLS"
check "collation: timers stopped before FreeRADIUS" \
  test "$(line_of 'stop isp-radius-partitions@production.timer')" -lt "$(line_of 'stop freeradius')"
check "collation: FreeRADIUS started again" grep -qx 'systemctl start freeradius' "$SC_CALLS"
: >"$SC_CALLS"
out="$(STUCK=isp-radius-stale@production.service cm production 'fr_stop; echo STOPPED' 2>&1)" && rc=0 || rc=$?
check "collation: refuses when a timer's service does not finish" bash -c "test $rc != 0 && ! grep -q STOPPED <<<\"\$1\"" _ "$out"
check "collation: says nothing changed" grep -q 'nothing changed, timers restarted' <<<"$out"
check "collation: stuck case never stops FreeRADIUS" bash -c "! grep -qx 'systemctl stop freeradius' '$SC_CALLS'"
check "collation: stuck case restarts the 4 timers it stopped" \
  test "$(grep -c '^systemctl start isp-radius-.*@production.timer' "$SC_CALLS")" = 4
check "collation --instance staging: 4 staging timers, no probe" \
  test "$(cm staging 'radius_timers "$INSTANCE"' | tr '\n' ' ')" = "isp-radius-nas-watch@staging.timer isp-radius-events@staging.timer isp-radius-stale@staging.timer isp-radius-partitions@staging.timer "
check "collation: ANALYZE before the swap" test "$(grep -n 'q "ANALYZE" "$NEW"' "$D/collation-migrate.sh" | cut -d: -f1)" \
  -lt "$(grep -n 'RENAME TO \\"$OLD\\"' "$D/collation-migrate.sh" | head -1 | cut -d: -f1)"
check "collation: rollback restores the recorded connection limit" \
  bash -c "grep -q '\$DB.limit' '$D/collation-migrate.sh' && grep -q 'CONNECTION LIMIT \$limit' '$D/collation-migrate.sh'"

# ------------------------------------------------------------------ syntax and help
for s in collation-migrate retire-stale radius-ufw tunnel; do check "$s.sh parses" bash -n "$D/$s.sh"; done
check "collation-migrate.sh rejects unknown arguments" bash -c "! bash '$D/collation-migrate.sh' --bogus >/dev/null 2>&1"

((fail == 0)) && echo "all standby tests passed" || { echo "standby tests FAILED"; exit 1; }
