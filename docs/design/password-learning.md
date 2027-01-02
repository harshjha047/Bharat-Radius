# Password learning at login (design note)

Status: **built, and run in the lab** on RouterOS 6.49.20, 7.20.6 and 7.25.3 (results below). Bulk moves (import option, learn
again, ready to move, check list) are built on top of it.

## Problem

A reseller moving to us from another billing system often cannot export PPPoE passwords; only usernames.
Today the import has to invent passwords, so every customer router must be reconfigured on cut-over day.
Learning lets a customer keep the password already typed in the customer router: we capture it the
first time that router dials one of the reseller's own routers, under strict limits, then it is an ordinary password.

## Scope and switches

- **Per-reseller learning window**, default off. Opened, extended or ended only by ISP staff with a new permission
  `password_learning.manage` (ISP Admin role only; never in reseller roles or the reseller app API).
  Fields: `mode` (`confirm` | `trust_first`, per reseller), `until` (**default 14 days, at most 30 days** from when it
  is opened or extended), `openedBy/At`, `endedAt`.
- **Import** may create subscribers with password state `pending` (no password) only for an owner reseller with
  an open window (`pendingPasswords=true`, on by default on the import page). The sheet's passwords are then **ignored**;
  static IP rows log in by MAC and never need it.
- **Learn again**: ISP Admins can put customers that were imported with a password back to `pending`, all at once per
  reseller. Only customers we never sent an Access-Accept for; nobody is disconnected. Routers also send us the accounting
  of sessions the old RADIUS let in, so a session is no proof of a login here.
- Password state on the subscriber: `set` (default, absent = set) | `pending` | `learned` (`learned` behaves exactly
  like `set`; it only records where the password came from).

## Modes

### confirm (the reseller router still lists the old RADIUS after ours)

1. A PAP request arrives for a `pending` subscriber from one of **that subscriber's reseller's own routers**.
2. FreeRADIUS stores the PAP password as a **short-lived encrypted candidate** (PostgreSQL, 60 s TTL) and returns
   `do_not_respond`. The router times out on us and asks the old RADIUS, which accepts or rejects as it does today.
3. The API's learn sweep (every 5 s) asks that router over the existing RouterOS API client:
   `/ppp/active/print ?name=<username>` (and `.proplist=name,caller-id,uptime`).
4. A session with that name **and the candidate's Calling-Station-Id MAC** within 30 s of the candidate means the old
   RADIUS accepted that password: **confirmed**, it becomes the password (state `learned`, mode `confirm`).
5. No such session by 30 s, a different MAC, or more than one distinct candidate password (ambiguous): **discard**.
   The customer stays online through the old RADIUS meanwhile; the next dial produces a new candidate.

#### What else is left to the old RADIUS in confirm mode

On the reseller's **own** routers, while its confirm-mode window is open, we also give **no answer** instead of a refusal for:
unknown username, wrong password (PAP, CHAP, MS-CHAP), expired, no plan, and MAC not allowed. The old RADIUS then decides, so a
mistake in the import takes nobody offline. The expiry sweep skips those routers for the same reason.

- Still refused: suspended, disabled and terminated customers, "already logged in", and every other reason.
- The login log shows the reason followed by "left to the old RADIUS". These logins do not count as refusals in alerts.
- "Ready to move" on the reseller page lists each of them with the reason. They do not count as ready.
- When the window ends, or in `trust_first` mode, they are refused as before, and the expiry sweep disconnects expired customers
  that are online. **Empty the waiting list before the window ends.**
- The old RADIUS must be **second** on the router. Without it these customers can't log in; the panel warns about it
  before a confirm-mode window is opened.

### trust_first (no other RADIUS on the router)

1. Same eligibility checks as above.
2. The first eligible PAP login is **accepted**; the password is stored encrypted, with the Calling-Station-Id MAC
   and the time. **One learn per subscriber** (until staff reset it to pending).
3. Decided: **no extra check**. Whoever dials first with that username on the reseller's own routers sets the
   password; the MAC (Calling-Station-Id) and time are recorded and shown in the panel, with reset-to-pending,
   rate limits and the window's end date as the controls.

## Eligibility (all must hold, else no learning)

- Subscriber `pending`, window open (`now < until`, not ended) for the subscriber's **owning reseller**
  (`resellerId`, not an ancestor) and the subscriber's learn epoch matches (see Races).
- The request's router is one of that reseller's own routers, matched by the **RADIUS packet's real source
  address** (`Packet-Src-IP-Address`, which the shared secret protects; it is what `radius_check` already uses).
  The `NAS-IP-Address` attribute is not used: the router can set it to anything.
- **PAP only**: `User-Password` present and no `CHAP-Password` / `MS-CHAP-Challenge`. **CHAP and MS-CHAP never
  learn**: we never see the password. In `confirm` mode they get `do_not_respond` (the old RADIUS keeps serving
  them, as today); in `trust_first` mode they get Reject "Password not set yet (PAP only)".
- Password passes the existing rule (`^[\x21-\x7e]{4,64}$`); otherwise nothing is learned.
- Not rate-limited (below).

## How pending subscribers are kept out of normal auth

- `radius_check` **never returns `Cleartext-Password` for `pending`** (PostgreSQL `password_enc` is NULL for them, by a
  CHECK constraint). It returns either a learn marker (eligible: window open, request from one of the owning
  reseller's routers) or Reject **"Password not set"** (any other router, or no open window: in particular
  **after the window ends**). Pending subscribers stay listed in the panel until staff set a password or reopen.
- With a learn marker, a CHAP / MS-CHAP request is never learned: `confirm` → `do_not_respond` (the old RADIUS
  keeps serving it); `trust_first` → Reject "Password not set yet (PAP only)".
- `radius_static_user` (static IP by MAC) ignores password state; static subscribers are never imported as pending.
- The panel refuses "Show PPPoE password" for `pending` (409 "No password yet").

## Races

- **Two attempts at once (trust_first)**: `radius_learn` does
  `UPDATE subscribers SET pw_state='learned', password_enc=… WHERE id=$1 AND pw_state='pending' AND learn_epoch=$2`.
  Exactly one wins; the loser gets `taken` → Reject; the router redials and passes normal auth if its password
  matches the learned one.
- **Two attempts (confirm)**: both become candidates. The sweep confirms only if every candidate in the 30 s window
  for that subscriber has the **same password digest** (`hmac(password, key)`, computed in PostgreSQL, so the API
  never decrypts); otherwise all are discarded (`ambiguous`).
- **Mongo ↔ PostgreSQL**: Mongo stays the source of truth, but trust_first learns inside PostgreSQL first.
  Every subscriber carries `learnEpoch` (Mongo, synced to `learn_epoch`). Reset-to-pending increments it.
  The RADIUS sync never overwrites a PostgreSQL `learned` password with Mongo's `pending` **for the same epoch**
  (CASE in the UPDATE); a newer epoch (a reset) always wins. The copy-back writes Mongo only when Mongo is still
  `pending` at that epoch.
- **Window ended or reset while a candidate is in flight**: the sweep re-checks the window and epoch before
  confirming; otherwise discard (`window_closed` / `reset`).
- **Two API instances**: the sweep claims a candidate with a conditional update (`state='candidate' → 'checking'`
  with a lease), like the MAC bind sweep; a crashed claim expires after 20 s.

## Router API down (confirm mode)

The sweep retries `/ppp/active` until the candidate is 30 s old, then discards it (`router_api`). Customers aren't
affected (the old RADIUS serves them); learning just doesn't progress. Alert after 10 minutes of `router_api` discards
for one router. The panel shows the router's API health next to the window.

## Rate limiting (in `radius_learn`, from `password_learn` with index `(subscriber_id, created_at)`)

- Per subscriber: at most 3 candidates per 60 s and 20 per day.
- Per router: at most 200 candidates per minute.
- Over a limit: `limited` → no candidate stored; confirm → `do_not_respond`; trust_first → Reject.
- Counted in metrics; a router over its limit for 5 minutes raises an alert (possible scan).

## Never log passwords

- `radiusd.conf` `log { auth = yes; auth_badpass = no; auth_goodpass = no }`, enforced by `install.sh` `set_conf`
  (today these are the package defaults, not enforced).
- The candidate is passed to PostgreSQL as **`%{hex:User-Password}`**: no SQL-escaping (the sql module would mangle
  unsafe characters as `=XX`) and no quoting issues; decoded in the function.
- PostgreSQL would log the statement text on an error or slow query. For the FreeRADIUS role:
  `ALTER ROLE <fr> SET log_min_error_statement = panic; SET log_min_duration_statement = -1; SET log_statement = 'none'`.
  `radius_learn` catches its own errors and returns `error` instead of raising.
- The sql module has no `logfile` (checked: none in `radius/freeradius/mods/sql`); keep it that way (a CI grep).
- Never run `freeradius -X` on production (debug output prints expansions). This is a runbook rule; `frctl.sh` is not
  changed by this work.
- Candidates are never in `radpostauth`, the panel, the API, metrics or the audit log; audit says
  "password learned at login (mode, router, MAC)" without the value. Candidate ciphertext is wiped when decided
  and a maintenance job wipes any older than 60 s.

## Exact changes

### FreeRADIUS (`radius/freeradius/sites/isp`, authorize, after `sql` and before `pap`)

```
# Password learning (pending subscribers): see docs/design/password-learning.md.
if (&control:Tmp-String-1 == "learn-confirm" || &control:Tmp-String-1 == "learn-trust") {
	if (!&User-Password || &CHAP-Password || &MS-CHAP-Challenge) {
		if (&control:Tmp-String-1 == "learn-confirm") {
			do_not_respond
		}
		update control {
			&Tmp-String-0 := "Password not set yet (PAP only)"
		}
		reject
	}
	update control {
		&Tmp-String-2 := "%{sql:SELECT radius_learn('%{Packet-Src-IP-Address}', '%{SQL-User-Name}', '%{hex:User-Password}', '%{Calling-Station-Id}')}"
	}
	if (&control:Tmp-String-1 == "learn-confirm") {
		do_not_respond
	}
	if (&control:Tmp-String-2 == "learned") {
		update control {
			&Auth-Type := Accept
		}
	}
	else {
		update control {
			&Tmp-String-0 := "Password not learned (%{control:Tmp-String-2})"
		}
		reject
	}
}
```

`radius_check` returns `Tmp-String-1 := learn-confirm | learn-trust` (op `:=`) instead of `Cleartext-Password` for
an eligible pending subscriber; the reply query (`radius_reply`) is unchanged, so an accepted trust_first login
gets the plan's rate limit as usual. `radiusd.conf`: the three `log` settings above, via `install.sh`.

### PostgreSQL (`radius/sql/012_password_learning.sql`, `100_functions.sql`, `200_grants.sql`)

- `subscribers`: `pw_state text NOT NULL DEFAULT 'set' CHECK (pw_state IN ('set','pending','learned'))`,
  `learn_epoch integer NOT NULL DEFAULT 0`, `reseller_ext char(24)`, `password_enc` nullable with
  `CHECK (pw_state = 'pending' OR password_enc IS NOT NULL)`.
- `nas`: `reseller_ext char(24)` (owning reseller of the router; NULL = ISP).
- `learn_windows (reseller_ext char(24) PRIMARY KEY, tenant_id integer, mode text, until timestamptz)`.
- `password_learn (id bigserial, tenant_id, subscriber_id bigint, username, nas inet, mode, epoch integer,
  pw_enc bytea NULL, calling text, nas_ip_attr inet NULL, state text CHECK (state IN
  ('candidate','checking','confirmed','learned','discarded')), reason text, lease_until timestamptz,
  created_at, decided_at, copied_at)` with indexes `(subscriber_id, created_at)`, `(state, created_at)`,
  `(nas, created_at)`.
- `radius_learn(inet, text, text, text) RETURNS text` (router source, username, hex password, Calling-Station-Id): **SECURITY DEFINER**, `SET search_path = public`,
  owned by the admin role. It checks eligibility and limits, then inserts the candidate
  (`pgp_sym_encrypt(convert_from(decode($3,'hex'),'UTF8'), radius_pw_key())`) or, for trust_first, runs the guarded
  `UPDATE subscribers` and adds a `learned` row. Returns `stored | learned | taken | limited | ineligible | error`.
- `radius_check`: the pending branch above.
- Grants: `EXECUTE` on `radius_learn` to the FreeRADIUS role (it still has no direct write on `subscribers`);
  `SELECT, UPDATE` on `password_learn` and `SELECT, INSERT, UPDATE, DELETE` on `learn_windows` to the app role.

### MongoDB (new migration `password_learning`)

- `resellers.passwordLearning?: { mode, until, enabledBy, enabledAt, endedAt? }`.
- `subscribers.passwordState?: 'pending' | 'learned'`, `learnEpoch?: number`,
  `learned?: { at, mac, mode, nasId }`; validator: `pppoePassword` required unless `passwordState = 'pending'`.
- New outbox entity `learn_window` (reseller → `learn_windows`); the subscriber and NAS syncs carry the new columns.

### API (NestJS)

- `PUT /resellers/:id/password-learning` `{ mode, until }` and `DELETE /resellers/:id/password-learning` (end the
  window): permission `password_learning.manage`, tenant scope only, audited; not mirrored to the reseller app API.
- `GET /resellers/:id/password-learning?state=pending|learned` (paged): username, learned at, MAC, mode, router;
  readable by the reseller itself (`subscribers.read`) for its own branch.
- `POST /subscribers/:id/password/reset-pending` (`subscribers.write`; only while the owner's window is open):
  increments `learnEpoch`, clears the password, syncs, Disconnect CoA.
- `GET /subscribers/:id/password` → 409 for pending; `PATCH` with a password (or the bulk password import) moves
  pending → set.
- Excel import: `pendingPasswords=true` (rows with an empty password become pending; only for owners with an open window).
- Summary: `pendingPasswords`, `learnedPasswords` counts (dashboard).
- Split so that the API never holds the RADIUS password key:
  - **API `PasswordLearnService`** (like `MacBindService`: every 5 s on each instance, leased claims with
    `FOR UPDATE SKIP LOCKED`): confirm sweep via
    `RouterLiveService.command(nas, ['/ppp/active/print', '?name=<u>', '=.proplist=name,caller-id,uptime'], 5_000)`,
    digest comparison, window and epoch re-check against Mongo, then marks rows `confirmed` / `discarded`;
    also the metrics gauges.
  - **Worker `PasswordLearnCopy`** (already holds the key and `FieldCrypto`): copies `confirmed` and trust-`learned`
    rows into Mongo (guarded by `passwordState: 'pending'` and the epoch), with the outbox row and the audit entry in
    one transaction, marks them copied, and wipes candidate ciphertext.

### Panel (web)

- Reseller page → **Moving in**:
  - "Password learning" card: mode, days (default 14, at most 30), **Open / Extend**, **End the window now** and **Learn passwords
    again (N)** (ISP Admins only); counts; pending / learned lists (username, learned at, MAC, mode) with **Reset to pending**
    (readable by the reseller for its own branch).
  - "Ready to move" card: ready, still waiting (with the reason), and usernames the reseller's routers asked for in the last
    30 days that don't exist here. Each list downloads as Excel.
  - "Check list" card: phone numbers used by more than 5 customers, and addresses that are empty or only the town. The
    reseller corrects its own list. It never affects a login.
- Import page: "Learn passwords from the customer's router" (on by default); open the window from there; with the option off, a
  warning and a tick when more than 5% of the rows share one password or use the username as password.
- Dashboard tile "Passwords pending" while any customer waits for a password.
- Not built yet (follow-ups): a banner days before a window ends, and a subscriber badge (the subscriber view
  already carries `passwordState`).

## Metrics and alerts

Built (API `/metrics`, refreshed every minute from PostgreSQL, so every instance reports the same):

- `isp_pw_learn_events_1h{state,reason}`: rows of the last hour by state (`candidate`, `checking`, `confirmed`,
  `learned`, `discarded`, `limited`) and reason (`expired`, `ambiguous`, `router_api`, `mac_mismatch`, `reset`,
  `window_closed`, `superseded`, `limited`).
- `isp_pw_learn_pending`: subscribers whose password is still pending.

Alerts (Prometheus rules, for the monitoring runbook):

- `sum(isp_pw_learn_events_1h{state="discarded"}) > 0.5 * sum(isp_pw_learn_events_1h) and sum(isp_pw_learn_events_1h) >= 20`
  (most candidates fail);
- `isp_pw_learn_events_1h{reason="router_api"} > 0` for 10 min (a reseller router's API is down during learning);
- `isp_pw_learn_events_1h{state="limited"} > 50` (rate limit hit hard: possible guessing);
- the panel shows pending counts and each window's end date; a window ending with pending customers left needs staff.

## Lab results (RouterOS 6.49.20, 7.20.6 and 7.25.3)

Setup: a CHR as the reseller's PPPoE server with our RADIUS first and a second FreeRADIUS as the old system; Linux PPPoE clients
and a RouterOS client; synthetic customers only. The three versions behave the same.

### How long the router waits before it asks the old RADIUS

The router sends each request 3 times to a silent server, one `/radius` timeout apart, then asks the next server.

| `/radius` timeout | Login through the old RADIUS | Login answered by us |
| ----------------- | ---------------------------- | -------------------- |
| 300 ms            | 1.0 s                        | 0.1 s                |
| 1 s               | 3.1 s                        | 0.1 s                |
| 3 s               | 9.1 s                        | 0.1 s                |

The wait is the same for every reason (learning, unknown, wrong password, expired, no plan, MAC). The router never marked us
as down: after 40 unanswered logins at once and 60 more in 30 s, the next login asked us first and we answered in 0.1 s.

### Many customers dialling at once (a router restart during the window)

An unanswered login holds a place on the PPPoE server, and only about 12 got through per wait. Everyone came online, but
later, and a customer who already moved waits in the same queue. 150 customers at once, none of them known here:

| On the router                | Half online after | All online after |
| ---------------------------- | ----------------- | ---------------- |
| only the old RADIUS          | 2 s               | 3–7 s            |
| ours first, timeout 300 ms   | 16–17 s           | 54–76 s          |
| ours first, timeout 1 s      | 78 s              | 153–161 s        |

So use **300 ms** during the window when the router reaches us in well under that time, and don't restart a big router in it.

### The plan

| Step | Result |
| ---- | ------ |
| Right password (PAP) | Online through the old RADIUS, learned about 9 s later; then works with the old RADIUS off, also with CHAP and MS-CHAPv2 |
| Wrong password | Refused by the old RADIUS, never learned |
| CHAP, MS-CHAP, MS-CHAPv2 | Online through the old RADIUS, nothing learned |
| Router API off | Online, attempt dropped after 30 s; learned at the first dial after the API is back |
| Same username, two passwords | Nothing learned (`ambiguous`) |
| Unknown, wrong password here, expired, no plan, MAC not allowed | Online through the old RADIUS, and still online after the expiry sweep |
| Suspended, disabled, terminated, already logged in | Refused by us; the old RADIUS is not asked |
| Our RADIUS off | The old one answers |
| Router of another reseller; window ended; `trust_first` | Refused as before; `trust_first` learns the first PAP login |
| Reset to pending | Disconnected, back in about 3 s, learned again |
| A customer online from before the move | Never dropped |
| FreeRADIUS, PostgreSQL, API, worker and audit logs | No test password |

### Before a move

- **Ours first, the old RADIUS second.** With the old one first we are never asked and nothing is learned.
- **PAP.** Customer routers that allow every method pick CHAP or MS-CHAP when the PPPoE server offers them: they stay online, but
  nothing is learned. With the PPPoE server set to PAP only they are learned; who is online stays online, but a customer
  router fixed to CHAP then cannot connect.

Not run: a hardware router (all three are CHR), and the alert after 10 minutes of `router_api`.


## Tests to write with the build

- SQL (CI Postgres): `radius_learn` eligibility, limits, hex decoding of every printable ASCII character, trust race
  (two concurrent calls, one `learned`), epoch guard; `radius_check` pending branches.
- FreeRADIUS (`radius/tests/e2e.sh`): PAP learn-confirm → no response; PAP learn-trust → Accept with rate limit;
  CHAP and MS-CHAP (`mschapv2.py`) → never learn; non-own router → no learn; `auth_badpass/goodpass` off.
- API integration (Mongo + fake RouterOS answering `/ppp/active ?name=`): window endpoints and permissions, import
  pending, confirm/discard/ambiguous/router-down, copy-back and sync epoch guard, reset, audit without values, metrics.
- Web: card, list, reset, end window, dashboard tile.

## Decisions (review of the first draft)

1. Mode is **per reseller**.
2. Eligibility is the RADIUS packet's **real source address** being one of that reseller's routers.
3. trust_first has **no extra check**; the MAC and time are recorded and shown.
4. After the window, pending subscribers are **rejected with "Password not set"** and listed in the panel.
5. Window **default 14 days, maximum 30**; only ISP admins open or extend it.
