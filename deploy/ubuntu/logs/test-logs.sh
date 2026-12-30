#!/usr/bin/env bash
# CI (root; needs rclone and age): logs-maint.sh seal, nightly off-site copy, delete, fetch and metrics, with a local
# folder as the bucket. Also checks that mikrotik/logging.rsc has no default server.
# shellcheck disable=SC2016,SC2034,SC2317  # the checks are strings, evaluated by ok()
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
M="$HERE/logs-maint.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
getent group isp-archive >/dev/null || groupadd -g 2470 isp-archive
REAL_RCLONE="$(command -v rclone)"; command -v age >/dev/null
mkdir -p "$T/bin"
# rclone with switches: $T/break = uploads fail, $T/corrupt = uploads arrive damaged (same size and time), $T/down = no bucket
cat >"$T/bin/rclone" <<STUB
#!/usr/bin/env bash
echo "\$*" >>"$T/calls"
[[ ! -e $T/down ]] || exit 1
if [[ \$1 == copyto && -e $T/break ]]; then exit 1; fi
"$REAL_RCLONE" "\$@" || exit
if [[ \$1 == copyto && -e $T/corrupt ]]; then
  to="\${@: -1}"; touch -r "\$to" "$T/ref"; printf X | dd of="\$to" bs=1 conv=notrunc status=none; touch -r "$T/ref" "\$to"
fi
STUB
chmod +x "$T/bin/rclone"
export PATH="$T/bin:$PATH" RCLONE_CONFIG="$T/rclone.conf" LOCK="$T/lock" KEEP_LOCAL_DAYS=60
touch "$RCLONE_CONFIG"
age-keygen -o "$T/key" 2>/dev/null
AGE_RECIPIENT="$(age-keygen -y "$T/key")"
export AGE_RECIPIENT AGE_IDENTITY="$T/key"

fail=0
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
day() { date -d "-$1 days" +%F; }
gz() { echo "nat/198.51.100.4/$(day "$1").log.gz"; }
src() { echo "$ARCHIVE_ROOT/$(gz "$1")"; }
sum() { sha256sum <"$1"; }
rc=0
maint() { rc=0; bash "$M" "$@" >"$T/out" 2>&1 || rc=$?; }
verified() { maint verify; [[ $rc == 0 ]]; }
uploads() { grep -c '^copyto' "$T/calls" || true; }
count() { find "$1" -type f | wc -l; }
listed() { grep -q . "$ARCHIVE_ROOT/MANIFEST/OFFSITE.list"; }
metric() { awk -v k="$1" 'index($0, k " ") == 1 { print $NF }' "$OUT_DIR/isp_logarchive.prom"; }
# sealed <days>: give the sealed file the time of a seal that many days ago
sealed() { [[ ! -e $(src "$1") ]] || touch -d "-$2 days -1 hour" "$(src "$1")"; }
write_day() {
  local f; f="$ARCHIVE_ROOT/nat/198.51.100.4/$(day "$1").log"
  mkdir -p "$(dirname "$f")"; echo "$(day "$1")T10:00:00+05:30 198.51.100.4 firewall,info ISPNAT line of $(day "$1")" >"$f"
  touch -d "$(day "$1") 10:00:00" "$f"
}
damage() { touch -r "$1" "$T/ref"; printf X | dd of="$1" bs=1 conv=notrunc status=none; touch -r "$T/ref" "$1"; }
# Fresh archive with a bucket that is still empty: days 70, 61, 60, 30 and 1 sealed, today still open.
fresh() {
  rm -rf "$T/a" "$T/bucket" "$T/bucket2" "$T/prom" "$T"/{break,corrupt,down}
  export ARCHIVE_ROOT="$T/a" OUT_DIR="$T/prom" OFFLOAD_CONF=/dev/null LOG_REMOTE="" LOG_ENCRYPT="$1"
  mkdir -p "$T/prom" "$T/bucket"
  local d; for d in 70 61 60 30 1 0; do write_day "$d"; done
  maint run
  for d in 70 61 60 30; do sealed "$d" "$d"; done
  LOG_REMOTE="$T/bucket"; : >"$T/calls"
}

for enc in no yes; do
  echo "== LOG_ENCRYPT=$enc"
  x=""; [[ $enc == no ]] || x=.age
  fresh "$enc"
  sum30="$(sum "$(src 30)")"; sum70="$(sum "$(src 70)")"
  maint run
  ok "first run uploads every sealed day" '[[ $(find "$T/bucket" -name "*.log.gz$x" | wc -l) == 5 && $(count "$T/bucket") == 5 ]]'
  ok "today is not uploaded and stays open" '[[ -e $ARCHIVE_ROOT/nat/198.51.100.4/$(day 0).log ]]'
  ok "older than 60 days is gone here, the rest stays" '[[ ! -e $(src 70) && ! -e $(src 61) && -e $(src 60) && -e $(src 30) && -e $(src 1) ]]'
  ok "verify passes" verified
  ok "nothing pending" '[[ $(metric isp_logarchive_offload_pending_files) == 0 ]]'
  : >"$T/calls"; maint run
  ok "second run uploads nothing" '[[ $(uploads) == 0 && $(count "$T/bucket") == 5 ]]'

  maint fetch "$(day 70)"
  ok "fetch brings a deleted day back unchanged" '[[ $rc == 0 && $(sum "$(src 70)") == "$sum70" ]]'
  : >"$T/calls"; maint run
  ok "a fetched day stays and is not uploaded again" '[[ -e $(src 70) && $(uploads) == 0 ]]'
  sealed 70 62; maint run
  ok "a fetched day goes again after 60 days" '[[ ! -e $(src 70) && -e $T/bucket/$(gz 70)$x ]]'
  rm -f "$(src 30)"; maint fetch "$(day 30)"
  ok "fetch works for a day younger than 60 days" '[[ $rc == 0 && $(sum "$(src 30)") == "$sum30" ]]'
  ok "verify passes" verified

  fresh "$enc"; touch "$T/break"; maint run
  ok "failed upload: every file stays, even past 60 days" '[[ $rc == 0 && -e $(src 70) && -e $(src 61) && -e $(src 1) ]]'
  ok "failed upload is not listed as off-site" '! listed'
  ok "sealed over 2 days ago and not in the bucket: pending" '[[ $(metric isp_logarchive_offload_pending_files) == 4 ]]'
  ok "verify passes" verified
  rm "$T/break"; maint run
  ok "the next night uploads all and deletes only the old ones" '[[ $(count "$T/bucket") == 5 && ! -e $(src 70) && -e $(src 30) && $(metric isp_logarchive_offload_pending_files) == 0 ]]'
  ok "verify passes" verified

  fresh "$enc"; sum70="$(sum "$(src 70)")"; touch "$T/corrupt"; maint run
  ok "wrong checksum: nothing deleted, nothing listed" '[[ $rc == 0 && -e $(src 70) && -e $(src 61) && $(count "$T/bucket") == 5 ]] && ! listed'
  ok "verify passes" verified
  rm "$T/corrupt"; maint run
  ok "the damaged bucket copies are replaced the next night" '[[ ! -e $(src 70) ]] && maint fetch "$(day 70)" && [[ $rc == 0 && $(sum "$(src 70)") == "$sum70" ]]'
  ok "verify passes" verified

  fresh "$enc"; maint run; rm -f "$T/bucket/$(gz 60)$x"; sealed 60 62; touch "$T/break"; maint run
  ok "listed, but missing in the bucket: kept here" '[[ -e $(src 60) ]]'
  rm "$T/break"; maint run
  ok "and uploaded again before it goes" '[[ -e $T/bucket/$(gz 60)$x && ! -e $(src 60) ]]'
  ok "verify passes" verified

  fresh "$enc"; maint run; sealed 60 62; damage "$T/bucket/$(gz 60)$x"; maint run
  ok "bucket copy damaged later: kept here" '[[ -e $(src 60) ]]'
  maint run
  ok "and replaced the next night, before it goes" '[[ ! -e $(src 60) ]] && maint fetch "$(day 60)" && [[ $rc == 0 && -e $(src 60) ]]'

  fresh "$enc"; maint run; touch "$T/down"; sealed 60 62; maint run
  ok "bucket unreachable: the run finishes and deletes nothing" '[[ $rc == 0 && -e $(src 60) && -e $(src 30) ]]'
  ok "verify passes" verified

  fresh "$enc"; maint run; before="$(sum "$T/bucket/$(gz 60)$x")"
  rm -f "$(src 60)"; echo changed | gzip >"$(src 60)"; sealed 60 62; maint run
  ok "a file changed here is kept and never replaces the bucket copy" '[[ -e $(src 60) && $(sum "$T/bucket/$(gz 60)$x") == "$before" ]]'
  ok "verify reports it" '! verified'

  # Bucket move as in the runbook (copy, compare, switch), with one day that never made it to the new bucket.
  fresh "$enc"; sum70="$(sum "$(src 70)")"; maint run
  "$REAL_RCLONE" copy "$T/bucket" "$T/bucket2"; rm -f "$T/bucket2/$(gz 30)$x"
  LOG_REMOTE="$T/bucket2"; : >"$T/calls"; maint run
  ok "new bucket: only the missing day goes up" '[[ $(uploads) == 1 && -e $T/bucket2/$(gz 30)$x && $(count "$T/bucket2") == 5 ]]'
  rm -rf "$T/bucket"; maint fetch "$(day 70)"
  ok "new bucket: an old day still comes back" '[[ $rc == 0 && $(sum "$(src 70)") == "$sum70" ]]'
  ok "verify passes" verified
  rm -rf "$T/bucket2"; mkdir "$T/bucket2"; sealed 60 62; touch "$T/break"; maint run
  ok "a new bucket without the copy never costs the local file" '[[ -e $(src 60) && -e $(src 30) ]]'
  ok "and that shows as pending" '[[ $(metric isp_logarchive_offload_pending_files) == 2 ]]'
done

echo "== OFFSITE.list written before this change (no checksum column)"
fresh no; maint run; maint fetch "$(day 70)"
sed -i 's/^\([^ ]* [^ ]* [^ ]*\) .*/\1/' "$ARCHIVE_ROOT/MANIFEST/OFFSITE.list"; : >"$T/calls"; maint run
ok "plain days are recognised in the bucket without a new upload" '[[ $(uploads) == 0 && -e $(src 30) ]]'
sealed 70 62; maint run
ok "and still leave after 60 days" '[[ ! -e $(src 70) && -e $T/bucket/$(gz 70) ]]'

echo "== retention, one run at a time"
fresh no; write_day 1100; maint run; was="$(find "$ARCHIVE_ROOT" -name "$(day 1100)*.gz" | wc -l)"; maint run
ok "days past 3 years are pruned as before" '[[ $was == 1 && -z $(find "$ARCHIVE_ROOT" -name "$(day 1100)*.gz") ]]'
ok "verify passes" verified
exec 9>"$T/lock"; flock 9; maint offload; busy=$rc; exec 9>&-
ok "a second offload does not run beside the first" '[[ $busy == 0 ]] && grep -q "already running" "$T/out"'

echo "== last NAT log per router"
last='isp_logarchive_source_last_write_timestamp_seconds{kind="nat",source="198.51.100.4"}'
yday="$(date -d "$(day 1) 10:00:00" +%s)"
fresh no; rm -f "$ARCHIVE_ROOT/nat/198.51.100.4/$(day 0).log"; maint run
ok "the last write of the router, not the time of sealing" '[[ $(metric "$last") == "$yday" ]]'
maint fetch "$(day 70)"; maint metrics
ok "a fetched day does not make a silent router look alive" '[[ -e $(src 70) && $(metric "$last") == "$yday" ]]'
rm -f "$ARCHIVE_ROOT"/nat/198.51.100.4/*.gz; maint run
ok "still known after every local day is gone" '[[ $(metric "$last") == "$yday" ]]'
touch -d @0 "$ARCHIVE_ROOT/nat/198.51.100.4/.last"; maint metrics
ok "marker set to 0 by hand (router taken out): no metric" '[[ -z $(metric "$last") ]]'
write_day 0; touch "$ARCHIVE_ROOT/nat/198.51.100.4/$(day 0).log"; maint metrics
ok "a new line in the open file counts at once" '(( $(date +%s) - $(metric "$last") < 60 ))'
fresh no; rm -f "$ARCHIVE_ROOT/nat/198.51.100.4/"{"$(day 0).log",.last}; maint metrics
ok "archive from before this change: time of the newest sealed line" '[[ $(metric "$last") == "$(date -d "$(day 1)T10:00:00+05:30" +%s)" ]]'

echo "== connection records (flow-collector.py) are sealed, copied, fetched and verified like NAT logs"
fresh no; D="$ARCHIVE_ROOT/nat/198.51.100.4"; F="nat/198.51.100.4/$(day 2).flow.log.gz"
echo "$(day 2)T10:00:00.000+05:30 198.51.100.4 ISPFLOW TCP NAT (100.64.0.5:5000->203.0.113.9:5001)->192.0.2.1:443 end $(day 2)T10:00:09.000+05:30 bytes 100" >"$D/$(day 2).flow.log"
echo "state" >"$D/.open"
maint run
ok "sealed next to that day's NAT log, and the collector's own copy left alone" '[[ -e $ARCHIVE_ROOT/$F && ! -e $D/$(day 2).flow.log && $(cat "$D/.open") == state ]] && verified'
ok "in the bucket" '[[ -e $T/bucket/$F && ! -e $T/bucket/nat/198.51.100.4/.open ]]'
touch -d "-62 days" "$ARCHIVE_ROOT/$F"; maint run
ok "old: only in the bucket" '[[ ! -e $ARCHIVE_ROOT/$F && -e $T/bucket/$F ]]'
maint fetch "$(day 2)"
ok "fetched back and verified" '[[ $rc == 0 ]] && zgrep -q ISPFLOW "$ARCHIVE_ROOT/$F"'

echo "== mikrotik/traffic-flow.rsc"
R="$HERE/../../../mikrotik/traffic-flow.rsc"
ok "no server address in it" 'grep -q "^:local serverIp \"\"" "$R" && ! grep -qE "[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+" "$R"'
ok "stops before it changes anything" 'e="$(grep -n ":error" "$R" | head -1 | cut -d: -f1)"; [[ -n $e && $e -lt $(grep -nE "^ */ip" "$R" | head -1 | cut -d: -f1) ]]'
ok "it and its undo change Traffic Flow only" '! grep -hE "^[^#]*(^|[ {\[])/[a-z]" "$R" "${R%.rsc}-remove.rsc" | grep -v "/ip traffic-flow"'

echo "== mikrotik/logging.rsc"
R="$HERE/../../../mikrotik/logging.rsc"
ok "no server address in it" 'grep -q "^:local syslogIp \"\"" "$R" && ! grep -qE "[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+" "$R"'
ok "stops before it changes anything" 'e="$(grep -n ":error" "$R" | head -1 | cut -d: -f1)"; [[ -n $e && $e -lt $(grep -nE "^/(system|ip)" "$R" | head -1 | cut -d: -f1) ]]'
ok "NAT logging is off unless asked for" 'grep -q "^:local natLog false" "$R"'
ok "finds the NAT rules with !disabled (disabled=no finds none on RouterOS 7.25)" '! grep -q "find .*disabled=no" "$R"'
ok "action name has letters and digits only (RouterOS 7.25)" 'grep -qE "^:local act \"[a-z0-9]+\"" "$R"'

((fail == 0)) && echo "log archive: all cases correct"
exit "$fail"
