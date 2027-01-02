#!/usr/bin/env bash
# End-to-end RADIUS checks for the PRD Step 1 checklist. Run as root on the RADIUS host (or CI runner).
# Usage: sudo INSTANCE=staging ./e2e.sh      (default staging; never point at production with live routers)
# Uses two router source IPs: 127.0.0.1 (ISP A) and the host's primary IP (ISP B).
set -Euo pipefail
INSTANCE="${INSTANCE:-staging}"
. "/etc/isp-radius/$INSTANCE.conf"
set -a; . "/etc/isp-radius/$INSTANCE.env"; set +a
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAINT="${MAINT:-/opt/isp-radius/scripts/maint.sh}"
NAS_A=127.0.0.1
RADLOG=/var/log/freeradius/radius.log
[[ "$INSTANCE" == staging ]] && RADLOG=/var/log/freeradius-staging/radius.log
NAS_B="${NAS_B:-$(hostname -I | awk '{print $1}')}"
SECRET_A="e2e-$(openssl rand -hex 8)"
SECRET_B="e2e-$(openssl rand -hex 8)"
PASS=0; FAIL=0; FAILED=()

q() { runuser -u postgres -- psql -XtAq -v ON_ERROR_STOP=1 -d "$DB" "$@"; }
rc() { # nas_ip port type secret "attr=val,attr=val"
# 5 s, 1 retry: CI load can delay a reply past 2 s (reject_delay adds 1 s); checks that expect no reply wait ~10 s.
  printf '%s\n' "$5" | radclient -x -r 1 -t 5 "$1:$2" "$3" "$4" 2>&1 || true
}
auth() { rc "$1" "$AUTH_PORT" auth "$2" "$3"; }
acct() { rc "$1" "$ACCT_PORT" acct "$2" "$3"; }
check() { # name, command...
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then PASS=$((PASS + 1)); printf '  \033[32mPASS\033[0m %s\n' "$name"
  else FAIL=$((FAIL + 1)); FAILED+=("$name"); printf '  \033[31mFAIL\033[0m %s\n' "$name"; explain "$@"; fi
}
# On a failure: the check and its expected pattern, the last radclient output ($r) in full, the newest auth log rows
# and the end of the FreeRADIUS log, so a timeout (no reply) can be told apart from a wrong reply. Every attribute
# whose name holds Password or MS-CHAP is masked wherever it appears; the raw arguments are never printed.
mask() { sed -E 's/(([A-Za-z0-9-]*(Password|MS-CHAP)[A-Za-z0-9-]*)[[:space:]]*=[[:space:]]*)("[^"]*"|[^,[:space:]]*)/\1"****"/Ig'; }
explain() {
  printf '    check: %s, expecting: %s\n' "$1" "${*: -1}" | mask
  # eq checks compare two values: show what came back (e.g. a count from the database).
  [[ "$1" == eq ]] && printf '    got: %s\n' "$2" | mask
  printf '    last reply (r):\n'
  sed 's/^/      | /' <<<"${r:-<none>}" | mask
  printf '    newest auth log rows (e2e ISPs):\n'
  q -c "SELECT to_char(authdate, 'HH24:MI:SS.MS') || ' ' || username || ' ' || reply || ' ' || coalesce(reason, '')
          FROM radpostauth WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'e2e-%')
         ORDER BY authdate DESC, id DESC LIMIT 3" 2>&1 | sed 's/^/      | /' | mask
  printf '    FreeRADIUS log (last 8 lines):\n'
  tail -n 8 "$RADLOG" 2>&1 | sed 's/^/      | /' | mask
}
has() { grep -qE -- "$2" <<<"$1"; }
lacks() { ! grep -qE -- "$2" <<<"$1"; }
reason() { q -c "SELECT reason FROM radpostauth WHERE tenant_id=$1 AND username='$2' ORDER BY authdate DESC, id DESC LIMIT 1"; }
eq() { [[ "$1" == "$2" ]]; }

cleanup() {
  q <<'SQL' >/dev/null
DELETE FROM sessions_to_disconnect WHERE radacctid IN
  (SELECT radacctid FROM radacct WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'e2e-%'));
DELETE FROM session_replacements WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'e2e-%');
DELETE FROM radacct WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'e2e-%');
DELETE FROM radpostauth WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'e2e-%');
DELETE FROM tenants WHERE slug LIKE 'e2e-%';
SQL
}
trap 'cleanup; "$MAINT" "$INSTANCE" nas-watch >/dev/null 2>&1 || true' EXIT

echo "e2e on instance=$INSTANCE db=$DB auth=$AUTH_PORT acct=$ACCT_PORT nas_a=$NAS_A nas_b=$NAS_B"
cleanup
"$MAINT" "$INSTANCE" nas-watch >/dev/null

q -1 -v key="$RADIUS_PW_KEY" -v nas_a="$NAS_A" -v nas_b="$NAS_B" -v sa="$SECRET_A" -v sb="$SECRET_B" <<'SQL' || { echo 'seed failed' >&2; exit 1; }
INSERT INTO tenants (slug, name, expired_mode) VALUES ('e2e-a', 'E2E ISP A', 'walled'), ('e2e-b', 'E2E ISP B', 'walled');
INSERT INTO plans (tenant_id, name, rate_limit, fup_rate, ip_pool, sim_use)
SELECT id, 'p50', '50M/50M', '5M/5M', NULL, 1 FROM tenants WHERE slug = 'e2e-a' UNION ALL
SELECT id, 'pool', '20M/20M', NULL, 'pool-e2e', 1 FROM tenants WHERE slug = 'e2e-a' UNION ALL
SELECT id, 'p100', '100M/100M', NULL, NULL, 1 FROM tenants WHERE slug = 'e2e-b';
INSERT INTO plan_attributes (plan_id, attribute, op, value)
SELECT id, 'Idle-Timeout', ':=', '900' FROM plans WHERE name = 'pool';
CREATE TEMP TABLE seed (slug text, username text, pw text, plan text, status text, expires interval,
                        static_ip inet, mac text, sim int, fup boolean);
INSERT INTO seed VALUES
  ('e2e-a', 'e2e-user',      'Pa55-user',  'p50',  'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-shared',    'Pa55-sharA', 'p50',  'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-b', 'e2e-shared',    'Pa55-sharB', 'p100', 'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-b', 'e2e-buser',     'Pa55-buser', 'p100', 'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-suspended', 'Pa55-x',     'p50',  'suspended', '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-disabled',  'Pa55-x',     'p50',  'disabled',  '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-terminated', 'Pa55-x',    'p50',  'terminated', '30 days', NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-expired',   'Pa55-x',     'p50',  'active',    '-1 day',   NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-noplan',    'Pa55-x',     NULL,   'active',    NULL,       NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-mac',       'Pa55-x',     'p50',  'active',    '30 days',  NULL, 'AA:BB:CC:DD:EE:FF', NULL, false),
  ('e2e-a', 'e2e-static',    'Pa55-x',     'p50',  'active',    '30 days',  '100.64.9.9', NULL, NULL, false),
  ('e2e-a', 'e2e-pool',      'Pa55-x',     'pool', 'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-fup',       'Pa55-x',     'p50',  'active',    '30 days',  NULL, NULL, NULL, true),
  ('e2e-a', 'e2e-sim',       'Pa55-x',     'p50',  'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-acct',      'Pa55-x',     'p50',  'active',    '30 days',  NULL, NULL, NULL, false),
  ('e2e-a', 'e2e-realm@123', 'Pa55-x',     'p50',  'active',    '30 days',  NULL, NULL, NULL, false);
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, status, expires_at, static_ip, mac_lock, sim_use, fup_active)
SELECT t.id, s.username, radius_encrypt_password(s.pw, :'key'), p.id, s.status,
       CASE WHEN s.expires IS NOT NULL THEN now() + s.expires END, s.static_ip, s.mac, s.sim, s.fup
  FROM seed s JOIN tenants t ON t.slug = s.slug LEFT JOIN plans p ON p.tenant_id = t.id AND p.name = s.plan;
INSERT INTO nas (tenant_id, nasname, shortname, secret)
SELECT id, :'nas_a'::inet, 'e2e-router-a', :'sa' FROM tenants WHERE slug = 'e2e-a' UNION ALL
SELECT id, :'nas_b'::inet, 'e2e-router-b', :'sb' FROM tenants WHERE slug = 'e2e-b';
SQL
TA="$(q -c "SELECT id FROM tenants WHERE slug='e2e-a'")"
TB="$(q -c "SELECT id FROM tenants WHERE slug='e2e-b'")"

echo "[routers]"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
check "unregistered router is ignored before the NAS watcher runs" lacks "$r" "Received Access"
"$MAINT" "$INSTANCE" nas-watch >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
check "router added to nas is accepted after the NAS watcher (FR-R11)" has "$r" "Received Access-Accept"

echo "[authentication methods]"
check "PAP accepted with plan speed" has "$r" 'Mikrotik-Rate-Limit = "50M/50M"'
check "Access-Accept carries Message-Authenticator" has "$r" "Message-Authenticator"
check "Acct-Interim-Interval = 300" has "$r" "Acct-Interim-Interval = 300"
st="$(sed -n 's/.*Session-Timeout = \([0-9]*\).*/\1/p' <<<"$r")"
check "Session-Timeout = time to expiry (~30 days)" test "${st:-0}" -gt 2591000 -a "${st:-0}" -le 2592000
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,CHAP-Password=Pa55-user')"
check "CHAP accepted with plan speed" has "$(tr '\n' ' ' <<<"$r")" 'Access-Accept.*Mikrotik-Rate-Limit = "50M/50M"'
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,MS-CHAP-Password=Pa55-user')"
check "MS-CHAPv1 accepted" has "$r" "Received Access-Accept"
r="$(python3 "$DIR/mschapv2.py" "$NAS_A" "$AUTH_PORT" "$SECRET_A" e2e-user Pa55-user 2>&1)"
check "MS-CHAPv2 accepted with MS-CHAP2-Success and MPPE keys" has "$(tr '\n' ' ' <<<"$r")" "ACCEPT mppe-keys success-attr"
r="$(python3 "$DIR/mschapv2.py" "$NAS_A" "$AUTH_PORT" "$SECRET_A" e2e-user wrong 2>&1)"
check "MS-CHAPv2 wrong password rejected" has "$r" "REJECT"
PROBE="$DIR/../scripts/probe.py"
r="$(python3 "$PROBE" "$NAS_A" "$AUTH_PORT" "$NAS_A" "$SECRET_A" e2e-user Pa55-user 2>&1)"
check "synthetic probe (WP 4.9): accept with verified reply authenticator" has "$r" "^accept [0-9.]+$"
r="$(python3 "$PROBE" "$NAS_A" "$AUTH_PORT" "$NAS_A" "$SECRET_A" e2e-user wrong 2>&1)"
check "synthetic probe: wrong password is a reject, not an accept" has "$r" "^reject "
r="$(python3 "$PROBE" "$NAS_A" "$AUTH_PORT" "$NAS_A" "wrong-secret-123" e2e-user Pa55-user 1 2>&1)"
check "synthetic probe: wrong secret fails" lacks "$r" "^accept"

echo "[rejects with reasons]"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=nope')"
check "wrong password rejected" has "$r" "Received Access-Reject"
check "  reason logged: Wrong password" eq "$(reason "$TA" e2e-user)" "Wrong password"
check "  Reply-Message carries the reason" has "$r" 'Reply-Message = "Wrong password"'
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-ghost,User-Password=x')"
check "unknown user rejected, reason logged" eq "$(reason "$TA" e2e-ghost)" "User not found"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-suspended,User-Password=Pa55-x' >/dev/null
check "suspended user rejected, reason logged" eq "$(reason "$TA" e2e-suspended)" "Account suspended"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-disabled,User-Password=Pa55-x' >/dev/null
check "disabled user rejected, reason logged" eq "$(reason "$TA" e2e-disabled)" "Account disabled"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-terminated,User-Password=Pa55-x')"
check "terminated user rejected" has "$r" "Received Access-Reject"
check "  reason logged: Account terminated" eq "$(reason "$TA" e2e-terminated)" "Account terminated"
q -c "UPDATE tenants SET status='suspended' WHERE id=$TB"
r="$(auth "$NAS_B" "$SECRET_B" 'User-Name=e2e-buser,User-Password=Pa55-buser')"
check "suspended ISP: its users rejected, reason logged" eq "$(reason "$TB" e2e-buser)" "Service provider suspended"
q -c "UPDATE tenants SET status='active' WHERE id=$TB"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-realm@123,User-Password=Pa55-x')"
check "username with a dotless realm (john@123) accepted" has "$r" "Received Access-Accept"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=E2E-User,User-Password=Pa55-user')"
check "username matched ignoring case (E2E-User = e2e-user)" has "$r" "Received Access-Accept"
check "  auth log keeps the subscriber's username" eq "$(q -c "SELECT username FROM radpostauth WHERE tenant_id=$TA ORDER BY authdate DESC, id DESC LIMIT 1")" "e2e-user"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-realm@.x,User-Password=Pa55-x' >/dev/null
check "username filter reject logs the filter's reason, not 'User not found'" \
  eq "$(reason "$TA" 'e2e-realm@.x')" "Rejected: Realm begins with a dot"
lacks_rate() { lacks "$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-suspended,User-Password=Pa55-x')" "Mikrotik-Rate-Limit"; }
check "Access-Reject carries no plan attributes" lacks_rate

echo "[multi-tenant]"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-shared,User-Password=Pa55-sharA')"
check "same username, ISP A router -> ISP A plan" has "$r" 'Mikrotik-Rate-Limit = "50M/50M"'
r="$(auth "$NAS_B" "$SECRET_B" 'User-Name=e2e-shared,User-Password=Pa55-sharB')"
check "same username, ISP B router -> ISP B plan" has "$r" 'Mikrotik-Rate-Limit = "100M/100M"'
r="$(auth "$NAS_B" "$SECRET_B" 'User-Name=e2e-shared,User-Password=Pa55-sharA')"
check "ISP A password does not work through ISP B router" has "$r" "Received Access-Reject"
auth "$NAS_B" "$SECRET_B" 'User-Name=e2e-user,User-Password=Pa55-user' >/dev/null
check "ISP A user cannot log in through ISP B router" eq "$(reason "$TB" e2e-user)" "User not found"

echo "[plans and states]"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-expired,User-Password=Pa55-x')"
check "expired user accepted at slow speed" has "$r" 'Mikrotik-Rate-Limit = "256k/256k"'
check "  expired user gets address list 'expired' (pay-page redirect)" has "$r" 'Mikrotik-Address-List = "expired"'
check "  expired session limited to 3600 s" has "$r" "Session-Timeout = 3600"
check "  accept logged with reason 'Plan expired'" eq "$(reason "$TA" e2e-expired)" "Plan expired"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-noplan,User-Password=Pa55-x')"
check "user without plan treated as expired" has "$r" 'Mikrotik-Address-List = "expired"'
q -c "UPDATE tenants SET expired_mode = 'reject' WHERE id = $TA" >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-expired,User-Password=Pa55-x')"
check "expired_mode=reject: expired user rejected" has "$r" "Received Access-Reject"
check "  reject logged with reason 'Subscriber account expired'" eq "$(reason "$TA" e2e-expired)" "Subscriber account expired"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-noplan,User-Password=Pa55-x')"
check "  user without plan rejected" has "$r" "Received Access-Reject"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
check "  active user still accepted" has "$r" "Received Access-Accept"
q -c "UPDATE tenants SET expired_mode = 'walled' WHERE id = $TA" >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-static,User-Password=Pa55-x')"
check "static IP -> Framed-IP-Address" has "$r" "Framed-IP-Address = 100.64.9.9"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pool,User-Password=Pa55-x')"
check "plan pool -> Framed-Pool" has "$r" 'Framed-Pool = "pool-e2e"'
check "plan_attributes appended" has "$r" "Idle-Timeout = 900"

echo "[Address types: the login router's default pool]"
q -1 -v key="$RADIUS_PW_KEY" <<'SQL' >/dev/null
INSERT INTO plans (tenant_id, name, rate_limit, ip_pool, sim_use, addr_type)
SELECT id, 'priv', '10M/10M', NULL, 1, 'private_dynamic' FROM tenants WHERE slug = 'e2e-a' UNION ALL
SELECT id, 'pub', '10M/10M', NULL, 1, 'public_dynamic' FROM tenants WHERE slug = 'e2e-a';
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, status, expires_at)
SELECT t.id, u.name, radius_encrypt_password('Pa55-x', :'key'), p.id, 'active', now() + interval '30 days'
  FROM tenants t JOIN (VALUES ('e2e-priv', 'priv'), ('e2e-pub', 'pub')) AS u(name, plan) ON true
  JOIN plans p ON p.tenant_id = t.id AND p.name = u.plan
 WHERE t.slug = 'e2e-a';
SQL
legacy_reply() { q -c "SELECT string_agg(attribute || ' ' || value, ';' ORDER BY attribute) FROM radius_reply('$NAS_A', 'e2e-pool') WHERE attribute <> 'Session-Timeout'"; }
LEGACY_BEFORE="$(legacy_reply)"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-priv,User-Password=Pa55-x')"
check "private type, router has no default: accepted without Framed-Pool (router's own pool)" \
  has "$r" "Received Access-Accept"
check "  no Framed-Pool sent" lacks "$r" "Framed-Pool"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pub,User-Password=Pa55-x')"
check "public type, router has no default public pool: rejected" has "$r" "Received Access-Reject"
check "  reason logged: No public address pool on this router" \
  eq "$(reason "$TA" e2e-pub)" "No public address pool on this router"
q -c "UPDATE nas SET private_pool = 'e2e-priv-pool', public_pool = 'e2e-pub-pool' WHERE nasname = '$NAS_A'" >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-priv,User-Password=Pa55-x')"
check "private type -> the router's default private pool" has "$r" 'Framed-Pool = "e2e-priv-pool"'
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pub,User-Password=Pa55-x')"
check "public type -> the router's default public pool" has "$r" 'Framed-Pool = "e2e-pub-pool"'
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pool,User-Password=Pa55-x')"
check "legacy plan with a pool name: still its own pool on a router with defaults" has "$r" 'Framed-Pool = "pool-e2e"'
check "  legacy plan reply identical with and without router defaults" eq "$(legacy_reply)" "$LEGACY_BEFORE"
q -c "UPDATE nas SET private_pool = NULL, public_pool = NULL WHERE nasname = '$NAS_A'" >/dev/null

echo "[Fixed public IPs: only through the router the address is routed to]"
FIX_A=e2efix00000000000000000a
FIX_A2=e2efix00000000000000000b
q -1 -v key="$RADIUS_PW_KEY" -v nas_a="$NAS_A" -v fa="$FIX_A" -v fa2="$FIX_A2" <<'SQL' >/dev/null
UPDATE nas SET external_id = :'fa' WHERE nasname = :'nas_a'::inet;
INSERT INTO nas (tenant_id, nasname, shortname, secret, external_id)
SELECT id, '192.0.2.250', 'e2e-router-a2', 'unused-secret-1234', :'fa2' FROM tenants WHERE slug = 'e2e-a';
INSERT INTO plans (tenant_id, name, rate_limit, ip_pool, sim_use, addr_type)
SELECT id, 'fixed', '10M/10M', NULL, 1, 'public_fixed' FROM tenants WHERE slug = 'e2e-a';
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, status, expires_at, static_ip, fixed_nas_ext)
SELECT t.id, u.name, radius_encrypt_password('Pa55-x', :'key'), p.id, 'active', now() + interval '30 days', u.ip::inet, u.ext
  FROM tenants t
  JOIN (VALUES ('e2e-fix-none', NULL, NULL), ('e2e-fix-here', '203.0.113.10', :'fa'),
               ('e2e-fix-there', '203.0.113.11', :'fa2')) AS u(name, ip, ext) ON true
  JOIN plans p ON p.tenant_id = t.id AND p.name = 'fixed'
 WHERE t.slug = 'e2e-a';
SQL
# A new router row: restart FreeRADIUS now (as the seed does), not at a random later check from the 30 s timer.
"$MAINT" "$INSTANCE" nas-watch >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-fix-none,User-Password=Pa55-x')"
check "public fixed plan without an assigned address: rejected" has "$r" "Received Access-Reject"
check "  reason logged: No fixed IP assigned" eq "$(reason "$TA" e2e-fix-none)" "No fixed IP assigned"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-fix-here,User-Password=Pa55-x')"
check "fixed IP through its own router -> Framed-IP-Address" has "$r" "Framed-IP-Address = 203.0.113.10"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-fix-there,User-Password=Pa55-x')"
check "fixed IP through another router: rejected" has "$r" "Received Access-Reject"
check "  reason logged: Fixed IP belongs to router e2e-router-a2" \
  eq "$(reason "$TA" e2e-fix-there)" "Fixed IP belongs to router e2e-router-a2"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-static,User-Password=Pa55-x')"
check "hand-typed static IP (no fixed router) still works on any router" has "$r" "Framed-IP-Address = 100.64.9.9"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-fup,User-Password=Pa55-x')"
check "FUP active -> FUP speed + address list 'fup'" has "$(tr '\n' ' ' <<<"$r")" 'Mikrotik-Rate-Limit = "5M/5M".*Mikrotik-Address-List = "fup"'

echo "[MAC lock and simultaneous use]"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-mac,User-Password=Pa55-x,Calling-Station-Id=aa-bb-cc-dd-ee-ff')"
check "MAC lock: correct MAC accepted (case/dash-insensitive)" has "$r" "Received Access-Accept"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-mac,User-Password=Pa55-x,Calling-Station-Id=11:22:33:44:55:66' >/dev/null
check "MAC lock: other MAC rejected, reason logged" eq "$(reason "$TA" e2e-mac)" "MAC address not allowed"
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Start,User-Name=E2E-Sim,Acct-Session-Id=sim-1,NAS-IP-Address=127.0.0.1,Framed-IP-Address=100.64.1.1' >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-sim,User-Password=Pa55-x')"
check "second login while online rejected (one-login limit; Start sent as E2E-Sim)" has "$r" "Received Access-Reject"
check "  reason logged: already logged in" eq "$(reason "$TA" e2e-sim)" "You are already logged in - access denied"
q -c "UPDATE radacct SET acctupdatetime = now() - interval '16 minutes' WHERE tenant_id=$TA AND username='e2e-sim'"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-sim,User-Password=Pa55-x')"
check "silent (crashed-router) session does not block login" has "$r" "Received Access-Accept"

echo "[reconnect from the same device: power cut, no Accounting-On]"
q -1 -v key="$RADIUS_PW_KEY" >/dev/null <<SQL
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, expires_at)
SELECT $TA, 'e2e-pc' || g, radius_encrypt_password('Pa55-x', :'key'), p.id, now() + interval '30 days'
  FROM plans p, generate_series(1, 100) g WHERE p.tenant_id = $TA AND p.name = 'p50';
SQL
pc() { # auth|acct, "attributes" (%d = customer number, %02x = its MAC byte): 100 customers in flight together
  local port="$ACCT_PORT" i; [[ "$1" == auth ]] && port="$AUTH_PORT"
  # -r 2: with -r 1 radclient -p can quit (exit 0) before it has read every reply.
  # shellcheck disable=SC2059 # the attributes are the format
  for i in $(seq 1 100); do printf "User-Name=e2e-pc%d,NAS-IP-Address=127.0.0.1,$2\n\n" "$i" "$i" "$i"; done \
    | radclient -x -p 100 -r 2 -t 10 "$NAS_A:$port" "$1" "$SECRET_A" 2>&1 || true
}
pc acct 'Acct-Status-Type=Start,Acct-Session-Id=pc-old-%d,Calling-Station-Id=AA:BB:CC:00:01:%02X' >/dev/null
check "100 customers online before the power cut" \
  eq "$(q -c "SELECT count(*) FROM radacct WHERE tenant_id=$TA AND username LIKE 'e2e-pc%' AND acctstoptime IS NULL")" "100"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pc1,User-Password=Pa55-x,Calling-Station-Id=AA:BB:CC:00:02:01')"
check "another device is still rejected while the account is online" has "$r" "Received Access-Reject"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pc1,User-Password=Pa55-x')"
check "a login without a MAC is still rejected while the account is online" has "$r" "Received Access-Reject"
r="$(pc auth 'User-Password=Pa55-x,NAS-Port=%d,Calling-Station-Id=aa-bb-cc-00-01-%02x')"
check "all 100 log in at once from the same devices (MAC case and separators ignored)" \
  eq "$(grep -c 'Sent Access-Request' <<<"$r")/$(grep -c 'Received Access-Accept' <<<"$r")" "100/100"
r="$(pc acct 'Acct-Status-Type=Start,Acct-Session-Id=pc-new-%d,Calling-Station-Id=aa-bb-cc-00-01-%02x')"
check "  all 100 new sessions answered" eq "$(grep -c 'Received Accounting-Response' <<<"$r")" "100"
check "  each account has one open session, the new one; the old one closed as Session-Replaced" \
  eq "$(q -c "SELECT count(*) FILTER (WHERE acctstoptime IS NULL AND acctsessionid LIKE 'pc-new-%') || '/' ||
                     count(*) FILTER (WHERE acctterminatecause = 'Session-Replaced' AND acctsessionid LIKE 'pc-old-%') || '/' || count(*)
                FROM radacct WHERE tenant_id=$TA AND username LIKE 'e2e-pc%'")" "100/100/200"
check "  the router is asked to disconnect all 100 old sessions" \
  eq "$(q -c "SELECT count(*) FROM sessions_to_disconnect d JOIN radacct a USING (radacctid) WHERE a.tenant_id=$TA AND a.acctsessionid LIKE 'pc-old-%'")" "100"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pc1,User-Password=Pa55-x,Calling-Station-Id=AA:BB:CC:00:02:01')"
check "  another device is still rejected after the reconnect" has "$r" "Received Access-Reject"
mac1='Calling-Station-Id=AA:BB:CC:00:01:01'
for i in 2 3; do acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Start,User-Name=e2e-pc1,Acct-Session-Id=pc-again-$i,NAS-IP-Address=127.0.0.1,$mac1" >/dev/null; done
r="$(auth "$NAS_A" "$SECRET_A" "User-Name=e2e-pc1,User-Password=Pa55-x,$mac1")"
check "after 3 replacements in 24 hours the same device is rejected too" has "$r" "Received Access-Reject"
check "  its live session stays open" \
  eq "$(q -c "SELECT string_agg(acctsessionid, ',') FROM radacct WHERE tenant_id=$TA AND username='e2e-pc1' AND acctstoptime IS NULL")" "pc-again-3"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-pc2,User-Password=Pa55-x,Calling-Station-Id=AA:BB:CC:00:01:02')"
check "  a customer with one replacement can still reconnect" has "$r" "Received Access-Accept"
q -c "DELETE FROM sessions_to_disconnect WHERE radacctid IN (SELECT radacctid FROM radacct WHERE tenant_id=$TA)" \
  -c "DELETE FROM radacct WHERE tenant_id=$TA AND username LIKE 'e2e-pc%'" >/dev/null

echo "[accounting]"
base='User-Name=e2e-acct,Acct-Session-Id=acct-1,NAS-IP-Address=127.0.0.1,NAS-Port-Id=ether1,Framed-IP-Address=100.64.2.2,Calling-Station-Id=AA:00:00:00:00:01'
r="$(acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Start,$base")"
check "Start answered with Accounting-Response" has "$r" "Received Accounting-Response"
row() { q -c "SELECT $1 FROM radacct WHERE tenant_id=$TA AND username='$2' ORDER BY acctstarttime DESC LIMIT 1"; }
check "Start creates open session row with ISP from router IP" eq "$(row "(acctstoptime IS NULL)::text || '/' || host(framedipaddress)" e2e-acct)" "true/100.64.2.2"
acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Interim-Update,$base,Acct-Session-Time=600,Acct-Input-Octets=100,Acct-Input-Gigawords=2,Acct-Output-Octets=5,Acct-Output-Gigawords=3" >/dev/null
check "Interim records > 4 GB using Gigawords" eq "$(row "acctinputoctets || '/' || acctoutputoctets || '/' || acctsessiontime" e2e-acct)" "8589934692/12884901893/600"
acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Stop,$base,Acct-Session-Time=900,Acct-Input-Octets=200,Acct-Input-Gigawords=2,Acct-Terminate-Cause=User-Request" >/dev/null
check "Stop closes the session with cause and final counters" eq "$(row "(acctstoptime IS NOT NULL)::text || '/' || acctterminatecause || '/' || acctinputoctets" e2e-acct)" "true/User-Request/8589934792"
check "duplicate Stop is answered and changes nothing" has "$(acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Stop,$base,Acct-Session-Time=900")" "Accounting-Response"
lost='User-Name=e2e-acct,Acct-Session-Id=acct-lost,NAS-IP-Address=127.0.0.1'
acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Interim-Update,$lost,Acct-Session-Time=3600,Acct-Input-Octets=1" >/dev/null
check "lost Start: Interim creates the session back-dated by session time" \
  eq "$(q -c "SELECT (abs(extract(epoch FROM acctstarttime - (now() - interval '3600 seconds'))) < 30)::text FROM radacct WHERE acctsessionid='acct-lost'")" "true"
for i in 1 2; do acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=Start,User-Name=e2e-acct,Acct-Session-Id=boot-$i,NAS-IP-Address=127.0.0.1" >/dev/null; done
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Accounting-On,NAS-IP-Address=127.0.0.1' >/dev/null
check "router reboot (Accounting-On) closes its open sessions" \
  eq "$(q -c "SELECT count(*) FILTER (WHERE acctterminatecause='NAS-Reboot')::text || '/' || count(*) FILTER (WHERE acctstoptime IS NULL) FROM radacct WHERE tenant_id=$TA")" "4/0"
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Start,User-Name=e2e-acct,Acct-Session-Id=stale-1,NAS-IP-Address=127.0.0.1' >/dev/null
q -c "UPDATE radacct SET acctupdatetime = now() - interval '16 minutes' WHERE acctsessionid='stale-1'"
"$MAINT" "$INSTANCE" stale >/dev/null
check "session silent for 15 minutes closed as Stale-Session" eq "$(q -c "SELECT acctterminatecause FROM radacct WHERE acctsessionid='stale-1'")" "Stale-Session"
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Interim-Update,User-Name=e2e-acct,Acct-Session-Id=stale-1,NAS-IP-Address=127.0.0.1,Acct-Session-Time=1200' >/dev/null
check "later Interim reopens a stale-closed session" eq "$(q -c "SELECT (acctstoptime IS NULL)::text FROM radacct WHERE acctsessionid='stale-1'")" "true"
check "sessions land in monthly partitions, not the default" eq "$(q -c "SELECT count(*) FROM radacct_default WHERE tenant_id IN ($TA,$TB)")" "0"
check "partition maintenance is idempotent" eq "$(q -c "SELECT radius_ensure_partitions(1)")" "0"

echo "[accounting continuity after Accounting-On while sessions stay up (CHR-020)]"
# Own usernames: a session of the same user started after the close blocks recovery (tested below).
# Times are set with Acct-Delay-Time (seconds before now): sessions start ~900 s ago, Accounting-On ~300 s ago.
cont() { acct "$NAS_A" "$SECRET_A" "Acct-Status-Type=$1,User-Name=$2,Acct-Session-Id=$3,NAS-IP-Address=127.0.0.1,Acct-Delay-Time=$4${5:+,$5}" >/dev/null; }
st() { q -c "SELECT (acctstoptime IS NULL)::text || '/' || coalesce(acctterminatecause, '-') || '/' || acctinputoctets || '/' || acctsessiontime FROM radacct WHERE tenant_id=$TA AND acctsessionid='$1'"; }
# Closed by Accounting-On: session time = close - start, from packets sent seconds apart (one-second timestamps).
stc() { q -c "SELECT (acctstoptime IS NULL)::text || '/' || coalesce(acctterminatecause, '-') || '/' || acctinputoctets || '/' || (acctsessiontime BETWEEN 600 AND 630)::text FROM radacct WHERE tenant_id=$TA AND acctsessionid='$1'"; }
for sid in cont-1 late-1 reuse-1 stop-1 shrink-1 dup-1 old-1; do
  u=e2e-cont; [[ $sid == dup-1 ]] && u=e2e-dup
  cont Start "$u" "$sid" 900
  cont Interim-Update "$u" "$sid" 600 'Acct-Session-Time=300,Acct-Input-Octets=1000'
done
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Accounting-On,NAS-IP-Address=127.0.0.1,Acct-Delay-Time=300' >/dev/null
check "Accounting-On closes the open sessions as NAS-Reboot" eq "$(stc cont-1)" "false/NAS-Reboot/1000/true"
cont Interim-Update e2e-cont cont-1 60 'Acct-Session-Time=840,Acct-Input-Octets=5000'
check "  same continuous session reports again: reopened with its counters (usage kept)" eq "$(st cont-1)" "true/-/5000/840"
cont Interim-Update e2e-cont late-1 400 'Acct-Session-Time=500,Acct-Input-Octets=2000'
check "  Interim generated before the close (delayed packet): stays closed" eq "$(stc late-1)" "false/NAS-Reboot/1000/true"
cont Interim-Update e2e-cont reuse-1 60 'Acct-Session-Time=100,Acct-Input-Octets=2000'
check "  session ID reused by a new session after a real reboot: stays closed" eq "$(stc reuse-1)" "false/NAS-Reboot/1000/true"
cont Stop e2e-cont stop-1 200 'Acct-Session-Time=700,Acct-Input-Octets=3000,Acct-Terminate-Cause=User-Request'
cont Interim-Update e2e-cont stop-1 60 'Acct-Session-Time=840,Acct-Input-Octets=4000'
check "  explicit Stop after the close wins; a later Interim does not reopen" eq "$(st stop-1)" "false/User-Request/3000/700"
cont Interim-Update e2e-cont shrink-1 60 'Acct-Session-Time=840,Acct-Input-Octets=10'
check "  counters lower than at the close: stays closed" eq "$(stc shrink-1)" "false/NAS-Reboot/1000/true"
cont Start e2e-dup dup-new 100
cont Interim-Update e2e-dup dup-1 60 'Acct-Session-Time=840,Acct-Input-Octets=5000'
check "  a newer session of the user started after the close: no reopen (no duplicate)" eq "$(stc dup-1)" "false/NAS-Reboot/1000/true"
q -c "UPDATE radacct SET acctstoptime = now() - interval '2 days' WHERE tenant_id=$TA AND acctsessionid='old-1'" >/dev/null
cont Interim-Update e2e-cont old-1 60 'Acct-Session-Time=840,Acct-Input-Octets=5000'
check "  closed more than a day ago (usage already settled): stays closed" eq "$(q -c "SELECT (acctstoptime IS NULL)::text FROM radacct WHERE tenant_id=$TA AND acctsessionid='old-1'")" "false"
check "  no duplicate rows for any of these sessions" \
  eq "$(q -c "SELECT count(*) FROM radacct WHERE tenant_id=$TA AND acctsessionid IN ('cont-1','late-1','reuse-1','stop-1','shrink-1','dup-1','old-1')")" "7"

echo "[unusable packets (F-17)]"
EVENTS="${EVENTS:-$(dirname "$MAINT")/log-events.sh}"
sample="$(printf '%s\n' \
  "Thu Nov 19 13:00:01 2026 : Error: Ignoring request to auth address * port $AUTH_PORT bound to server default from unknown client 203.0.113.9 port 40000 proto udp" \
  "Thu Nov 19 13:00:02 2026 : Error: Received packet from 198.51.100.7 with invalid Message-Authenticator!  (Shared secret is incorrect.) Dropping packet without response." \
  "Thu Nov 19 13:00:03 2026 : Error: Received Accounting-Request packet from client e2e-nas-a with invalid Request Authenticator!  (Shared secret is incorrect.)" \
  "Thu Nov  9 13:00:04 2026 : [12.3] [UFW BLOCK] IN=eth0 OUT= SRC=192.0.2.44 DST=10.0.0.1 LEN=60 PROTO=UDP SPT=5000 DPT=$ACCT_PORT LEN=40" \
  "Thu Nov  9 13:00:05 2026 : [12.4] [UFW BLOCK] IN=eth0 OUT= SRC=192.0.2.45 DST=10.0.0.1 LEN=60 PROTO=UDP SPT=5000 DPT=53 LEN=40" \
  | "$EVENTS" "$INSTANCE" parse)"
check "log parser: unknown client with its address and port" has "$sample" "^unknown_client	203.0.113.9	$AUTH_PORT	Thu Nov 19 13:00:01 2026$"
check "  wrong secret (auth, by address)" has "$sample" "^bad_secret	198.51.100.7	$AUTH_PORT	"
check "  wrong secret (accounting, by router name)" has "$sample" "^bad_secret_name	e2e-nas-a	$ACCT_PORT	"
check "  firewall block on this instance's port only" eq "$(grep -c firewall_block <<<"$sample")" "1"
q -c "DELETE FROM radius_events WHERE src_ip = '$NAS_A'" >/dev/null
for i in 1 2; do
  auth "$NAS_A" "wrong-secret-$i-xyz" 'User-Name=e2e-user,User-Password=Pa55-user,Message-Authenticator=0x00' >/dev/null
done
sleep 1
"$EVENTS" "$INSTANCE" || true
check "wrong shared secret from a router is recorded (radius_events)" \
  eq "$(q -c "SELECT (coalesce(sum(packets), 0) >= 1)::text FROM radius_events WHERE kind = 'bad_secret' AND src_ip = '$NAS_A' AND minute > now() - interval '5 minutes'")" "true"
first="$(q -c "SELECT sum(packets) FROM radius_events WHERE kind = 'bad_secret' AND src_ip = '$NAS_A'")"
"$EVENTS" "$INSTANCE" || true
check "  re-running the ingester does not count lines twice" \
  eq "$(q -c "SELECT sum(packets) FROM radius_events WHERE kind = 'bad_secret' AND src_ip = '$NAS_A'")" "$first"

echo "[renaming a router]"
q -c "UPDATE nas SET shortname = 'e2e renamed router' WHERE nasname = '$NAS_A'" >/dev/null
check "a rename does not restart FreeRADIUS" eq "$("$MAINT" "$INSTANCE" nas-watch)" ""
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
check "  customers still log in" has "$r" "Received Access-Accept"
q -c "UPDATE nas SET secret = 'e2e-another-secret-1' WHERE nasname = '192.0.2.250'" >/dev/null
check "a new secret still restarts it" has "$("$MAINT" "$INSTANCE" nas-watch)" "restarted"

echo "[password learning] (docs/design/password-learning.md)"
# Generated config: FreeRADIUS never logs passwords, and the site hands PAP passwords to SQL only as hex.
check "radiusd.conf: auth_badpass = no" grep -Eq '^[[:space:]]*auth_badpass[[:space:]]*=[[:space:]]*no' "$RADDB/radiusd.conf"
check "radiusd.conf: auth_goodpass = no" grep -Eq '^[[:space:]]*auth_goodpass[[:space:]]*=[[:space:]]*no' "$RADDB/radiusd.conf"
check "site passes the PAP password as hex only" grep -q '%{hex:User-Password}' "$RADDB/sites-available/isp"
check "site never expands the clear PAP password" bash -c "! grep -q '%{User-Password}' '$RADDB/sites-available/isp'"
check "sql module writes no query log file" bash -c "! grep -Eq '^[[:space:]]*logfile[[:space:]]*=' '$RADDB/mods-available/sql'"
R1=aaaaaaaaaaaaaaaaaaaaaaa1
R2=aaaaaaaaaaaaaaaaaaaaaaa2
q -v ta="$TA" -v r1="$R1" -v r2="$R2" <<'SQL' >/dev/null
UPDATE nas SET reseller_ext = :'r1' WHERE tenant_id = :ta;
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, status, expires_at, pw_state, reseller_ext)
SELECT :ta, u, NULL, (SELECT id FROM plans WHERE tenant_id = :ta AND name = 'p50'), 'active', now() + interval '30 days',
       'pending', r
  FROM (VALUES ('e2e-learn-c', :'r1'), ('e2e-learn-chap', :'r1'), ('e2e-learn-t', :'r1'), ('e2e-learn-ms', :'r1'),
               ('e2e-learn-sql', :'r1'),
               ('e2e-learn-other', :'r2'), ('e2e-learn-late', :'r1'), ('e2e-learn-lim', :'r1')) v(u, r);
INSERT INTO learn_windows (reseller_ext, tenant_id, mode, until) VALUES (:'r1', :ta, 'confirm', now() + interval '14 days');
SQL
LOGFILE=/var/log/freeradius/radius.log
[[ "$INSTANCE" == staging ]] && LOGFILE=/var/log/freeradius-staging/radius.log
nlearn() { q -c "SELECT count(*) FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = '$1' AND pl.state = '$2'"; }
# The function on its own (as FreeRADIUS calls it; the key is the FreeRADIUS role's session setting).
check "radius_learn stores a candidate when called directly" eq "$(q -v key="$RADIUS_PW_KEY" -v ip="$NAS_A" <<<"SELECT set_config('app.pw_key', :'key', false) IS NOT NULL; SELECT radius_learn(:'ip', 'e2e-learn-sql', encode(convert_to('Direct-Pass-1', 'UTF8'), 'hex'), 'AA-BB-CC-00-00-09')" | tail -1)" "stored"
q -v ta="$TA" -v r1="$R1" <<'SQL' >/dev/null
INSERT INTO subscribers (tenant_id, username, password_enc, status, pw_state, reseller_ext)
VALUES (:ta, 'e2e-learn-new', NULL, 'new', 'pending', :'r1');
SQL
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-new,User-Password=New-Me-1' >/dev/null
check "new and pending: Account not activated wins over learning" eq "$(reason "$TA" e2e-learn-new)" "Account not activated - left to the old RADIUS"
check "  nothing stored for it" eq "$(nlearn e2e-learn-new candidate)" "0"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-c,User-Password=Learn-Me-1,Calling-Station-Id=AA-BB-CC-00-00-01')"
check "confirm: PAP from the reseller's router gets no reply (old RADIUS answers)" lacks "$r" "Received Access"
check "  an encrypted candidate with a digest is stored" eq "$(q -c "SELECT count(*) FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = 'e2e-learn-c' AND pl.state = 'candidate' AND pl.pw_enc IS NOT NULL AND pl.pw_digest IS NOT NULL AND pl.calling = 'AA-BB-CC-00-00-01'")" "1"
# psql substitutes :'key' only in input it reads (not in -c), so the query goes through stdin.
check "  it decrypts to the PAP password" eq "$(q -v key="$RADIUS_PW_KEY" <<<"SELECT pgp_sym_decrypt(pl.pw_enc, :'key') FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = 'e2e-learn-c'")" "Learn-Me-1"
check "  the subscriber still has no password" eq "$(q -c "SELECT pw_state || coalesce(password_enc::text, '-') FROM subscribers WHERE username = 'e2e-learn-c'")" "pending-"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-chap,CHAP-Password=Learn-Me-2')"
check "confirm: CHAP gets no reply" lacks "$r" "Received Access"
check "  and is never learned" eq "$(nlearn e2e-learn-chap candidate)" "0"
python3 "$DIR/mschapv2.py" "$NAS_A" "$AUTH_PORT" "$SECRET_A" e2e-learn-ms Learn-Me-3 >/dev/null 2>&1 || true
check "confirm: MS-CHAPv2 is never learned" eq "$(nlearn e2e-learn-ms candidate)" "0"
for i in 1 2 3 4; do auth "$NAS_A" "$SECRET_A" "User-Name=e2e-learn-lim,User-Password=Limit-Me-$i" >/dev/null; done
check "rate limit: at most 3 candidates a minute per subscriber, then refused" eq "$(nlearn e2e-learn-lim candidate)/$(nlearn e2e-learn-lim limited)" "3/1"
# While the confirm window is open, this reseller's own routers leave these logins to the old RADIUS (no reply).
q -v key="$RADIUS_PW_KEY" -v ta="$TA" -v r1="$R1" <<'SQL' >/dev/null
UPDATE tenants SET expired_mode = 'reject' WHERE id = :ta;
INSERT INTO subscribers (tenant_id, username, password_enc, plan_id, status, expires_at, mac_lock, reseller_ext)
SELECT :ta, u, radius_encrypt_password('Left-Pass-1', :'key'),
       CASE WHEN u NOT IN ('e2e-left-noplan', 'e2e-left-new') THEN (SELECT id FROM plans WHERE tenant_id = :ta AND name = 'p50') END, st,
       now() + e::interval, m, :'r1'
  FROM (VALUES ('e2e-left-ok', 'active', '30 days', NULL), ('e2e-left-exp', 'active', '-1 day', NULL),
               ('e2e-left-noplan', 'active', '30 days', NULL), ('e2e-left-mac', 'active', '30 days', 'AA:BB:CC:00:00:77'),
               ('e2e-left-new', 'new', '30 days', NULL), ('e2e-left-newplan', 'new', '30 days', NULL),
               ('e2e-left-suspended', 'suspended', '-1 day', NULL), ('e2e-left-disabled', 'disabled', '30 days', NULL),
               ('e2e-left-terminated', 'terminated', '30 days', NULL)) v(u, st, e, m);
SQL
LEFT=' - left to the old RADIUS'
left() { # name, username, password, reason: no reply, and the log says why
  r="$(auth "$NAS_A" "$SECRET_A" "User-Name=$2,User-Password=$3")"
  check "confirm window: $1 gets no reply" lacks "$r" "Received Access"
  check "  logged with the reason" eq "$(reason "$TA" "$2")" "$4$LEFT"
}
left "unknown username" e2e-left-nobody Left-Pass-1 "User not found"
left "wrong password (PAP)" e2e-left-ok Left-Wrong-1 "Wrong password"
left "expired" e2e-left-exp Left-Pass-1 "Subscriber account expired"
left "no plan" e2e-left-noplan Left-Pass-1 "Subscriber account expired"
left "no plan, never activated (imported as No Package)" e2e-left-new Left-Pass-1 "Account not activated"
left "MAC not allowed" e2e-left-mac Left-Pass-1 "MAC address not allowed"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-left-ok,CHAP-Password=Left-Wrong-1')"
check "confirm window: wrong password (CHAP) gets no reply" lacks "$r" "Received Access"
r="$(timeout 20 python3 "$DIR/mschapv2.py" "$NAS_A" "$AUTH_PORT" "$SECRET_A" e2e-left-ok Left-Wrong-1 2>&1)"
check "confirm window: wrong password (MS-CHAPv2) gets no reply" has "$r" "timed out"
check "  none of them counts as a refusal" eq "$(q -c "SELECT count(*) FROM radpostauth WHERE tenant_id = $TA AND username LIKE 'e2e-left-%' AND reply LIKE 'Access-%'")" "0"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-left-ok,User-Password=Left-Pass-1')"
check "confirm window: the right password is accepted by us" has "$r" "Received Access-Accept"
for st in suspended disabled terminated; do
  r="$(auth "$NAS_A" "$SECRET_A" "User-Name=e2e-left-$st,User-Password=Left-Pass-1")"
  check "confirm window: $st is still refused" has "$r" "Received Access-Reject"
  check "  with its own reason" eq "$(reason "$TA" "e2e-left-$st")" "Account $st"
done
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-left-newplan,User-Password=Left-Pass-1')"
check "confirm window: activation pending with a plan is still refused" has "$r" "Received Access-Reject"
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Start,Acct-Session-Id=e2eleft1,User-Name=e2e-left-ok,Calling-Station-Id=AA-BB-CC-00-00-88' >/dev/null
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-left-ok,User-Password=Left-Pass-1,Calling-Station-Id=AA-BB-CC-00-00-89')"
check "confirm window: already logged in is still refused" has "$r" "Received Access-Reject"
acct "$NAS_A" "$SECRET_A" 'Acct-Status-Type=Stop,Acct-Session-Id=e2eleft1,User-Name=e2e-left-ok,Acct-Session-Time=1' >/dev/null
r="$(auth "$NAS_B" "$SECRET_B" 'User-Name=e2e-left-nobody,User-Password=Left-Pass-1')"
check "a router without an open window still refuses an unknown username" has "$r" "Received Access-Reject"
refused() { # when: everything is refused as before
  for u in e2e-left-nobody e2e-left-exp e2e-left-noplan e2e-left-new e2e-left-mac; do
    r="$(auth "$NAS_A" "$SECRET_A" "User-Name=$u,User-Password=Left-Pass-1")"
    check "$1: $u is refused" has "$r" "Received Access-Reject"
  done
  r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-left-ok,User-Password=Left-Wrong-1')"
  check "$1: a wrong password is refused" has "$r" "Received Access-Reject"
}
q -c "UPDATE learn_windows SET mode = 'trust_first' WHERE reseller_ext = '$R1'" >/dev/null
refused "trust_first"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-t,User-Password=Trust-Me-1,Calling-Station-Id=AA-BB-CC-00-00-02')"
check "trust_first: first PAP login accepted with plan speed" has "$(tr '\n' ' ' <<<"$r")" 'Access-Accept.*Mikrotik-Rate-Limit = "50M/50M"'
has "$r" "Received Access-Accept" || echo "    (logged reason: $(reason "$TA" e2e-learn-t))"
check "  password learned with MAC and time" eq "$(q -c "SELECT s.pw_state || '/' || pl.state || '/' || pl.calling || '/' || (pl.created_at IS NOT NULL) FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = 'e2e-learn-t'")" "learned/learned/AA-BB-CC-00-00-02/true"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-t,User-Password=Other-Pass-9' >/dev/null
check "  one learn per subscriber: another password is now a wrong password" eq "$(reason "$TA" e2e-learn-t)" "Wrong password"
r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-t,User-Password=Trust-Me-1')"
check "  the learned password logs in normally" has "$r" "Received Access-Accept"
r="$(python3 "$DIR/mschapv2.py" "$NAS_A" "$AUTH_PORT" "$SECRET_A" e2e-learn-ms Learn-Me-3 2>&1)"
check "trust_first: MS-CHAPv2 rejected" has "$r" "REJECT"
check "  and never learned" eq "$(nlearn e2e-learn-ms learned)" "0"
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-other,User-Password=Other-Me-1' >/dev/null
check "another reseller's pending subscriber on this router: Password not set" eq "$(reason "$TA" e2e-learn-other)" "Password not set"
q -c "DELETE FROM learn_windows WHERE reseller_ext = '$R1'" >/dev/null
refused "window ended"
q -c "UPDATE tenants SET expired_mode = 'walled' WHERE id = $TA" >/dev/null
auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-learn-late,User-Password=Late-Me-1' >/dev/null
check "after the window: pending subscriber rejected with Password not set" eq "$(reason "$TA" e2e-learn-late)" "Password not set"
check "no test password in the FreeRADIUS log" bash -c "! grep -qE 'Learn-Me|Trust-Me|Other-Pass|Limit-Me|Late-Me|New-Me|Left-(Pass|Wrong)' '$LOGFILE' 2>/dev/null"
check "no test password in the auth log table" eq "$(q -c "SELECT count(*) FROM radpostauth WHERE reason ~ 'Learn-Me|Trust-Me|Other-Pass|Limit-Me|Late-Me|Left-(Pass|Wrong)'")" "0"
q -c "UPDATE nas SET reseller_ext = NULL WHERE tenant_id = $TA" >/dev/null

if [[ "${DB_OUTAGE_TEST:-0}" == 1 ]]; then
  echo "[database outage] (stops PostgreSQL briefly; CI/lab only)"
  PGV="$(sed -n 's/^PG_VER=//p' /etc/isp-radius/install.env)"; PGV="${PGV:-16}"
  if [[ -d /run/systemd/system ]]; then pgstop() { systemctl stop "postgresql@$PGV-main"; }; pgstart() { systemctl start "postgresql@$PGV-main"; }
  else pgstop() { pg_ctlcluster "$PGV" main stop; }; pgstart() { pg_ctlcluster "$PGV" main start; }; fi
  pgstop
  r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
  pgstart; sleep 3
  check "DB down: no reply (router fails over to fallback RADIUS), never a false reject" lacks "$r" "Received Access"
  r="$(auth "$NAS_A" "$SECRET_A" 'User-Name=e2e-user,User-Password=Pa55-user')"
  check "DB back: logins recover without restarting FreeRADIUS" has "$r" "Received Access-Accept"
fi

echo
echo "RESULT: $PASS passed, $FAIL failed"
((FAIL == 0)) || { printf '  failed: %s\n' "${FAILED[@]}"; exit 1; }
