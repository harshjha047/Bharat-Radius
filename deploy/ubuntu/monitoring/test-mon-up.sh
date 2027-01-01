#!/usr/bin/env bash
# CI (root, a machine without an install): mon-up.sh against stand-ins for docker and curl. Prometheus is restarted, the
# number of loaded alerts must match the file, and an unreachable Docker Hub only matters when an image is missing.
# shellcheck disable=SC2016,SC2034  # the checks are strings, evaluated by ok()
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ ! -e /etc/isp-app ]] || { echo "/etc/isp-app exists: not on an installed server" >&2; exit 1; }
T="$(mktemp -d)"; trap 'rm -rf "$T" /etc/isp-app' EXIT
cp -r "$HERE" "$T/mon"; mkdir -p "$T/bin" /etc/isp-app/mon
printf 'PANEL_HOST=panel.example.test\nEDGE_NETWORK=edge\n' >"$T/mon/.env"
echo RADIUS_PUBLIC_HOST=198.51.100.1 >/etc/isp-app/settings.env
echo test | tee /etc/isp-app/telegram_token >/etc/isp-app/mon/grafana_admin_pw
# Switches: $T/nohub = pulls fail, $T/noimage = one image is not here, $T/loaded = alerts Prometheus has after a restart.
cat >"$T/bin/docker" <<STUB
#!/usr/bin/env bash
echo "\$*" >>"$T/calls"
case "\$*" in
  compose*\ pull*) [[ ! -e $T/nohub ]] ;;
  compose*\ config\ --images) printf '%s\n' prom/prometheus:v1 grafana/grafana-oss:v1 ;;
  image\ inspect\ grafana*) [[ ! -e $T/noimage ]] ;;
  restart*isp-prometheus*) touch "$T/restarted" ;;
  *api/v1/rules*) n=\$([[ -e $T/restarted ]] && cat "$T/loaded" || echo 1); for ((i = 0; i < n; i++)); do printf '{"type":"alerting"},'; done ;;
esac
STUB
printf '#!/usr/bin/env bash\necho "isp_radius_up 1"\n' >"$T/bin/curl"
printf '#!/usr/bin/env bash\n' >"$T/bin/sleep"
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" TELEGRAM_CHAT_ID=1

fail=0
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; cat "$T/out"; fi; }
N="$(grep -c 'alert:' "$HERE/prometheus/alerts.yml")"
run() { rc=0; rm -f "$T/calls" "$T/restarted"; bash "$T/mon/mon-up.sh" >"$T/out" 2>&1 || rc=$?; }

echo "$N" >"$T/loaded"; run
ok "an update restarts Prometheus and succeeds when every alert is loaded" '[[ $rc == 0 && -e $T/restarted ]] && grep -q "$N alerts" "$T/out"'
echo $((N - 1)) >"$T/loaded"; run
ok "an alert missing in Prometheus is an error that names both numbers" '[[ $rc != 0 ]] && grep -q "$((N - 1)).*$N" "$T/out"'
echo "$N" >"$T/loaded"; touch "$T/nohub"; run
ok "Docker Hub down, images here: a warning, and the update goes on" '[[ $rc == 0 && -e $T/restarted ]] && grep -q WARNING "$T/out"'
touch "$T/noimage"; run
ok "Docker Hub down, an image missing: an error that names it, nothing started" '[[ $rc != 0 ]] && grep -q "grafana/grafana-oss:v1" "$T/out" && ! grep -q " up " "$T/calls"'
exit "$fail"
