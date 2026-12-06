#!/usr/bin/env bash
# CI (as root, no servers touched): standby constants, tunnel subnet guard, radius-ufw.sh and retire-stale.sh against
# stand-ins for ufw, docker, systemctl, hostname and ip.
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
echo "systemctl $*" >>"$DOCKER_CALLS"
case "$1" in
  is-active) [[ $2 == freeradius ]] && { echo active; exit 0; }; echo inactive; exit 3 ;;
  is-enabled) [[ $2 == freeradius ]] && { echo enabled; exit 0; }; echo disabled; exit 1 ;;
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
printf '#!/usr/bin/env bash\necho br-prod\n' >"$T/bin/hostname"
check "retire-stale refuses on another host" bash -c "! PATH='$T/bin:$PATH' bash '$D/retire-stale.sh' >/dev/null 2>&1"

# ------------------------------------------------------------------ syntax and help
for s in collation-migrate retire-stale radius-ufw tunnel; do check "$s.sh parses" bash -n "$D/$s.sh"; done
check "collation-migrate.sh rejects unknown arguments" bash -c "! bash '$D/collation-migrate.sh' --bogus >/dev/null 2>&1"

((fail == 0)) && echo "all standby tests passed" || { echo "standby tests FAILED"; exit 1; }
