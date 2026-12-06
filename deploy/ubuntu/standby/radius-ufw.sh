#!/usr/bin/env bash
# Make ufw's RADIUS allow rules match the current router (nas) list (HA Part 1, task 1.9). acs-prod still allows the
# old router set (Golaghat, Noida-Nas, …); the live set is on br-prod.
#   br-prod:   sudo bash deploy/ubuntu/standby/radius-ufw.sh --export > nas.txt      routers as "<ip> <name>"
#   acs-prod:  sudo bash deploy/ubuntu/standby/radius-ufw.sh --nas-file nas.txt       report only (default)
#              sudo bash deploy/ubuntu/standby/radius-ufw.sh --nas-file nas.txt --apply
#              sudo bash deploy/ubuntu/standby/radius-ufw.sh [--apply]   after join: reads the live replica's nas table
#   --instance staging   ports 11812,11813 and radius_staging (default production: 1812,1813, radius)
#   --keep-file <path>   extra hand-added entries ("<ip> <name>"), e.g. the copy of production.allow saved before
#                        standby-setup.sh clean (which deletes /etc/isp-radius); db-* lines in it are ignored
# Managed rules = ufw rules on this instance's RADIUS ports whose comment starts with "isp-radius" (nas-allow.sh
# format "isp-radius <instance>: <name>", older bare "isp-radius ..." too). --apply adds missing routers first, then
# deletes managed rules for addresses no longer listed; other rules (pg, wireguard, syslog, hand-made) are never touched.
# Hand-added entries in /etc/isp-radius/<instance>.allow are kept; its db-* entries are rewritten to match.
# Loopback NAS entries (the synthetic probe, 127.0.0.2) need no rule and are skipped.
set -Eeuo pipefail
LOG_TAG=radius-ufw
# shellcheck source=deploy/ubuntu/standby/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

INSTANCE=production; MODE=report; NAS_FILE=""; KEEP_FILE=""
while (($#)); do
  case "$1" in
    --apply) MODE=apply ;;
    --export) MODE="export" ;;
    --nas-file) NAS_FILE="${2:-}"; shift ;;
    --keep-file) KEEP_FILE="${2:-}"; shift ;;
    --instance) INSTANCE="${2:-}"; shift ;;
    -h | --help) sed -n '2,17p' "$0"; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
  shift
done
case "$INSTANCE" in
  production) DB=radius; PORTS=1812,1813 ;;
  staging) DB=radius_staging; PORTS=11812,11813 ;;
  *) die "--instance must be production or staging" ;;
esac
TAG="isp-radius $INSTANCE:"
ALLOW_FILE="${ETC_DIR:-/etc/isp-radius}/$INSTANCE.allow"
need_root

# Same names as nas-allow.sh sync: db-<id>-<shortname>.
nas_rows() {
  runuser -u postgres -- psql -XtA -v ON_ERROR_STOP=1 -d "$DB" -F ' ' -c \
    "SELECT host(nasname), left('db-' || id || '-' || regexp_replace(shortname, '[^A-Za-z0-9._-]+', '-', 'g'), 40)
       FROM nas ORDER BY id"
}

if [[ $MODE == export ]]; then
  [[ "$(runuser -u postgres -- psql -XtAc 'SELECT pg_is_in_recovery()')" == f ]] \
    || log "note: this PostgreSQL is a replica; exporting its (replicated) nas table" >&2
  nas_rows
  exit 0
fi

WANT="$(mktemp)"; trap 'rm -f "$WANT"' EXIT
if [[ -n $NAS_FILE ]]; then
  [[ -s $NAS_FILE ]] || die "$NAS_FILE is empty or missing"
  grep -Ev '^\s*(#|$)' "$NAS_FILE" >"$WANT"
else
  [[ "$(runuser -u postgres -- psql -XtAc 'SELECT pg_is_in_recovery()' 2>/dev/null)" == t ]] \
    || die "the local nas table is not a live replica (stale data before join): export on br-prod and pass --nas-file"
  nas_rows >"$WANT"
fi
# Hand-added entries (not db-*) from the instance's allow file and --keep-file stay allowed.
HAND="$(mktemp)"; trap 'rm -f "$WANT" "$HAND"' EXIT
[[ -s $ALLOW_FILE ]] && awk '$2 !~ /^db-/ && $1 !~ /^#/ && NF' "$ALLOW_FILE" >>"$HAND"
if [[ -n $KEEP_FILE ]]; then
  [[ -r $KEEP_FILE ]] || die "--keep-file $KEEP_FILE not readable"
  awk '$2 !~ /^db-/ && $1 !~ /^#/ && NF' "$KEEP_FILE" >>"$HAND"
fi
awk '!seen[$1]++' "$HAND" >"$HAND.u" && mv "$HAND.u" "$HAND"
cat "$HAND" >>"$WANT"

command -v ufw >/dev/null || die "ufw not installed"
ufw status | grep -q "Status: active" || die "ufw is not active: nothing to compare"

# plan: "OK <ip> <name>", "ADD <ip> <name>", "DEL <rule-number> <from> <comment>", "SKIP <ip> <name> <why>"
plan() {
  ufw status numbered | python3 -c '
import ipaddress, re, sys
ports, tag, want_file = sys.argv[1], sys.argv[2], sys.argv[3]
want = {}
for line in open(want_file):
    parts = line.split(None, 1)
    if not parts:
        continue
    ip, name = parts[0], (parts[1].strip() if len(parts) > 1 else parts[0])
    if ip == "any":
        want["any"] = name; continue
    try:
        net = ipaddress.ip_network(ip, strict=False)
    except ValueError:
        print("SKIP", ip, name, "not-an-address"); continue
    if net.network_address.is_loopback:
        print("SKIP", ip, name, "loopback"); continue
    key = str(net.network_address) if net.prefixlen == net.max_prefixlen else str(net)
    want[key] = name
have = {}
dels = []
for line in sys.stdin:
    m = re.match(r"^\[\s*(\d+)\]\s+(\S+)\s+ALLOW(?: IN)?\s+(.*?)\s+# (.*)$", line.rstrip())
    if not m:
        continue
    num, to, frm, comment = m.groups()
    if not comment.startswith("isp-radius") or comment.startswith("isp-radius pg"):
        continue
    if not (to.startswith(ports + "/udp") or to == ports):
        continue
    frm = frm.replace(" (v6)", "").strip()
    frm = "any" if frm == "Anywhere" else frm
    if frm in want:
        have[frm] = True
    else:
        dels.append((int(num), frm, comment))
for k, name in want.items():
    print(("OK" if k in have else "ADD"), k, name)
for num, frm, comment in sorted(dels, reverse=True):
    print("DEL", num, frm, comment)
' "$PORTS" "$TAG" "$WANT"
}

P="$(plan)"
echo "RADIUS ufw rules ($INSTANCE, UDP $PORTS) vs $( [[ -n $NAS_FILE ]] && echo "$NAS_FILE" || echo "local replica nas table"):"
awk '{ printf "  %-5s %s\n", $1, substr($0, length($1) + 2) }' <<<"$P"
n_add="$(grep -c '^ADD ' <<<"$P" || true)"; n_del="$(grep -c '^DEL ' <<<"$P" || true)"
if ((n_add + n_del == 0)); then log "in sync: $(grep -c '^OK ' <<<"$P" || true) router(s) allowed, nothing stale"; exit 0; fi
if [[ $MODE != apply ]]; then log "report only: $n_add to add, $n_del to remove. Rerun with --apply."; exit 1; fi

while read -r _ ip name; do
  if [[ $ip == any ]]; then ufw allow "$PORTS/udp" comment "$TAG $name" >/dev/null
  else ufw allow from "$ip" to any port "$PORTS" proto udp comment "$TAG $name" >/dev/null; fi
  log "added $ip ($name)"
done < <(grep '^ADD ' <<<"$P")
# Rule numbers shift after adds: plan again, then delete highest first.
while read -r _ num from comment; do
  ufw --force delete "$num" >/dev/null
  log "removed rule $num: $from ($comment)"
done < <(plan | grep '^DEL ')

if [[ -f $ALLOW_FILE ]]; then
  tmp="$(mktemp)"
  { grep -E '^\s*#' "$ALLOW_FILE" || true; cat "$HAND"; grep '^OK \|^ADD ' <<<"$P" | awk '$3 ~ /^db-/ {print $2, $3}'; } >"$tmp"
  cmp -s "$tmp" "$ALLOW_FILE" || install -m 0644 "$tmp" "$ALLOW_FILE"
  rm -f "$tmp"
  log "$ALLOW_FILE updated (hand-added + db-* entries), so nas-allow.sh apply keeps the same rules"
fi
P="$(plan)"
if grep -q '^ADD \|^DEL ' <<<"$P"; then die "still out of sync after apply:"$'\n'"$P"; fi
log "in sync: $(grep -c '^OK ' <<<"$P") router(s) allowed"
