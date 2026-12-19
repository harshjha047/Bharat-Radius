# Password learning at login (design note)

Status: **proposal, for review. Nothing here is built.** Every lab or timing claim is marked NOT RUN.

## Problem

A reseller moving to us from another billing system often cannot export PPPoE passwords; only usernames.
Today the import has to invent passwords, so every customer router must be reconfigured on cut-over day.
Learning lets a customer keep the password already typed in the customer router: we capture it the
first time that router dials one of the reseller's own routers, under strict limits, then it is an ordinary password.

## Scope and switches

- **Per-reseller learning window**, default off. Set only by ISP staff with a new permission
  `password_learning.manage` (ISP Admin role only; never in reseller roles or the reseller app API).
  Fields: `mode` (`confirm` | `trust_first`), `until` (end date, at most 60 days ahead), `enabledBy/At`, `endedAt`.
- **Import** may create subscribers with password state `pending` (no password) only for an owner reseller with
  an open window, and only for PPPoE / Hotspot rows with an empty `pppoe_password` cell (a new import option
  `pendingPasswords=true`; static IP rows log in by MAC and never need it).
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

### trust_first (no other RADIUS on the router)

1. Same eligibility checks as above.
2. The first eligible PAP login is **accepted**; the password is stored encrypted, with the Calling-Station-Id MAC
   and the time. **One learn per subscriber** (until staff reset it to pending).
3. Risk accepted by the ISP admin when choosing this mode: whoever dials first with that username on the reseller's
   network sets the password. Mitigation: only the reseller's own routers, MAC recorded and shown, rate limits,
   reset-to-pending in the panel, and the window has an end date.

## Eligibility (all must hold, else no learning)

- Subscriber `pending`, window open (`now < until`, not ended) for the subscriber's **owning reseller**
  (`resellerId`, not an ancestor) and the subscriber's learn epoch matches (see Races).
- The request's router is one of that reseller's own routers. We match the **authenticated packet source**
  (`Packet-Src-IP-Address`, which the shared secret protects; it is what `radius_check` already uses), not the
  `NAS-IP-Address` attribute, which the router can set to anything. Proposal: also require `NAS-IP-Address`,
  when present, to equal the source, and count a mismatch as `nas_mismatch`.
- **PAP only**: `User-Password` present and no `CHAP-Password` / `MS-CHAP-Challenge`. **CHAP and MS-CHAP never
  learn**: we never see the password. In `confirm` mode they get `do_not_respond` (the old RADIUS keeps serving
  them, as today); in `trust_first` mode they get Reject "Password not set yet (PAP only)".
- Password passes the existing rule (`^[\x21-\x7e]{4,64}$`); otherwise nothing is learned.
- Not rate-limited (below).

## How pending subscribers are kept out of normal auth

- `radius_check` **never returns `Cleartext-Password` for `pending`** (PostgreSQL `password_enc` is NULL for them, by a
  CHECK constraint). It returns either a learn marker (eligible) or the decision for the ineligible case:
  - `confirm` window open → `do_not_respond` (old RADIUS serves them);
  - `trust_first` window open → Reject "Password not set yet (PAP only)" for CHAP/MS-CHAP or a non-own router;
  - window closed or ended → Reject "Password not set (learning window closed)".
- `radius_static_user` (static IP by MAC) ignores password state; static subscribers are never imported as pending.
- The panel refuses "Show PPPoE password" for `pending` (409 "No password yet").

## Races

- **Two attempts at once (trust_first)**: `radius_learn` does
  `UPDATE subscribers SET pw_state='learned', password_enc=… WHERE id=$1 AND pw_state='pending' AND learn_epoch=$2`.
  Exactly one wins; the loser gets `taken` → Reject; the router redials and passes normal auth if its password
  matches the learned one.
- **Two attempts (confirm)**: both become candidates. The sweep confirms only if every candidate in the 30 s window
  for that subscriber decrypts to the **same** password; otherwise all are discarded (`ambiguous`).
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
- Never run `freeradius -X` on production (it prints expansions); the runbook says so and `frctl.sh` refuses `-X`
  unless `--lab`.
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
		&Tmp-String-2 := "%{sql:SELECT radius_learn('%{Packet-Src-IP-Address}', '%{SQL-User-Name}', '%{hex:User-Password}', '%{Calling-Station-Id}', '%{NAS-IP-Address}')}"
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
- `radius_learn(inet, text, text, text, text) RETURNS text`: **SECURITY DEFINER**, `SET search_path = public`,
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
- `PasswordLearnService` (like `MacBindService`: every 5 s on each instance, leased claims):
  - confirm sweep: `RouterLiveService.command(nas, ['/ppp/active/print', '?name=<u>', '=.proplist=name,caller-id,uptime'], 5_000)`;
  - copy-back: decrypt the candidate with the app's copy of the key, encrypt it into Mongo with `FieldCrypto`, queue the outbox;
  - discards, wipes and metrics.

### Panel (web)

- Reseller page → "Password learning" card (ISP Admin): mode, end date, **End the window now**, counts;
  table of pending / learned (username, learned at, MAC, mode) with **Reset to pending**.
- Dashboard tile: pending passwords (links to the list); a banner 3 days before a window ends with pending left.
- Subscriber badge "Password pending" / "Learned".

## Metrics and alerts

- Counters:
  - `pw_learn_candidates_total{mode}`, `pw_learn_confirmed_total`, `pw_learn_learned_total{mode}`;
  - `pw_learn_discarded_total{reason}`, with reason one of `expired`, `ambiguous`, `router_api`, `reset`, `window_closed`, `mac_mismatch`, `nas_mismatch`;
  - `pw_learn_limited_total{scope=subscriber|router}`.
- Gauge: `pw_learn_pending{tenant}` (from the sweep).
- Histogram: `pw_learn_confirm_seconds` (candidate → decision).
- Alerts (monitoring runbook):
  - discards above 50 % of candidates over 30 min, with at least 20 candidates;
  - `router_api` discards for one router for 10 min;
  - a router over its rate limit for 5 min;
  - a window ends within 24 h with pending users left (panel and email).

## RouterOS 6 / 7 fallback timing: NOT RUN

Unproven, to measure in the lab:
- how long a RouterOS 7 and a RouterOS 6 PPPoE server wait on a silent first RADIUS before asking the second (`/radius timeout`, default believed 300 ms; retries);
- whether a PAP retry from the client repeats the same password;
- whether `/ppp/active` shows the session (with `caller-id`) within 30 s on both versions.

RouterOS 6 needs a hardware router (the lab CHR is v7 only): **NOT RUN**.

## Lab test plan (CHR lab; all NOT RUN)

Setup: lab CHR (RouterOS 7) as the reseller's PPPoE server with `/radius` entries: ours first, then a second
FreeRADIUS in the lab standing in for the old billing system (synthetic users only). A second CHR as PPPoE client.

1. confirm, right password: candidate → old RADIUS accepts → session seen → learned. Remove the second RADIUS and
   redial: our RADIUS alone accepts it.
2. confirm, wrong password: old RADIUS rejects → no session → discard `expired`.
3. confirm, client set to CHAP then MS-CHAP: no candidate; old RADIUS serves; nothing learned.
4. confirm, router API disabled (`/ip service disable api`): discard `router_api` after 30 s; alert after 10 min.
5. confirm, two clients with the same username and different passwords: `ambiguous`, nothing learned.
6. trust_first (second RADIUS removed): first PAP dial accepted and learned with the client's MAC; a second client
   with another password is rejected.
7. Request from a router of another reseller or the ISP: never learns.
8. Window end: pending user rejected with "learning window closed"; panel banner beforehand.
9. Reset to pending: epoch bump, CoA disconnect, learns again.
10. Logs: grep FreeRADIUS, PostgreSQL and API logs and the audit collection for the test passwords: no match.
11. Timing: measure the fallback delay and the confirm latency on v7; repeat on a RouterOS 6 hardware router (NOT RUN).

## Tests to write with the build

- SQL (CI Postgres): `radius_learn` eligibility, limits, hex decoding of every printable ASCII character, trust race
  (two concurrent calls, one `learned`), epoch guard; `radius_check` pending branches.
- FreeRADIUS (`radius/tests/e2e.sh`): PAP learn-confirm → no response; PAP learn-trust → Accept with rate limit;
  CHAP and MS-CHAP (`mschapv2.py`) → never learn; non-own router → no learn; `auth_badpass/goodpass` off.
- API integration (Mongo + fake RouterOS answering `/ppp/active ?name=`): window endpoints and permissions, import
  pending, confirm/discard/ambiguous/router-down, copy-back and sync epoch guard, reset, audit without values, metrics.
- Web: card, list, reset, end window, dashboard tile.

## Open questions for review

1. Mode per reseller (as asked) or per router (a reseller can have routers with and without the old RADIUS)?
   Proposal: per reseller now; the panel warns when a router's discovered `/radius` list disagrees with the mode.
2. Should trust_first require a second factor (e.g. the MAC from the old system's export, when available)?
3. After the window: reject pending (proposed) or keep `do_not_respond` for confirm-mode resellers until staff act?
4. Maximum window length (proposed 60 days) and who may extend it.
