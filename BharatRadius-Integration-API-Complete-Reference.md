# BharatRadius Integration API: complete reference (v1 + reseller app API)

Version: audited 2026-12-18 IST against branch `feat/pr156-reseller-api` at `efec71c` (draft PR #156, built on `main` ac7662f). Source: generated `apps/web/openapi.json` (every path, parameter and schema below comes from it), `apps/api/src/integrations/*`, `apps/workers/src/integrations.ts`, `docs/runbooks/integrations.md`.

**Status of this document:** the 29 routes of Part A and the webhooks exist in `main` (PRs #154 and #155). Everything marked **PR #156** (Part B, the money, billing and payment-link routes of Part A, the new events, the new limiter) is built and CI-green but **not merged and not deployed**. Nothing here has been run against production. `TBD` = not found in the code.

## Contents

1. Summary and overall requirements
2. Quick list of all APIs
3. Part A: Customer and staff API (for Samadhan and any app): 29 routes
4. Part B: Reseller and staff app API (for Drishyam): 129 routes
5. Webhooks and events
6. Error codes
7. Known gaps and open decisions

---

## 1. Summary and overall requirements

### 1.1 What this is

A server-to-server HTTP API for BharatRadius, the ISP RADIUS and billing platform. Two apps use it:

| App | Who uses it | Which part |
|---|---|---|
| **Samadhan** | End customers (subscribers) and the ISP support team: see account, usage, sessions, invoices, pay, raise tickets (tickets live in Samadhan, not here) | Part A |
| **Drishyam** | Resellers and ISP staff: monitor and operate the whole network, customers, wallets, billing, routers, reports. It acts as the panel for everyone who is not given a BharatRadius login | Part B (and Part A for staff views) |

One key belongs to one ISP (tenant). A key reaches only that ISP's data.

### 1.2 Connection

| Item | Value |
|---|---|
| Base URL | `https://bharatradius.com/api/v1/integrations` (replace the host with your deployment's panel host; `TBD` for the final production host) |
| Port | **443 (HTTPS only)**. Caddy terminates TLS and forwards `/api/*` to the API process on port 4100 inside Docker; port 4100 is not published. Plain HTTP and certificate verification off are not supported. |
| Protocol | JSON over HTTPS. Request bodies `application/json`, except raw file uploads (KYC document, plan Excel, logo). No CSRF token (server-to-server). |
| Examples below | `$BR_URL` = the base URL above, `$BR_KEY` = your key, `$RESELLER_ID` = a reseller id. Keys are never shown in this document. |

### 1.3 Keys, scopes and who can call what

`Authorization: Bearer brk_<keyId>_<secret>`. The secret is shown once when the key is created with the server CLI (`integration-create --tenant <slug> --name "<name>" --scopes <list>`) and is stored hashed. A key holds one or more scopes:

| Scope | Can call | Notes |
|---|---|---|
| `customer` | Part A routes marked "customer / staff" | Read-only customer views. Router address and name fields (`nasIp`, `nasName`, router `ip`) are **left out** for keys holding only this scope. |
| `staff` | Everything `customer` can, plus staff reads (search, logs, resellers, events, password, KYC), plus all of Part B | A staff key writing on Part B must send `X-Reseller-Id`. Without it, staff get ISP-wide reads only. |
| `ops` | Part A `kick` and `mac-reset` only | Separate: reads nothing. A key may hold `staff,ops`. |
| `reseller` | Part B only | Acts as one reseller per call (`X-Reseller-Id`); cannot call Part A. |

Planned keys: Samadhan customer, Samadhan staff, Drishyam staff or reseller, Drishyam ops. IP allow-lists are ignored unless the server turns on `INTEGRATION_IP_ALLOW_ENFORCED`; a new address raises an alert to the ISP instead.

### 1.4 Required headers

| Header | When | Rule |
|---|---|---|
| `Authorization` | Every call except `GET /kyc-file` | `Bearer brk_...` |
| `X-Actor-Id` | Routes that name the user (password, KYC, kick, mac-reset, and every Part B call) | `^[\w.@:-]{1,64}$`; the signed-in app user. 400 without. |
| `X-Actor-Name` | Same routes | Display name (cut at 100 characters) |
| `X-Reseller-Id` | Every Part B call (reseller keys always; staff keys on writes) | 24-hex reseller id. Bad format 400; unknown or another ISP's: 404 |
| `Idempotency-Key` | Money and payment-link POSTs (marked **I**) | 8-100 characters `[A-Za-z0-9_.:-]`; 400 without |

### 1.5 Formats

| Item | Rule |
|---|---|
| Ids | 24 lower-case hex characters. `{id}` on `customers/{id}` is the `subscriberId`. |
| Time | ISO-8601 strings (UTC). `YYYY-MM-DD` day parameters are IST days. |
| Money | Integer **paise** (Rs 599 = 59900). Customer-facing prices include GST where the field says so. |
| Data | Bytes. Speed: kbps. |
| Lists | `{"items":[...],"nextCursor":"<opaque>"\|null}`; pass `cursor` back unchanged; `limit` as shown per route. |
| Errors | `{"error":{"code","message","details","requestId"}}`; quote `requestId` when you report a problem. See section 6. |

### 1.6 Rate limits and protection (summary)

| Layer | Default | Over it |
|---|---|---|
| Per key, all routes | 100 requests/s, burst 200 (owner sets higher per key, e.g. 5,000/s burst 10,000) | 429 `TOO_MANY_ATTEMPTS` + `Retry-After` |
| Per customer, per route (`customers/{id}/...`) | 10/s, burst 20; 5 s over = 30 s cooldown | 429 `CUSTOMER_RATE_LIMITED` |
| Per reseller, per route (Part B) | 20/s | 429 |
| Search, kick, mac-reset | 30 a minute per key | 429 |
| `customers/verify` | 60/s per key; per phone 10, device 20, IP 30 per 15 min | 429 |
| Password, KYC, router secret | 30 a minute, 300 an hour per key | 429 |
| Money (transfers, recharges, cash, refunds, credit notes, approved top-ups) | Rs 5,00,000 per key per hour (adjustable) | 429 `MONEY_CAP_EXCEEDED` |

Limits are counted per API replica; with N replicas a caller can reach up to N times a limit. A single 429 is normal: wait `Retry-After` seconds and retry.

Alerts sent to the ISP (Telegram): new address for a key, bulk access (more than 20 sensitive or search calls in 10 minutes), high-impact actions (more than 30 in 10 minutes), money cap reached.

### 1.7 Security requirements for the calling apps

- Keep keys on your server. Never in a mobile app, browser, URL or log. Rotate a key if it may have been seen.
- **Part B trust model (owner decision D1): the header is the proof.** Whoever holds a `reseller` or `staff` key can name any reseller of the ISP in `X-Reseller-Id`. Drishyam must take that id from its own authenticated session for the signed-in reseller user, never from client input, and must enforce its own roles for each reseller user: the API acts with the reseller's full rights.
- Never store or log revealed secrets (PPPoE password, router RADIUS secret, KYC files, payment links).
- Send the real end user in `X-Actor-Id`/`X-Actor-Name`: it is what the audit log shows.
- A timeout on a change is "unknown": read the record, or retry with the same `Idempotency-Key`. Never retry money with a new key.

### 1.8 Audit and privacy

Every password reveal, KYC view or file open, kick, MAC reset and Part B change is audited with the key name and the app user (`<key id>:<actor id>`). Personal-data reads are written to the DPDP access log (a list writes one row per customer returned). Revealed values are never written to either log.

### 1.9 Operating requirements (for the ISP owner)

- Deploy `main`, then PR #156 (after the load test and a Mongo backup). Migrations 027-032 add validators and indexes; no data change.
- Create keys with the CLI; set per-key limits with `integration-limits`; per-ISP switches: `integration-setting --reseller-nas-secret on|off`, `--reseller-kyc-files on|off`; webhook URL: `integration-webhook --id <id> --webhook <url>`; event filter: `--types a,b|all`; disable a key: `integration-disable` (effective within 30 s).
- Prometheus scrapes the API on `/metrics` (inside the Docker network only).

---

## 2. Quick list of all APIs

Flags: **S** sensitive (audited, extra limits) · **M** money (counts toward the money cap) · **H** high-impact (counts toward the high-impact alert) · **I** needs `Idempotency-Key` · **L1** level-1 reseller only. Paths are relative to `$BR_URL`.

### Part A: Customer and staff API

| ID | Method | Path | Key | Description | Flags |
|---|---|---|---|---|---|
| A-01 | POST | `/customers/verify` | customer / staff | Customer app sign-in by registered phone: the full profile, or null (low assurance) |  |
| A-02 | GET | `/customers` | staff | Find customers (name, username, phone or customer number prefix); same profile as... |  |
| A-03 | GET | `/customers/{id}` | customer / staff | Customer profile (resync) |  |
| A-04 | GET | `/customers/{id}/snapshot` | customer / staff | Live state: session, router health, open outage; refused logins for staff keys (cached... |  |
| A-05 | GET | `/customers/{id}/sessions` | customer / staff | Session history (default last 90 days); nasIp and nasName only for staff keys |  |
| A-06 | GET | `/customers/{id}/usage` | customer / staff | Daily data usage (IST days, default last 31) and the current data-cap cycle |  |
| A-07 | GET | `/customers/{id}/device` | customer / staff | Customer device MAC last seen by RADIUS, and a newer login refused from another MAC |  |
| A-08 | GET | `/customers/{id}/plans` | customer / staff | Plans this customer can recharge with (price incl. GST); one page |  |
| A-09 | GET | `/customers/{id}/incidents` | customer / staff | Outages that affected this customer, newest first |  |
| A-10 | GET | `/customers/{id}/auth-log` | staff | Login attempts with the reject reason (default last 90 days) |  |
| A-11 | GET | `/customers/{id}/coa-log` | staff | Recent CoA / disconnect results (latest 50; nextCursor always null) |  |
| A-12 | GET | `/customers/{id}/payments` | customer / staff | Invoices, payments and recharges (newest first) |  |
| A-13 | GET | `/customers/{id}/payments-list` | customer / staff | This customer’s payments, newest first (paged; customers/:id/payments is the short bundle) |  |
| A-14 | GET | `/customers/{id}/invoices` | customer / staff | This customer’s invoices, newest first |  |
| A-15 | GET | `/customers/{id}/invoices/{invoiceId}` | customer / staff | One invoice of this customer: lines, tax split, seller/buyer, credit note |  |
| A-16 | GET | `/customers/{id}/invoices/{invoiceId}/pdf` | customer / staff | One invoice of this customer as PDF (application/pdf) |  |
| A-17 | GET | `/customers/{id}/recharges` | customer / staff | This customer’s recharges, newest first |  |
| A-18 | POST | `/customers/{id}/payment-link` | customer / staff | Payment link for this customer (current plan, a plan or an invoice); Idempotency-Key... | I |
| A-19 | GET | `/customers/{id}/password` | staff | Show the PPPoE password to a named support user (audited; never store it) | S |
| A-20 | GET | `/customers/{id}/kyc` | staff | KYC status and documents, each with a link valid a few minutes (issue and every open... | S |
| A-21 | GET | `/kyc-file` | none (link token) | Open a KYC file from a link issued by GET /integrations/customers/:id/kyc (every open... |  |
| A-22 | POST | `/customers/{id}/kick` | ops | Disconnect the live session (ops key + X-Actor-Id/X-Actor-Name; audited; 30 a minute... |  |
| A-23 | POST | `/customers/{id}/mac-reset` | ops | Reset MAC ID: clear the MAC binding and bind to the next device that logs in (ops key... |  |
| A-24 | GET | `/nas/{id}/status` | customer / staff | Router health from RADIUS: up, likely_down (silent with customers online) or unknown |  |
| A-25 | GET | `/incidents` | customer / staff | Outages (router silent with customers online), newest first |  |
| A-26 | GET | `/incidents/{id}` | customer / staff | One outage with the customers it affects |  |
| A-27 | GET | `/resellers/{id}` | staff | One reseller |  |
| A-28 | GET | `/resellers/{id}/subscribers` | staff | Customers in a reseller’s branch (its own and every reseller below it); prefix search |  |
| A-29 | GET | `/events` | staff | Replay: events after a cursor, oldest first (kept 7 days); same payloads as the webhooks |  |

### Part B: Reseller and staff app API (PR #156)

| ID | Method | Path | Key | Description | Flags |
|---|---|---|---|---|---|
| | | **Customers** | | | |
| B-001 | GET | `/reseller/customers` | reseller / staff | Find customers in the branch; one access-log row per customer returned |  |
| B-002 | POST | `/reseller/customers` | reseller / staff | Create a customer |  |
| B-003 | GET | `/reseller/customers/expiring` | reseller / staff | Active prepaid subscribers whose validity ends within N days (default 7), soonest first |  |
| B-004 | GET | `/reseller/customers/export` | reseller / staff | Export customers to Excel | L1 |
| B-005 | GET | `/reseller/customers/summary` | reseller / staff | Status and renewal counts (IST days) with what renewing each group is worth; cached ~60 s |  |
| B-006 | GET | `/reseller/customers/{id}` | reseller / staff | One customer |  |
| B-007 | PATCH | `/reseller/customers/{id}` | reseller / staff | Edit a customer |  |
| B-008 | DELETE | `/reseller/customers/{id}` | reseller / staff | Delete a customer | L1 |
| B-009 | POST | `/reseller/customers/{id}/activate` | reseller / staff | Lift a suspension |  |
| B-010 | GET | `/reseller/customers/{id}/auth-log` | reseller / staff | Login attempts with the reject reason (default last 90 days) |  |
| B-011 | GET | `/reseller/customers/{id}/caf` | reseller / staff | Pre-filled Customer Application Form (PDF) to print and sign; assigns the CAF number once | S |
| B-012 | GET | `/reseller/customers/{id}/coa-log` | reseller / staff | Recent CoA / disconnect results |  |
| B-013 | GET | `/reseller/customers/{id}/consent` | reseller / staff | Which privacy notice version the customer accepted, when and how |  |
| B-014 | POST | `/reseller/customers/{id}/consent` | reseller / staff | Record consent given on the signed CAF or in person (current notice version) |  |
| B-015 | GET | `/reseller/customers/{id}/device` | reseller / staff | Customer device MAC last seen by RADIUS, and a newer login refused from another MAC |  |
| B-016 | POST | `/reseller/customers/{id}/kick` | reseller / staff | Disconnect the live session |  |
| B-017 | GET | `/reseller/customers/{id}/kyc` | reseller / staff | KYC status and documents, no files; sensitive: limited and alerted | S |
| B-018 | POST | `/reseller/customers/{id}/kyc/documents` | reseller / staff | Upload one KYC / CAF document |  |
| B-019 | GET | `/reseller/customers/{id}/kyc/documents/{docId}/file` | reseller / staff | Open one KYC document of a customer in the branch (off when the ISP turns it off);... | S H |
| B-020 | GET | `/reseller/customers/{id}/live-speed` | reseller / staff | Live download/upload of the subscriber from the router they are on |  |
| B-021 | POST | `/reseller/customers/{id}/mac-reset` | reseller / staff | Reset MAC ID |  |
| B-022 | GET | `/reseller/customers/{id}/password` | reseller / staff | Show the PPPoE password; sensitive: limited and alerted | S |
| B-023 | POST | `/reseller/customers/{id}/password` | reseller / staff | Set a new PPPoE password |  |
| B-024 | POST | `/reseller/customers/{id}/portal-reset` | reseller / staff | Portal sign-in back to the PPPoE password; signs the customer out of the portal everywhere |  |
| B-025 | GET | `/reseller/customers/{id}/sessions` | reseller / staff | Session history |  |
| B-026 | POST | `/reseller/customers/{id}/suspend` | reseller / staff | Suspend a customer |  |
| B-027 | GET | `/reseller/customers/{id}/usage` | reseller / staff | Daily data usage (IST days, default last 31) and the current data-cap cycle |  |
| | | **Sessions, RADIUS logs and live network** | | | |
| B-028 | GET | `/reseller/network/live-speed` | reseller / staff | Live network speed: monitored router ports summed (poll every 2-3 s) |  |
| B-029 | GET | `/reseller/radius/address-check` | reseller / staff | What arrived from one address in 7 days (unknown router, firewall, wrong secret) and... |  |
| B-030 | GET | `/reseller/radius/auth-log` | reseller / staff | Every login attempt of the ISP (search, Accept/Reject, reason, router, date range;... |  |
| B-031 | GET | `/reseller/radius/auth-log/summary` | reseller / staff | Accepted / rejected counts and counts per reason for a period (default 24 h) |  |
| B-032 | GET | `/reseller/radius/auth-log/why` | reseller / staff | Why a login was accepted or rejected: plain cause, fix, subscriber state, similar... |  |
| B-033 | GET | `/reseller/radius/router-problems` | reseller / staff | Routers with RADIUS problems: wrong shared secret (seen or likely), no logins in 24 h |  |
| B-034 | GET | `/reseller/radius/tail` | reseller / staff | Live RADIUS log: auth and accounting Start/Stop events since a time (poll every 2 s) |  |
| B-035 | GET | `/reseller/sessions/activity` | reseller / staff | Online users over the last 24 h vs last week, and logins vs rejects per hour |  |
| B-036 | GET | `/reseller/sessions/live` | reseller / staff | Customers online now |  |
| B-037 | GET | `/reseller/sessions/lookup` | reseller / staff | Who used an IP address at a given time |  |
| B-038 | GET | `/reseller/sessions/summary` | reseller / staff | Online count, total and per router (optionally for one reseller’s branch) |  |
| B-039 | GET | `/reseller/sessions/traffic` | reseller / staff | Traffic today and per day (download / upload) for the last 7, 15, 30 (default), 60 or... |  |
| | | **Routers (NAS) and IP pools** | | | |
| B-040 | GET | `/reseller/ip-pools/names` | reseller / staff | Names of active, offered IP pools on the caller’s routers (plan IP pool picker) |  |
| B-041 | PATCH | `/reseller/ip-pools/{id}` | reseller / staff | Edit an IP pool (pushed to the router when the panel may write) |  |
| B-042 | DELETE | `/reseller/ip-pools/{id}` | reseller / staff | Delete an IP pool (also removed on the router if the panel created it there) |  |
| B-043 | GET | `/reseller/nas` | reseller / staff | Routers |  |
| B-044 | POST | `/reseller/nas` | reseller / staff | Add a router |  |
| B-045 | GET | `/reseller/nas/radius-target` | reseller / staff | RADIUS host and ports routers must send to (this panel feeds that instance) |  |
| B-046 | GET | `/reseller/nas/{id}` | reseller / staff | One router |  |
| B-047 | PATCH | `/reseller/nas/{id}` | reseller / staff | Edit a router |  |
| B-048 | DELETE | `/reseller/nas/{id}` | reseller / staff | Remove a router | H |
| B-049 | GET | `/reseller/nas/{id}/api` | reseller / staff | Router API login (password never returned) and the ports shown with live graphs |  |
| B-050 | PUT | `/reseller/nas/{id}/api` | reseller / staff | Save the router API login and monitored ports (auto: find the working port; not a... |  |
| B-051 | GET | `/reseller/nas/{id}/history` | reseller / staff | Who changed the router and how (audit log, secrets redacted), newest first |  |
| B-052 | GET | `/reseller/nas/{id}/live/info` | reseller / staff | Router identity, version, uptime, CPU and memory (live from the router) |  |
| B-053 | GET | `/reseller/nas/{id}/live/interfaces` | reseller / staff | Router interfaces (live) |  |
| B-054 | GET | `/reseller/nas/{id}/live/online` | reseller / staff | PPPoE sessions the router counts (to compare with RADIUS online) |  |
| B-055 | GET | `/reseller/nas/{id}/live/ping` | reseller / staff | Ping from the router (3 packets): loss and min/avg/max latency |  |
| B-056 | GET | `/reseller/nas/{id}/live/traffic` | reseller / staff | RX/TX bits per second now for up to 12 interfaces (poll every 2 s) |  |
| B-057 | GET | `/reseller/nas/{id}/pools` | reseller / staff | IP pools of a router, with live usage and whether the panel can push them |  |
| B-058 | POST | `/reseller/nas/{id}/pools` | reseller / staff | Add an IP pool to a router (created on the router when the panel may write) |  |
| B-059 | GET | `/reseller/nas/{id}/pools/script` | reseller / staff | RouterOS commands that create the router’s active IP pools (paste into its terminal) |  |
| B-060 | POST | `/reseller/nas/{id}/pools/sync` | reseller / staff | Push every active IP pool of a router to it again |  |
| B-061 | GET | `/reseller/nas/{id}/secret` | reseller / staff | Router RADIUS secret and API password; off when the ISP turns it off; sensitive | S H |
| B-062 | POST | `/reseller/nas/{id}/setup` | reseller / staff | One-line router install: single-use link (15 min) to a setup script with every value... |  |
| B-063 | POST | `/reseller/nas/{id}/setup/cancel` | reseller / staff | Cancel the current (obsolete) automatic setup attempt: its link and automatic... |  |
| B-064 | POST | `/reseller/nas/{id}/setup/guided` | reseller / staff | RouterOS v6 guided setup: step-by-step commands (preflight, RADIUS, PPP AAA, CoA,... |  |
| B-065 | POST | `/reseller/nas/{id}/setup/manual-verify` | reseller / staff | Verify manual configuration: read-only check of a router configured by hand over the... |  |
| B-066 | POST | `/reseller/nas/{id}/setup/push` | reseller / staff | One-click setup: the panel logs in once with the engineer’s RouterOS API user... | H |
| B-067 | GET | `/reseller/nas/{id}/setup/remove-script` | reseller / staff | Script that removes everything the setup added (paste into the router terminal) |  |
| B-068 | GET | `/reseller/nas/{id}/setup/status` | reseller / staff | Setup checklist (read-only, stored results): script ran, Radius hears the router, API,... |  |
| B-069 | POST | `/reseller/nas/{id}/setup/verify` | reseller / staff | Re-test the router: API login (saves a working port, never enables or downgrades) and... |  |
| | | **Plans** | | | |
| B-070 | GET | `/reseller/plans` | reseller / staff | Plans |  |
| B-071 | POST | `/reseller/plans` | reseller / staff | Create a plan | L1 |
| B-072 | POST | `/reseller/plans/import` | reseller / staff | Import plans from Excel (dryRun=true checks only; existing names are skipped unless... | L1 |
| B-073 | GET | `/reseller/plans/import/template` | reseller / staff | Excel template for plans, with column help | L1 |
| B-074 | GET | `/reseller/plans/{id}` | reseller / staff | One plan |  |
| B-075 | PATCH | `/reseller/plans/{id}` | reseller / staff | Edit or archive a plan (online users on it get the new speed by CoA) | L1 |
| | | **Resellers and branding** | | | |
| B-076 | GET | `/reseller/resellers` | reseller / staff | The reseller and its branch |  |
| B-077 | POST | `/reseller/resellers` | reseller / staff | Add a sub-reseller |  |
| B-078 | GET | `/reseller/resellers/{id}` | reseller / staff | One reseller with counts |  |
| B-079 | PATCH | `/reseller/resellers/{id}` | reseller / staff | Edit a sub-reseller |  |
| B-080 | DELETE | `/reseller/resellers/{id}` | reseller / staff | Delete an empty reseller (no sub-resellers or customers); its sign-ins are disabled | H |
| B-081 | POST | `/reseller/resellers/{id}/activate` | reseller / staff | Lift a suspension | H |
| B-082 | GET | `/reseller/resellers/{id}/activity` | reseller / staff | What the reseller and the resellers below it did, newest first (from the audit log) |  |
| B-083 | GET | `/reseller/resellers/{id}/branding` | reseller / staff | Name and logo of a reseller |  |
| B-084 | PUT | `/reseller/resellers/{id}/branding` | reseller / staff | Set the name shown for a reseller |  |
| B-085 | PUT | `/reseller/resellers/{id}/branding/logo` | reseller / staff | Upload this reseller’s logo |  |
| B-086 | DELETE | `/reseller/resellers/{id}/branding/logo` | reseller / staff | Remove this reseller’s logo |  |
| B-087 | POST | `/reseller/resellers/{id}/move` | reseller / staff | Move a reseller and its whole branch under another parent (null = top level) | H |
| B-088 | GET | `/reseller/resellers/{id}/rates` | reseller / staff | Per-plan wallet price, customer price and sell-ability of a reseller |  |
| B-089 | PUT | `/reseller/resellers/{id}/rates` | reseller / staff | Set rates: wallet price / sell-ability (parent or staff), customer price (the reseller... |  |
| B-090 | GET | `/reseller/resellers/{id}/router-enroll` | reseller / staff | Reseller “Auto-add routers”: on/off and the self-register command | S H |
| B-091 | PUT | `/reseller/resellers/{id}/router-enroll` | reseller / staff | Turn “Auto-add routers” on (renew: new command, the old one stops working) or off |  |
| B-092 | POST | `/reseller/resellers/{id}/suspend` | reseller / staff | Suspend: the branch cannot sign in or recharge; customers stay online | H |
| | | **Panel users and roles** | | | |
| B-093 | GET | `/reseller/roles` | reseller / staff | Built-in and custom roles |  |
| B-094 | GET | `/reseller/users` | reseller / staff | List staff accounts |  |
| B-095 | POST | `/reseller/users` | reseller / staff | Create a staff account | H |
| B-096 | GET | `/reseller/users/{id}` | reseller / staff | Get a staff account |  |
| B-097 | PATCH | `/reseller/users/{id}` | reseller / staff | Edit a staff account (disabling or changing roles signs it out) | H |
| | | **Wallets and top-up requests** | | | |
| B-098 | GET | `/reseller/wallets` | reseller / staff | Wallet accounts (staff: all; level 1: its whole branch; other resellers: direct children) |  |
| B-099 | GET | `/reseller/wallets/mine` | reseller / staff | The caller’s wallet dashboard (Master for ISP staff) |  |
| B-100 | GET | `/reseller/wallets/topup-requests` | reseller / staff | Top-up requests asked of my wallet (incoming) or sent by me (outgoing), newest first |  |
| B-101 | POST | `/reseller/wallets/topup-requests` | reseller / staff | Reseller asks the wallet directly above it for money | H I |
| B-102 | POST | `/reseller/wallets/topup-requests/{id}/approve` | reseller / staff | Send the money asked for (or another amount); a normal transfer, once per request | M H I |
| B-103 | POST | `/reseller/wallets/topup-requests/{id}/cancel` | reseller / staff | Withdraw my own pending request | H I |
| B-104 | POST | `/reseller/wallets/topup-requests/{id}/reject` | reseller / staff | Turn down a top-up request with a note | H I |
| B-105 | POST | `/reseller/wallets/transfer` | reseller / staff | Top-up (ISP → level 1; level 1 → anyone in its branch, no balance limit) or allocation... | M H I |
| B-106 | GET | `/reseller/wallets/{id}` | reseller / staff | Wallet dashboard |  |
| B-107 | PATCH | `/reseller/wallets/{id}` | reseller / staff | Low-balance level (parent or staff); unfreeze after a reconciliation check (staff) | H |
| B-108 | GET | `/reseller/wallets/{id}/ledger` | reseller / staff | Ledger: every credit and debit with balances before and after |  |
| B-109 | GET | `/reseller/wallets/{id}/report` | reseller / staff | Date-wise credits and debits (IST days) |  |
| | | **Recharges, payments and invoices** | | | |
| B-110 | GET | `/reseller/billing/notifications` | reseller / staff | SMS log |  |
| B-111 | GET | `/reseller/billing/summary` | reseller / staff | ISP billing overview |  |
| B-112 | GET | `/reseller/invoices` | reseller / staff | GST invoices (a reseller sees its branch) |  |
| B-113 | GET | `/reseller/invoices/{id}` | reseller / staff | One invoice |  |
| B-114 | POST | `/reseller/invoices/{id}/credit-note` | reseller / staff | Cancel a postpaid invoice with a credit note (ISP staff, level-1 resellers) | M H I L1 |
| B-115 | GET | `/reseller/invoices/{id}/pdf` | reseller / staff | Invoice as PDF |  |
| B-116 | GET | `/reseller/payments` | reseller / staff | Payments: cash and online (a reseller sees its branch) |  |
| B-117 | POST | `/reseller/payments/cash` | reseller / staff | Cash received against an invoice. Idempotency-Key header required | M H I |
| B-118 | POST | `/reseller/payments/link` | reseller / staff | Online payment link (Razorpay or Cashfree) for a recharge or an invoice | H I |
| B-119 | GET | `/reseller/payments/{id}` | reseller / staff | One payment |  |
| B-120 | GET | `/reseller/recharges` | reseller / staff | Recharge history (a reseller sees its branch) |  |
| B-121 | POST | `/reseller/recharges` | reseller / staff | Prepaid recharge. Reseller: debits its own wallet. Staff: cash or complimentary.... | M H I |
| B-122 | GET | `/reseller/recharges/quote` | reseller / staff | What a recharge would cost and the new expiry, before doing it |  |
| B-123 | GET | `/reseller/recharges/{id}` | reseller / staff | One recharge |  |
| B-124 | POST | `/reseller/recharges/{id}/refund` | reseller / staff | Reverse a recharge: REFUND entry, credit note, expiry rolled back (ISP staff, level-1... | M H I L1 |
| | | **Reports** | | | |
| B-125 | GET | `/reseller/reports/gstr1` | reseller / staff | GSTR-1 summary for a month (row counts per sheet, totals); ISP staff only |  |
| B-126 | GET | `/reseller/reports/gstr1/download` | reseller / staff | GSTR-1 Excel in the GST offline tool layout (b2b, b2cl, b2cs, cdnr, cdnur, hsn, docs) |  |
| B-127 | GET | `/reseller/reports/insights` | reseller / staff | Financial insights for a date range: key figures vs the previous period, alerts,... |  |
| B-128 | GET | `/reseller/reports/{name}` | reseller / staff | A report for a date range, for the branch |  |
| B-129 | GET | `/reseller/reports/{name}/download` | reseller / staff | The same report as Excel or PDF |  |

---

## 3. Part A: Customer and staff API (29 routes)

Base path `$BR_URL`. Customer-only keys never see router address or name fields. Billing routes (invoices, payments, recharges, payment link) are **PR #156**; before it they needed a staff key.

### A-01 · `POST /customers/verify`

Customer app sign-in by registered phone: the full profile, or null (low assurance).

| | |
|---|---|
| URL | `$BR_URL/customers/verify` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `Content-Type: application/json` |
| Type | read |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `phone` | string | yes |
| `deviceId` | string, len 8-128 | no |
| `ip` | string (ipv4) | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/customers/verify" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"phone": "9876543210", "deviceId": "dev-7f3a91c2", "ip": "100.64.1.10"}'
```

**Output (200)**

```json
{
  "match": {
    "subscriberId": "665f1c2a9b3e4d0012ab34cd",
    "tenantId": "665f1c2a9b3e4d0012ab34cd",
    "customerNo": "C-100245",
    "name": "Example",
    "phone": "9876543210",
    "altPhone": "9876543210",
    "email": "user@example.in",
    "address": {
      "line1": "string",
      "line2": "string",
      "city": "string",
      "district": "string",
      "state": "string",
      "pincode": "560001",
      "lat": 0,
      "lng": 0
    },
    "popName": "Example",
    "username": "Example",
    "connectionType": "pppoe",
    "billingType": "prepaid",
    "status": "active",
    "suspendReason": "string",
    "expired": false,
    "expiresAt": "2026-12-18T10:30:00.000Z",
    "plan": {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "downloadKbps": 100000,
      "uploadKbps": 100000,
      "validityDays": 30
    },
    "reseller": {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    },
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "kyc": {
      "status": "pending",
      "cafNo": "C-100245",
      "aadhaar": "string"
    },
    "activatedAt": "2026-12-18T10:30:00.000Z",
    "createdAt": "2026-12-18T10:30:00.000Z",
    "updatedAt": "2026-12-18T10:30:00.000Z"
  },
  "assurance": "low"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- This route: 60 calls a second per key.
- Per phone 10, per `deviceId` 20, per end-user `ip` 30, each per 15 minutes (429 after). Omitting `deviceId` or `ip` skips that limit, so always send them.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Send the end user's `deviceId` and `ip` with every call.
- Treat `match: null` as "not registered" (still HTTP 200).
- Call with the key kept on your server.

**Don't**

- Do not treat a match as proof of identity: there is no OTP (`assurance: low`). Do not unlock money or password actions on it alone.
- Do not call it on every keystroke or in a loop; do not enumerate phone numbers.
- Do not put the key in the mobile app, browser or logs.

---

### A-02 · `GET /customers`

Find customers (name, username, phone or customer number prefix); same profile as customers/:id.

| | |
|---|---|
| URL | `$BR_URL/customers` |
| Who can call | A `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `q` | query | string, len 1-64 | no |
| `status` | query | enum: active, suspended, disabled, expired | no |
| `planId` | query | 24-hex id | no |
| `resellerId` | query | 24-hex id | no |
| `connectionType` | query | enum: pppoe, hotspot, static | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers?limit=20&q=anita&status=active" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "tenantId": "665f1c2a9b3e4d0012ab34cd",
      "customerNo": "C-100245",
      "name": "Example",
      "phone": "9876543210",
      "altPhone": "9876543210",
      "email": "user@example.in",
      "address": {
        "line1": "string",
        "line2": "string",
        "city": "string",
        "district": "string",
        "state": "string",
        "pincode": "560001",
        "lat": 0,
        "lng": 0
      },
      "popName": "Example",
      "username": "Example",
      "connectionType": "pppoe",
      "billingType": "prepaid",
      "status": "active",
      "suspendReason": "string",
      "expired": false,
      "expiresAt": "2026-12-18T10:30:00.000Z",
      "plan": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "downloadKbps": 100000,
        "uploadKbps": 100000,
        "validityDays": 30
      },
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "staticIp": "100.64.1.10",
      "macLock": "AA:BB:CC:DD:EE:FF",
      "kyc": {
        "status": "pending",
        "cafNo": "C-100245",
        "aadhaar": "string"
      },
      "activatedAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- This route: 30 per minute per key (burst 30, refills 30/60 a second).
- Counts toward the search alert: more than 20 searches by one key in 10 minutes alerts the ISP.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Use for staff search screens; debounce typing (300 ms) before calling.
- Page with `nextCursor`.
- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not use it to export the whole base (30 a minute, bulk alert). Use `resellers/{id}/subscribers` or events for sync.
- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-03 · `GET /customers/{id}`

Customer profile (resync).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "subscriberId": "665f1c2a9b3e4d0012ab34cd",
  "tenantId": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {
    "line1": "string",
    "line2": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001",
    "lat": 0,
    "lng": 0
  },
  "popName": "Example",
  "username": "Example",
  "connectionType": "pppoe",
  "billingType": "prepaid",
  "status": "active",
  "suspendReason": "string",
  "expired": false,
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "downloadKbps": 100000,
    "uploadKbps": 100000,
    "validityDays": 30
  },
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "staticIp": "100.64.1.10",
  "macLock": "AA:BB:CC:DD:EE:FF",
  "kyc": {
    "status": "pending",
    "cafNo": "C-100245",
    "aadhaar": "string"
  },
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-04 · `GET /customers/{id}/snapshot`

Live state: session, router health, open outage; refused logins for staff keys (cached 30 s).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/snapshot` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/snapshot" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "subscriberId": "665f1c2a9b3e4d0012ab34cd",
  "at": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "expired": false,
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "online": false,
  "lastSession": {
    "startedAt": "2026-12-18T10:30:00.000Z",
    "updatedAt": "2026-12-18T10:30:00.000Z",
    "stoppedAt": "2026-12-18T10:30:00.000Z",
    "terminateCause": "string",
    "nasIp": "100.64.1.10",
    "framedIp": "100.64.1.10",
    "mac": "AA:BB:CC:DD:EE:FF"
  },
  "rejects": [
    {
      "at": "2026-12-18T10:30:00.000Z",
      "reason": "string",
      "nasIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF"
    }
  ],
  "nas": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "ip": "100.64.1.10",
    "popName": "Example",
    "status": "up",
    "since": "string",
    "checkedAt": "2026-12-18T10:30:00.000Z",
    "openSessions": 0
  },
  "incident": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "kind": "nas_down",
    "status": "open",
    "nas": {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "ip": "100.64.1.10"
    },
    "startedAt": "2026-12-18T10:30:00.000Z",
    "detectedAt": "2026-12-18T10:30:00.000Z",
    "resolvedAt": "2026-12-18T10:30:00.000Z",
    "affectedCount": 0
  },
  "cpe": {
    "online": false,
    "lastInformAt": "2026-12-18T10:30:00.000Z",
    "wifi": {
      "ssid": "665f1c2a9b3e4d0012ab34cd",
      "clients": 0
    },
    "opticalRxDbm": 0
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Answer is cached 30 s per customer.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Use it for the app's home screen; it is cached 30 s, so polling faster adds nothing.
- Call with the key kept on your server.

**Don't**

- Do not poll under 30 s. Use events (`nas.down`, `subscriber.status_changed`) to push changes.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-05 · `GET /customers/{id}/sessions`

Session history (default last 90 days); nasIp and nasName only for staff keys.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/sessions` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | object | no |
| `to` | query | object | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/sessions?limit=20&from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "username": "Example",
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "nasIp": "100.64.1.10",
      "nasName": "Example",
      "framedIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF",
      "startedAt": "2026-12-18T10:30:00.000Z",
      "updatedAt": "2026-12-18T10:30:00.000Z",
      "stoppedAt": "2026-12-18T10:30:00.000Z",
      "sessionSecs": 0,
      "uploadBytes": 1073741824,
      "downloadBytes": 1073741824,
      "terminateCause": "string",
      "stale": false
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-06 · `GET /customers/{id}/usage`

Daily data usage (IST days, default last 31) and the current data-cap cycle.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/usage` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | string, format ^\d{4}-\d\d-\d\d$ | no |
| `to` | query | string, format ^\d{4}-\d\d-\d\d$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/usage?from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "days": [
    {
      "day": "string",
      "uploadBytes": 1073741824,
      "downloadBytes": 1073741824,
      "sessionSecs": 0
    }
  ],
  "cycle": {
    "start": "string",
    "usedBytes": 1073741824,
    "capBytes": 1073741824,
    "fupActive": false
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-07 · `GET /customers/{id}/device`

Customer device MAC last seen by RADIUS, and a newer login refused from another MAC.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/device` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/device" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "mac": "AA:BB:CC:DD:EE:FF",
  "seenAt": "2026-12-18T10:30:00.000Z",
  "online": false,
  "source": "session",
  "refused": {
    "mac": "AA:BB:CC:DD:EE:FF",
    "at": "2026-12-18T10:30:00.000Z",
    "reason": "string"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-08 · `GET /customers/{id}/plans`

Plans this customer can recharge with (price incl. GST); one page.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/plans` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/plans" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "description": "string",
      "downloadKbps": 100000,
      "uploadKbps": 100000,
      "dataCapBytes": 1073741824,
      "validityDays": 30,
      "pricePaise": 59900,
      "current": true
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Show `current` and the GST-inclusive `pricePaise`.
- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not cache prices for long; they change.
- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-09 · `GET /customers/{id}/incidents`

Outages that affected this customer, newest first.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/incidents` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `status` | query | enum: open, resolved, all | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/incidents?limit=20&status=open" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "kind": "nas_down",
      "status": "open",
      "nas": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "ip": "100.64.1.10"
      },
      "startedAt": "2026-12-18T10:30:00.000Z",
      "detectedAt": "2026-12-18T10:30:00.000Z",
      "resolvedAt": "2026-12-18T10:30:00.000Z",
      "affectedCount": 0
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-10 · `GET /customers/{id}/auth-log`

Login attempts with the reject reason (default last 90 days).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/auth-log` |
| Who can call | A `staff` key. |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | object | no |
| `to` | query | object | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/auth-log?limit=20&from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "at": "2026-12-18T10:30:00.000Z",
      "accepted": true,
      "reason": "string",
      "nasIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-11 · `GET /customers/{id}/coa-log`

Recent CoA / disconnect results (latest 50; nextCursor always null).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/coa-log` |
| Who can call | A `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/coa-log" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "type": "coa",
      "result": "string",
      "reason": "string",
      "nasIp": "100.64.1.10",
      "errorCause": 0,
      "latencyMs": 0,
      "at": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Use for support diagnostics.
- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not expect paging: always the latest 50.
- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-12 · `GET /customers/{id}/payments`

Invoices, payments and recharges (newest first).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/payments` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `payments.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/payments" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "invoices": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "number": "string",
      "type": "string",
      "issueDate": "string",
      "dueDate": "string",
      "totalPaise": 59900,
      "paidPaise": 59900,
      "balancePaise": 59900,
      "status": "string"
    }
  ],
  "payments": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "method": "string",
      "amountPaise": 59900,
      "status": "string",
      "purpose": "string",
      "receiptNo": "string",
      "gatewayPaymentId": "string",
      "gatewayMethod": "string",
      "capturedAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "recharges": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "plan": "string",
      "channel": "string",
      "status": "string",
      "customerPricePaise": 59900,
      "taxPaise": 59900,
      "quantity": 0,
      "rechargeDate": "string",
      "oldExpiresAt": "2026-12-18T10:30:00.000Z",
      "newExpiresAt": "2026-12-18T10:30:00.000Z"
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Use for a short "recent activity" view.
- Call with the key kept on your server.

**Don't**

- Do not use it for statements; use `payments-list`, `invoices` and `recharges` (paged).
- Do not put the key in the mobile app, browser or logs.

---

### A-13 · `GET /customers/{id}/payments-list`

This customer’s payments, newest first (paged; customers/:id/payments is the short bundle).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/payments-list` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `payments.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `method` | query | enum: razorpay, cashfree, cash, wallet, bank_transfer | no |
| `status` | query | enum: created, pending, captured, failed, refunded | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/payments-list?limit=20&method=razorpay&status=created" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "customerNo": "C-100245"
      },
      "method": "razorpay",
      "amountPaise": 59900,
      "status": "created",
      "purpose": {
        "type": "recharge",
        "planId": "665f1c2a9b3e4d0012ab34cd",
        "invoiceId": "665f1c2a9b3e4d0012ab34cd"
      },
      "linkUrl": "https://bharatradius.com/...",
      "gatewayPaymentId": "string",
      "receiptNo": "string",
      "failureReason": "string",
      "rechargeId": "665f1c2a9b3e4d0012ab34cd",
      "invoiceId": "665f1c2a9b3e4d0012ab34cd",
      "capturedAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-14 · `GET /customers/{id}/invoices`

This customer’s invoices, newest first.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/invoices` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `invoices.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `status` | query | enum: issued, partially_paid, paid, overdue, cancelled, unpaid | no |
| `type` | query | enum: prepaid_recharge, postpaid_monthly | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/invoices?limit=20&status=issued&type=prepaid_recharge" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "number": "string",
      "type": "prepaid_recharge",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "customerNo": "C-100245"
      },
      "issueDate": "string",
      "dueDate": "string",
      "periodStart": "string",
      "periodEnd": "string",
      "taxablePaise": 59900,
      "cgstPaise": 59900,
      "sgstPaise": 59900,
      "igstPaise": 59900,
      "roundOffPaise": 59900,
      "totalPaise": 59900,
      "paidPaise": 59900,
      "creditedPaise": 59900,
      "balancePaise": 59900,
      "status": "issued"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-15 · `GET /customers/{id}/invoices/{invoiceId}`

One invoice of this customer: lines, tax split, seller/buyer, credit note.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/invoices/{invoiceId}` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `invoices.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `invoiceId` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/invoices/665f1c2a9b3e4d0012ab34ce" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "number": "string",
  "type": "prepaid_recharge",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "issueDate": "string",
  "dueDate": "string",
  "periodStart": "string",
  "periodEnd": "string",
  "taxablePaise": 59900,
  "cgstPaise": 59900,
  "sgstPaise": 59900,
  "igstPaise": 59900,
  "roundOffPaise": 59900,
  "totalPaise": 59900,
  "paidPaise": 59900,
  "creditedPaise": 59900,
  "balancePaise": 59900,
  "status": "issued",
  "seller": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "buyer": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "placeOfSupply": "string",
  "lines": [
    {
      "description": "string",
      "hsnSac": "string",
      "qty": 0,
      "ratePaise": 59900,
      "taxablePaise": 59900,
      "gstRatePercent": 0,
      "cgstPaise": 59900,
      "sgstPaise": 59900,
      "igstPaise": 59900,
      "totalPaise": 59900
    }
  ],
  "creditNote": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "number": "string",
    "reason": "string",
    "createdAt": "2026-12-18T10:30:00.000Z"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-16 · `GET /customers/{id}/invoices/{invoiceId}/pdf`

One invoice of this customer as PDF (application/pdf).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/invoices/{invoiceId}/pdf` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `invoices.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `invoiceId` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/invoices/665f1c2a9b3e4d0012ab34ce/pdf" \
  -H "Authorization: Bearer $BR_KEY" \
  -o out.bin
```

**Output (200)**

`200 application/pdf` (the invoice), `Cache-Control: private, no-store`.

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Stream it straight to the user.
- Call with the key kept on your server.

**Don't**

- Do not cache it; it is `private, no-store`.
- Do not put the key in the mobile app, browser or logs.

---

### A-17 · `GET /customers/{id}/recharges`

This customer’s recharges, newest first.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/recharges` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `recharges.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `channel` | query | enum: online, reseller_wallet, cash, staff, import | no |
| `status` | query | enum: SUCCESS, REVERSED | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/recharges?limit=20&channel=online&status=SUCCESS" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "username": "Example",
        "customerNo": "C-100245"
      },
      "plan": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example"
      },
      "siteReseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "amountPaise": 59900,
      "customerPricePaise": 59900,
      "taxPaise": 59900,
      "channel": "online",
      "status": "SUCCESS",
      "oldExpiresAt": "2026-12-18T10:30:00.000Z",
      "periodStart": "string",
      "newExpiresAt": "2026-12-18T10:30:00.000Z",
      "quantity": 0,
      "by": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example"
      },
      "invoiceId": "665f1c2a9b3e4d0012ab34cd",
      "paymentId": "665f1c2a9b3e4d0012ab34cd",
      "walletModel": "prepaid",
      "sharePercent": 0,
      "override": {
        "customerTotal": {},
        "expiresAt": {},
        "reason": "string"
      },
      "reversal": {
        "reason": "string",
        "at": "2026-12-18T10:30:00.000Z",
        "creditNoteId": "665f1c2a9b3e4d0012ab34cd"
      },
      "replayed": false,
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-18 · `POST /customers/{id}/payment-link`

Payment link for this customer (current plan, a plan or an invoice); Idempotency-Key required; expires in 7 days.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/payment-link` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `payments.link` |
| Headers | `Authorization: Bearer $BR_KEY`; `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `planId` | 24-hex id | no |
| `invoiceId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/payment-link" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"planId": "665f1c2a9b3e4d0012ab34cd", "invoiceId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "method": "razorpay",
  "amountPaise": 59900,
  "status": "created",
  "purpose": {
    "type": "recharge",
    "planId": "665f1c2a9b3e4d0012ab34cd",
    "invoiceId": "665f1c2a9b3e4d0012ab34cd"
  },
  "linkUrl": "https://bharatradius.com/...",
  "gatewayPaymentId": "string",
  "receiptNo": "string",
  "failureReason": "string",
  "rechargeId": "665f1c2a9b3e4d0012ab34cd",
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "capturedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "linkExpiresAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`; 409 `GATEWAY_ERROR`

**Do**

- Send a new `Idempotency-Key` per user tap; retry the same request with the same key.
- Show `linkExpiresAt` (7 days); an open link from the last 30 minutes is reused.
- Call with the key kept on your server.

**Don't**

- Do not create a link per screen load. Do not share the URL outside the customer's own app.
- Do not put the key in the mobile app, browser or logs.

---

### A-19 · `GET /customers/{id}/password`

Show the PPPoE password to a named support user (audited; never store it).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/password` |
| Who can call | A `staff` key. |
| Right needed | `subscribers.password.reveal` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/password" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "pppoePassword": "<redacted-in-docs>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Show it only to the signed-in support user who asked, and send their `X-Actor-Id`/`X-Actor-Name`.
- Call with the key kept on your server.

**Don't**

- Never store, cache or log the password; never put it in a URL or a ticket.
- Do not call it in bulk: more than 20 in 10 minutes alerts the ISP.
- Do not put the key in the mobile app, browser or logs.

---

### A-20 · `GET /customers/{id}/kyc`

KYC status and documents, each with a link valid a few minutes (issue and every open audited).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/kyc` |
| Who can call | A `staff` key. |
| Right needed | `kyc.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/kyc" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "status": "pending",
  "cafNo": "C-100245",
  "aadhaar": "string",
  "documents": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "kind": "string",
      "mimeType": "string",
      "sizeBytes": 1073741824,
      "maskedNumber": "string",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "url": "https://bharatradius.com/...",
      "expiresAt": "2026-12-18T10:30:00.000Z"
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Open the returned `url` links promptly (a few minutes); send actor headers.
- Call with the key kept on your server.

**Don't**

- Do not store or share the links; they are credentials. Do not request KYC for screens that do not need it.
- Do not put the key in the mobile app, browser or logs.

---

### A-21 · `GET /kyc-file`

Open a KYC file from a link issued by GET /integrations/customers/:id/kyc (every open audited).

| | |
|---|---|
| URL | `$BR_URL/kyc-file` |
| Who can call | No key: the link token is the credential. |
| Right needed | none |
| Headers | none |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `t` | query | string, len 20-2000, format ^[\w-]+\.[\w-]+$ | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/kyc-file?t=example"
```

**Output (200)**

`200` the document bytes with its own `Content-Type`; each open is audited.

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 410 `LINK_EXPIRED`

**Do**

- Fetch it from your server right after you get the link, and stream it to the user.
- Call with the key kept on your server.

**Don't**

- Do not send the key; do not log or share the URL; do not retry after 410 (ask for a new link).
- Do not put the key in the mobile app, browser or logs.

---

### A-22 · `POST /customers/{id}/kick`

Disconnect the live session (ops key + X-Actor-Id/X-Actor-Name; audited; 30 a minute per key).

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/kick` |
| Who can call | An `ops` key (a key may hold `staff,ops`). |
| Right needed | `subscribers.kick` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/kick" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- This route: 30 per minute per key (burst 30, refills 30/60 a second).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Check `snapshot.online` first, send actor headers, show the user the result.
- Call with the key kept on your server.

**Don't**

- Do not call repeatedly or as an automatic fix: 30 a minute per key, and the customer's router reconnects.
- Do not put the key in the mobile app, browser or logs.

---

### A-23 · `POST /customers/{id}/mac-reset`

Reset MAC ID: clear the MAC binding and bind to the next device that logs in (ops key + actor; audited; 30 a minute per key). Returns the customer profile.

| | |
|---|---|
| URL | `$BR_URL/customers/{id}/mac-reset` |
| Who can call | An `ops` key (a key may hold `staff,ops`). |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/customers/665f1c2a9b3e4d0012ab34cd/mac-reset" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "subscriberId": "665f1c2a9b3e4d0012ab34cd",
  "tenantId": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {
    "line1": "string",
    "line2": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001",
    "lat": 0,
    "lng": 0
  },
  "popName": "Example",
  "username": "Example",
  "connectionType": "pppoe",
  "billingType": "prepaid",
  "status": "active",
  "suspendReason": "string",
  "expired": false,
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "downloadKbps": 100000,
    "uploadKbps": 100000,
    "validityDays": 30
  },
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "staticIp": "100.64.1.10",
  "macLock": "AA:BB:CC:DD:EE:FF",
  "kyc": {
    "status": "pending",
    "cafNo": "C-100245",
    "aadhaar": "string"
  },
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- This route: 30 per minute per key (burst 30, refills 30/60 a second).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Use when the customer changes their router or device; the next login binds the new MAC.
- Call with the key kept on your server.

**Don't**

- Do not call it for static-IP customers (409). Do not loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-24 · `GET /nas/{id}/status`

Router health from RADIUS: up, likely_down (silent with customers online) or unknown.

| | |
|---|---|
| URL | `$BR_URL/nas/{id}/status` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/nas/665f1c2a9b3e4d0012ab34cd/status" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "ip": "100.64.1.10",
  "popName": "Example",
  "status": "up",
  "since": "string",
  "checkedAt": "2026-12-18T10:30:00.000Z",
  "openSessions": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-25 · `GET /incidents`

Outages (router silent with customers online), newest first.

| | |
|---|---|
| URL | `$BR_URL/incidents` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `status` | query | enum: open, resolved, all | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/incidents?limit=20&status=open" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "kind": "nas_down",
      "status": "open",
      "nas": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "ip": "100.64.1.10"
      },
      "startedAt": "2026-12-18T10:30:00.000Z",
      "detectedAt": "2026-12-18T10:30:00.000Z",
      "resolvedAt": "2026-12-18T10:30:00.000Z",
      "affectedCount": 0
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-26 · `GET /incidents/{id}`

One outage with the customers it affects.

| | |
|---|---|
| URL | `$BR_URL/incidents/{id}` |
| Who can call | A `customer` key or a `staff` key. |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/incidents/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "kind": "nas_down",
  "status": "open",
  "nas": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "ip": "100.64.1.10"
  },
  "startedAt": "2026-12-18T10:30:00.000Z",
  "detectedAt": "2026-12-18T10:30:00.000Z",
  "resolvedAt": "2026-12-18T10:30:00.000Z",
  "affectedCount": 0,
  "affectedSubscriberIds": [
    "665f1c2a9b3e4d0012ab34cd"
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### A-27 · `GET /resellers/{id}`

One reseller.

| | |
|---|---|
| URL | `$BR_URL/resellers/{id}` |
| Who can call | A `staff` key. |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/resellers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "level": 0,
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "status": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Call with the key kept on your server.

**Don't**

- Do not put the key in the mobile app, browser or logs.

---

### A-28 · `GET /resellers/{id}/subscribers`

Customers in a reseller’s branch (its own and every reseller below it); prefix search.

| | |
|---|---|
| URL | `$BR_URL/resellers/{id}/subscribers` |
| Who can call | A `staff` key. |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `q` | query | string, len 1-64 | no |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-100, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/resellers/665f1c2a9b3e4d0012ab34cd/subscribers?limit=20&q=anita" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "tenantId": "665f1c2a9b3e4d0012ab34cd",
      "customerNo": "C-100245",
      "name": "Example",
      "phone": "9876543210",
      "altPhone": "9876543210",
      "email": "user@example.in",
      "address": {
        "line1": "string",
        "line2": "string",
        "city": "string",
        "district": "string",
        "state": "string",
        "pincode": "560001",
        "lat": 0,
        "lng": 0
      },
      "popName": "Example",
      "username": "Example",
      "connectionType": "pppoe",
      "billingType": "prepaid",
      "status": "active",
      "suspendReason": "string",
      "expired": false,
      "expiresAt": "2026-12-18T10:30:00.000Z",
      "plan": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "downloadKbps": 100000,
        "uploadKbps": 100000,
        "validityDays": 30
      },
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "staticIp": "100.64.1.10",
      "macLock": "AA:BB:CC:DD:EE:FF",
      "kyc": {
        "status": "pending",
        "cafNo": "C-100245",
        "aadhaar": "string"
      },
      "activatedAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Page size `limit` 1-100 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---

### A-29 · `GET /events`

Replay: events after a cursor, oldest first (kept 7 days); same payloads as the webhooks.

| | |
|---|---|
| URL | `$BR_URL/events` |
| Who can call | A `staff` key. |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY` |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `after` | query | 24-hex id | no |
| `types` | query | string | no |
| `limit` | query | integer, 1-500, default 100 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/events?limit=20&after=665f1c2a9b3e4d0012ab34cd&types=recharge.completed,payment.captured" \
  -H "Authorization: Bearer $BR_KEY"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "type": "recharge.completed",
      "subject": {
        "type": "recharge",
        "id": "665f1c2a9b3e4d0012ab34cd"
      },
      "data": {
        "rechargeId": "665f1c2a9b3e4d0012ab34cd",
        "subscriberId": "665f1c2a9b3e4d0012ab34ce",
        "planId": "665f1c2a9b3e4d0012ab34cd",
        "channel": "online",
        "customerPricePaise": 59900,
        "taxPaise": 9137,
        "quantity": 1,
        "oldExpiresAt": "2026-12-18T18:29:59.999Z",
        "newExpiresAt": "2027-01-17T18:29:59.999Z",
        "rechargeDate": "2026-12-18"
      },
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "665f1c2a9b3e4d0012ab34cd"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Page size `limit` 1-500 (default 100).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Store the last `id` you processed and call again with `after`. Deduplicate by event `id`.
- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Call with the key kept on your server.

**Don't**

- Do not poll faster than every few seconds: use the webhook for live delivery and this only to catch up. Events older than 7 days are gone.
- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not put the key in the mobile app, browser or logs.

---


## 4. Part B: Reseller and staff app API (129 routes, PR #156)

Base path `$BR_URL/reseller/...`. Each route is the panel's own handler for a reseller: same schemas, rights, audit entries and response as the panel. With `X-Reseller-Id` the call gets the rights the panel gives when it opens that reseller's panel ("login as site"): the reseller's rights narrowed by its level and chain, scoped to its branch (its customers and those of resellers below it; never a sibling's or anything above). A suspended reseller, or one below a suspended reseller, gets 403 `RESELLER_SUSPENDED` on every call, reads included.

## 4.1 Customers

### B-001 · `GET /reseller/customers`

Find customers in the branch; one access-log row per customer returned.
*Panel equivalent: `GET /subscribers`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `q` | query | string, len 1-64 | no |
| `status` | query | enum: active, suspended, disabled, expired | no |
| `planId` | query | 24-hex id | no |
| `resellerId` | query | 24-hex id | no |
| `under` | query | 24-hex id | no |
| `expiry` | query | enum: today, tomorrow, 7d, expired-month | no |
| `kyc` | query | enum: unverified, verified | no |
| `staticIp` | query | enum: yes | no |
| `connectionType` | query | enum: pppoe, hotspot, static | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers?limit=20&q=anita&status=active" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "customerNo": "C-100245",
      "username": "Example",
      "name": "Example",
      "phone": "9876543210",
      "altPhone": "9876543210",
      "email": "user@example.in",
      "address": {},
      "gstin": "string",
      "billingType": "prepaid",
      "connectionType": "pppoe",
      "planId": "665f1c2a9b3e4d0012ab34cd",
      "expiresAt": "2026-12-18T10:30:00.000Z",
      "activatedAt": "2026-12-18T10:30:00.000Z",
      "status": "active",
      "suspendReason": "string",
      "radiusState": "blocked",
      "network": {
        "staticIp": "100.64.1.10",
        "macLock": "AA:BB:CC:DD:EE:FF",
        "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
        "simUse": 0,
        "popName": "Example"
      },
      "fupActive": false,
      "kycStatus": "string",
      "tags": [
        "string"
      ],
      "notes": "string",
      "syncStatus": "synced",
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      }
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-002 · `POST /reseller/customers`

Create a customer.
*Panel equivalent: `POST /subscribers`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `username` | string, format ^[A-Za-z0-9._@-]{3,64}$ | yes |
| `connectionType` | enum: pppoe, hotspot, static | no |
| `pppoePassword` | string, format ^[\x21-\x7e]{4,64}$ | no |
| `name` | string, len 1-120 | yes |
| `phone` | string | yes |
| `altPhone` | string | no |
| `email` | string (email), len 0-254 | no |
| `address` | object | yes |
| `address.line1` | string, len 1-200 | yes |
| `address.line2` | string, len 0-200 | no |
| `address.city` | string, len 1-80 | yes |
| `address.district` | string, len 0-80 | no |
| `address.state` | string, len 1-80 | yes |
| `address.stateCode` | string, format ^\d{2}$ | no |
| `address.pincode` | string, format ^\d{6}$ | yes |
| `address.lat` | number, -90-90 | no |
| `address.lng` | number, -180-180 | no |
| `gstin` | string, format ^\d{2}[0-9A-Z]{13}$ | no |
| `billingType` | enum: prepaid, postpaid | no |
| `planId` | 24-hex id | no |
| `expiresAt` | object | no |
| `network` | object | no |
| `network.staticIp` | string | no |
| `network.macLock` | string | no |
| `network.simUse` | integer, 1-10 | no |
| `network.popName` | string, len 0-80 | no |
| `tags` | array, default [] | no |
| `notes` | string, len 0-2000 | no |
| `resellerId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"username": "Example", "connectionType": "pppoe", "pppoePassword": "<redacted-in-docs>", "name": "Example", "phone": "9876543210", "altPhone": "9876543210", "email": "user@example.in", "address": {"line1": "string", "line2": "string", "city": "string", "district": "string", "state": "string", "stateCode": "string", "pincode": "560001", "lat": 0, "lng": 0}, "gstin": "string", "billingType": "prepaid"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-003 · `GET /reseller/customers/expiring`

Active prepaid subscribers whose validity ends within N days (default 7), soonest first.
*Panel equivalent: `GET /subscribers/expiring`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/expiring` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `days` | query | integer, 1-60, default 7 | no |
| `window` | query | enum: today, tomorrow, 7d | no |
| `limit` | query | integer, 1-100, default 10 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/expiring?limit=20&days=1&window=today" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "total": 0,
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "customerNo": "C-100245",
      "username": "Example",
      "name": "Example",
      "phone": "9876543210",
      "altPhone": "9876543210",
      "email": "user@example.in",
      "address": {},
      "gstin": "string",
      "billingType": "prepaid",
      "connectionType": "pppoe",
      "planId": "665f1c2a9b3e4d0012ab34cd",
      "expiresAt": "2026-12-18T10:30:00.000Z",
      "activatedAt": "2026-12-18T10:30:00.000Z",
      "status": "active",
      "suspendReason": "string",
      "radiusState": "blocked",
      "network": {
        "staticIp": "100.64.1.10",
        "macLock": "AA:BB:CC:DD:EE:FF",
        "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
        "simUse": 0,
        "popName": "Example"
      },
      "fupActive": false,
      "kycStatus": "string",
      "tags": [
        "string"
      ],
      "notes": "string",
      "syncStatus": "synced",
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      }
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-100 (default 10).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-004 · `GET /reseller/customers/export`

Export customers to Excel.
*Panel equivalent: `GET /subscribers/export; level-1 resellers and ISP staff only`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/export` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.export` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `status` | query | enum: active, suspended, disabled | no |
| `planId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/export?status=active&planId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -o out.bin
```

**Output (200)**

`200` file download (Excel or PDF, as the `Content-Disposition` says).

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Level-1 only; run off-peak.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not call it per page view; it is a bulk export.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-005 · `GET /reseller/customers/summary`

Status and renewal counts (IST days) with what renewing each group is worth; cached ~60 s.
*Panel equivalent: `GET /subscribers/summary`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/summary` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `resellerId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/summary?resellerId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "asOf": "string",
  "total": 0,
  "active": 0,
  "suspended": 0,
  "disabled": 0,
  "expired": 0,
  "expiredThisMonth": 0,
  "expiringToday": 0,
  "expiringTomorrow": 0,
  "expiring7d": 0,
  "unverified": 0,
  "staticIps": 0,
  "connections": {
    "pppoe": 0,
    "hotspot": 0,
    "static": 0
  },
  "renewPaise": {
    "today": 0,
    "tomorrow": 0,
    "next7d": 0,
    "expiredThisMonth": 0
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-006 · `GET /reseller/customers/{id}`

One customer.
*Panel equivalent: `GET /subscribers/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-007 · `PATCH /reseller/customers/{id}`

Edit a customer.
*Panel equivalent: `PATCH /subscribers/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `connectionType` | enum: pppoe, hotspot, static | no |
| `pppoePassword` | string, format ^[\x21-\x7e]{4,64}$ | no |
| `name` | string, len 1-120 | no |
| `phone` | string | no |
| `altPhone` | string | no |
| `email` | string (email), len 0-254 | no |
| `address` | object | no |
| `address.line1` | string, len 1-200 | yes |
| `address.line2` | string, len 0-200 | no |
| `address.city` | string, len 1-80 | yes |
| `address.district` | string, len 0-80 | no |
| `address.state` | string, len 1-80 | yes |
| `address.stateCode` | string, format ^\d{2}$ | no |
| `address.pincode` | string, format ^\d{6}$ | yes |
| `address.lat` | number, -90-90 | no |
| `address.lng` | number, -180-180 | no |
| `gstin` | string, format ^\d{2}[0-9A-Z]{13}$ | no |
| `billingType` | enum: prepaid, postpaid | no |
| `planId` | 24-hex id | no |
| `expiresAt` | object | no |
| `network` | object | no |
| `network.staticIp` | string | no |
| `network.macLock` | string | no |
| `network.simUse` | integer, 1-10 | no |
| `network.popName` | string, len 0-80 | no |
| `tags` | array | no |
| `notes` | string, len 0-2000 | no |
| `resellerId` | 24-hex id | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"connectionType": "pppoe", "pppoePassword": "<redacted-in-docs>", "name": "Example", "phone": "9876543210", "altPhone": "9876543210", "email": "user@example.in", "address": {"line1": "string", "line2": "string", "city": "string", "district": "string", "state": "string", "stateCode": "string", "pincode": "560001", "lat": 0, "lng": 0}, "gstin": "string", "billingType": "prepaid", "planId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-008 · `DELETE /reseller/customers/{id}`

Delete a customer.
*Panel equivalent: `DELETE /subscribers/:id; level-1 resellers and ISP staff only`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.delete` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X DELETE "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Level-1 only; confirm in your UI.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not delete to "reset" a customer.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-009 · `POST /reseller/customers/{id}/activate`

Lift a suspension.
*Panel equivalent: `POST /subscribers/:id/activate`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/activate` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/activate" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-010 · `GET /reseller/customers/{id}/auth-log`

Login attempts with the reject reason (default last 90 days).
*Panel equivalent: `GET /subscribers/:id/auth-log`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/auth-log` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | object | no |
| `to` | query | object | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/auth-log?limit=20&from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "at": "2026-12-18T10:30:00.000Z",
      "accepted": true,
      "reason": "string",
      "nasIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-011 · `GET /reseller/customers/{id}/caf`

Pre-filled Customer Application Form (PDF) to print and sign; assigns the CAF number once.
*Panel equivalent: `GET /subscribers/:id/caf`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/caf` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/caf" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

`200` (no JSON body declared).

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-012 · `GET /reseller/customers/{id}/coa-log`

Recent CoA / disconnect results.
*Panel equivalent: `GET /subscribers/:id/coa-log`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/coa-log` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/coa-log" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
[
  {
    "type": "coa",
    "result": "string",
    "reason": "string",
    "nasIp": "100.64.1.10",
    "errorCause": 0,
    "latencyMs": 0,
    "at": "2026-12-18T10:30:00.000Z"
  }
]
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-013 · `GET /reseller/customers/{id}/consent`

Which privacy notice version the customer accepted, when and how.
*Panel equivalent: `GET /subscribers/:id/consent`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/consent` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/consent" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "version": 0,
  "at": "2026-12-18T10:30:00.000Z",
  "via": "portal",
  "current": 0,
  "upToDate": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-014 · `POST /reseller/customers/{id}/consent`

Record consent given on the signed CAF or in person (current notice version).
*Panel equivalent: `POST /subscribers/:id/consent`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/consent` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `via` | enum: caf, staff | yes |
| `note` | string, len 0-200 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/consent" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"via": "caf", "note": "string"}'
```

**Output (200)**

```json
{
  "version": 0,
  "at": "2026-12-18T10:30:00.000Z",
  "via": "portal",
  "current": 0,
  "upToDate": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-015 · `GET /reseller/customers/{id}/device`

Customer device MAC last seen by RADIUS, and a newer login refused from another MAC.
*Panel equivalent: `GET /subscribers/:id/device`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/device` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/device" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "mac": "AA:BB:CC:DD:EE:FF",
  "seenAt": "2026-12-18T10:30:00.000Z",
  "online": false,
  "source": "session",
  "refused": {
    "mac": "AA:BB:CC:DD:EE:FF",
    "at": "2026-12-18T10:30:00.000Z",
    "reason": "string"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-016 · `POST /reseller/customers/{id}/kick`

Disconnect the live session.
*Panel equivalent: `POST /subscribers/:id/kick`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/kick` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.kick` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/kick" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-017 · `GET /reseller/customers/{id}/kyc`

KYC status and documents, no files; sensitive: limited and alerted.
*Panel equivalent: `GET /subscribers/:id/kyc`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/kyc` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/kyc" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "status": "pending",
  "cafNo": "C-100245",
  "aadhaarLast4": "string",
  "note": "string",
  "decidedAt": "2026-12-18T10:30:00.000Z",
  "documents": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "kind": "aadhaar",
      "mimeType": "string",
      "sizeBytes": 1073741824,
      "fileName": "Example",
      "maskedNumber": "string",
      "uploadedVia": "staff",
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "missing": [
    "string"
  ],
  "canView": false,
  "canUpload": false,
  "canVerify": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Open the returned `url` links promptly (a few minutes); send actor headers.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not store or share the links; they are credentials. Do not request KYC for screens that do not need it.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-018 · `POST /reseller/customers/{id}/kyc/documents`

Upload one KYC / CAF document.
*Panel equivalent: `POST /subscribers/:id/kyc/documents`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/kyc/documents` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `kyc.upload` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `kind` | query | enum: aadhaar, pan, voter_id, passport, driving_licence, photo, caf_signed, address_proof, other | yes |
| `number` | query | string, len 0-30, format ^[A-Za-z0-9 -]*$ | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/kyc/documents?kind=aadhaar&number=example" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/pdf" --data-binary @file
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "kind": "aadhaar",
  "mimeType": "string",
  "sizeBytes": 1073741824,
  "fileName": "Example",
  "maskedNumber": "string",
  "uploadedVia": "staff",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`; 413 / 415 `PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-019 · `GET /reseller/customers/{id}/kyc/documents/{docId}/file`

Open one KYC document of a customer in the branch (off when the ISP turns it off); sensitive.

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/kyc/documents/{docId}/file` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `docId` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/kyc/documents/665f1c2a9b3e4d0012ab34ce/file" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -o out.bin
```

**Output (200)**

`200` the document bytes with its own `Content-Type`; each open is audited.

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- Can be switched off per ISP: `integration-setting --reseller-kyc-files off` (then 403).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Fetch it from your server right after you get the link, and stream it to the user.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not send the key; do not log or share the URL; do not retry after 410 (ask for a new link).
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-020 · `GET /reseller/customers/{id}/live-speed`

Live download/upload of the subscriber from the router they are on.
*Panel equivalent: `GET /subscribers/:id/live-speed`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/live-speed` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/live-speed" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "online": false,
  "nasName": "Example",
  "interface": "string",
  "downloadBps": 0,
  "uploadBps": 0,
  "note": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-021 · `POST /reseller/customers/{id}/mac-reset`

Reset MAC ID.
*Panel equivalent: `POST /subscribers/:id/mac-reset`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/mac-reset` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/mac-reset" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-022 · `GET /reseller/customers/{id}/password`

Show the PPPoE password; sensitive: limited and alerted.
*Panel equivalent: `GET /subscribers/:id/password`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/password` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.password.reveal` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/password" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "pppoePassword": "<redacted-in-docs>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Show it only to the signed-in support user who asked, and send their `X-Actor-Id`/`X-Actor-Name`.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Never store, cache or log the password; never put it in a URL or a ticket.
- Do not call it in bulk: more than 20 in 10 minutes alerts the ISP.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-023 · `POST /reseller/customers/{id}/password`

Set a new PPPoE password.
*Panel equivalent: `PATCH /subscribers/:id with pppoePassword`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/password` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `pppoePassword` | string, format ^[\x21-\x7e]{4,64}$ | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/password" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"pppoePassword": "<redacted-in-docs>"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-024 · `POST /reseller/customers/{id}/portal-reset`

Portal sign-in back to the PPPoE password; signs the customer out of the portal everywhere.
*Panel equivalent: `POST /subscribers/:id/portal-reset`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/portal-reset` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/portal-reset" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-025 · `GET /reseller/customers/{id}/sessions`

Session history.
*Panel equivalent: `GET /subscribers/:id/sessions`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/sessions` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | object | no |
| `to` | query | object | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/sessions?limit=20&from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "username": "Example",
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "nasIp": "100.64.1.10",
      "nasName": "Example",
      "framedIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF",
      "startedAt": "2026-12-18T10:30:00.000Z",
      "updatedAt": "2026-12-18T10:30:00.000Z",
      "stoppedAt": "2026-12-18T10:30:00.000Z",
      "sessionSecs": 0,
      "uploadBytes": 1073741824,
      "downloadBytes": 1073741824,
      "terminateCause": "string",
      "stale": false
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-026 · `POST /reseller/customers/{id}/suspend`

Suspend a customer.
*Panel equivalent: `POST /subscribers/:id/suspend`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/suspend` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `subscribers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `reason` | string, len 1-60 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/suspend" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"reason": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "customerNo": "C-100245",
  "username": "Example",
  "name": "Example",
  "phone": "9876543210",
  "altPhone": "9876543210",
  "email": "user@example.in",
  "address": {},
  "gstin": "string",
  "billingType": "prepaid",
  "connectionType": "pppoe",
  "planId": "665f1c2a9b3e4d0012ab34cd",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "activatedAt": "2026-12-18T10:30:00.000Z",
  "status": "active",
  "suspendReason": "string",
  "radiusState": "blocked",
  "network": {
    "staticIp": "100.64.1.10",
    "macLock": "AA:BB:CC:DD:EE:FF",
    "macBindPendingSince": "AA:BB:CC:DD:EE:FF",
    "simUse": 0,
    "popName": "Example"
  },
  "fupActive": false,
  "kycStatus": "string",
  "tags": [
    "string"
  ],
  "notes": "string",
  "syncStatus": "synced",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-027 · `GET /reseller/customers/{id}/usage`

Daily data usage (IST days, default last 31) and the current data-cap cycle.
*Panel equivalent: `GET /subscribers/:id/usage`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/customers/{id}/usage` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `subscribers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | string, format ^\d{4}-\d\d-\d\d$ | no |
| `to` | query | string, format ^\d{4}-\d\d-\d\d$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/customers/665f1c2a9b3e4d0012ab34cd/usage?from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "days": [
    {
      "day": "string",
      "uploadBytes": 1073741824,
      "downloadBytes": 1073741824,
      "sessionSecs": 0
    }
  ],
  "cycle": {
    "start": "string",
    "usedBytes": 1073741824,
    "capBytes": 1073741824,
    "fupActive": false
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per customer, per route: 10/s (burst 20). Over it for 5 s in a row: 30 s cooldown. 429 `CUSTOMER_RATE_LIMITED` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS / CUSTOMER_RATE_LIMITED`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

## 4.2 Sessions, RADIUS logs and live network

### B-028 · `GET /reseller/network/live-speed`

Live network speed: monitored router ports summed (poll every 2-3 s).
*Panel equivalent: `GET /network/live-speed`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/network/live-speed` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/network/live-speed" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "at": "2026-12-18T10:30:00.000Z",
  "rxBps": 0,
  "txBps": 0,
  "routers": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "rxBps": 0,
      "txBps": 0,
      "ok": true
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-029 · `GET /reseller/radius/address-check`

What arrived from one address in 7 days (unknown router, firewall, wrong secret) and what to fix.
*Panel equivalent: `GET /radius/address-check`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/address-check` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `ip` | query | string | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/address-check?ip=100.64.1.10&tenantId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ip": "100.64.1.10",
  "registered": "mine",
  "routerName": "Example",
  "events": [
    {
      "kind": "unknown_client",
      "port": 0,
      "packets": 0,
      "firstSeen": "string",
      "lastSeen": "string"
    }
  ],
  "verdict": "string",
  "radius": {
    "host": "string",
    "authPort": 0,
    "acctPort": 0
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-030 · `GET /reseller/radius/auth-log`

Every login attempt of the ISP (search, Accept/Reject, reason, router, date range; default 24 h).
*Panel equivalent: `GET /radius/auth-log`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/auth-log` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `q` | query | string, len 1-64 | no |
| `result` | query | enum: accept, reject | no |
| `reason` | query | string, len 1-200 | no |
| `nasIp` | query | string | no |
| `from` | query | object | no |
| `to` | query | object | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/auth-log?limit=20&tenantId=665f1c2a9b3e4d0012ab34cd&q=anita" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "at": "2026-12-18T10:30:00.000Z",
      "username": "Example",
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "accepted": true,
      "reason": "string",
      "nasIp": "100.64.1.10",
      "nasName": "Example",
      "mac": "AA:BB:CC:DD:EE:FF"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-031 · `GET /reseller/radius/auth-log/summary`

Accepted / rejected counts and counts per reason for a period (default 24 h).
*Panel equivalent: `GET /radius/auth-log/summary`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/auth-log/summary` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `from` | query | object | no |
| `to` | query | object | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/auth-log/summary?tenantId=665f1c2a9b3e4d0012ab34cd&from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "accepted": 0,
  "rejected": 0,
  "reasons": [
    {
      "reason": "string",
      "accepted": true,
      "count": 0
    }
  ],
  "byHour": [
    {
      "hour": "string",
      "accepted": 0,
      "rejected": 0
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-032 · `GET /reseller/radius/auth-log/why`

Why a login was accepted or rejected: plain cause, fix, subscriber state, similar usernames.
*Panel equivalent: `GET /radius/auth-log/why`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/auth-log/why` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `id` | query | string | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/auth-log/why?id=665f1c2a9b3e4d0012ab34cd&tenantId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "entry": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "at": "2026-12-18T10:30:00.000Z",
    "username": "Example",
    "subscriberId": "665f1c2a9b3e4d0012ab34cd",
    "accepted": true,
    "reason": "string",
    "nasIp": "100.64.1.10",
    "nasName": "Example",
    "mac": "AA:BB:CC:DD:EE:FF"
  },
  "category": "accepted",
  "title": "string",
  "explanation": "string",
  "fix": "string",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "username": "Example",
    "status": "string",
    "expiresAt": "2026-12-18T10:30:00.000Z",
    "plan": "string",
    "macLock": "AA:BB:CC:DD:EE:FF"
  },
  "similar": [
    {
      "username": "Example",
      "subscriberId": "665f1c2a9b3e4d0012ab34cd"
    }
  ],
  "last24h": {
    "accepted": 0,
    "rejected": 0
  },
  "routerHint": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-033 · `GET /reseller/radius/router-problems`

Routers with RADIUS problems: wrong shared secret (seen or likely), no logins in 24 h.
*Panel equivalent: `GET /radius/router-problems`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/router-problems` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/router-problems?tenantId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "routers": [
    {
      "nasIp": "100.64.1.10",
      "name": "Example",
      "lastAuthAt": "2026-12-18T10:30:00.000Z",
      "accepted24h": 0,
      "rejected24h": 0,
      "badSecret": {
        "packets": 0,
        "lastSeen": "string"
      },
      "suspectSecret": false,
      "problem": "bad_secret"
    }
  ],
  "problems": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-034 · `GET /reseller/radius/tail`

Live RADIUS log: auth and accounting Start/Stop events since a time (poll every 2 s).
*Panel equivalent: `GET /radius/tail`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/radius/tail` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `after` | query | object | no |
| `user` | query | string, len 1-64 | no |
| `type` | query | enum: all, auth, acct | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/radius/tail?tenantId=665f1c2a9b3e4d0012ab34cd&after=2026-12-18T10:30:00.000Z&user=example" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "now": "string",
  "events": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "at": "2026-12-18T10:30:00.000Z",
      "type": "accept",
      "username": "Example",
      "nasIp": "100.64.1.10",
      "detail": "string"
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-035 · `GET /reseller/sessions/activity`

Online users over the last 24 h vs last week, and logins vs rejects per hour.
*Panel equivalent: `GET /sessions/activity`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/sessions/activity` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/sessions/activity?tenantId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "points": [
    {
      "at": "2026-12-18T10:30:00.000Z",
      "online": 0,
      "lastWeek": 0
    }
  ],
  "hours": [
    {
      "hour": "string",
      "accepted": 0,
      "rejected": 0
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-036 · `GET /reseller/sessions/live`

Customers online now.
*Panel equivalent: `GET /sessions/live`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/sessions/live` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `q` | query | string, len 1-64 | no |
| `nasIp` | query | string | no |
| `cursor` | query | string | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/sessions/live?limit=20&tenantId=665f1c2a9b3e4d0012ab34cd&q=anita" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "username": "Example",
      "subscriberId": "665f1c2a9b3e4d0012ab34cd",
      "nasIp": "100.64.1.10",
      "nasName": "Example",
      "framedIp": "100.64.1.10",
      "mac": "AA:BB:CC:DD:EE:FF",
      "startedAt": "2026-12-18T10:30:00.000Z",
      "updatedAt": "2026-12-18T10:30:00.000Z",
      "stoppedAt": "2026-12-18T10:30:00.000Z",
      "sessionSecs": 0,
      "uploadBytes": 1073741824,
      "downloadBytes": 1073741824,
      "terminateCause": "string",
      "stale": false
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-037 · `GET /reseller/sessions/lookup`

Who used an IP address at a given time.
*Panel equivalent: `GET /sessions/lookup`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/sessions/lookup` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `ip` | query | string | yes |
| `at` | query | object | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/sessions/lookup?ip=100.64.1.10&at=2026-12-18T10:30:00.000Z&tenantId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
[
  {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "username": "Example",
    "subscriberId": "665f1c2a9b3e4d0012ab34cd",
    "nasIp": "100.64.1.10",
    "nasName": "Example",
    "framedIp": "100.64.1.10",
    "mac": "AA:BB:CC:DD:EE:FF",
    "startedAt": "2026-12-18T10:30:00.000Z",
    "updatedAt": "2026-12-18T10:30:00.000Z",
    "stoppedAt": "2026-12-18T10:30:00.000Z",
    "sessionSecs": 0,
    "uploadBytes": 1073741824,
    "downloadBytes": 1073741824,
    "terminateCause": "string",
    "stale": false
  }
]
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-038 · `GET /reseller/sessions/summary`

Online count, total and per router (optionally for one reseller’s branch).
*Panel equivalent: `GET /sessions/summary`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/sessions/summary` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `resellerId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/sessions/summary?tenantId=665f1c2a9b3e4d0012ab34cd&resellerId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "online": 0,
  "onlineUsers": 0,
  "stale": 0,
  "byNas": [
    {
      "nasIp": "100.64.1.10",
      "nasName": "Example",
      "online": 0
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not assume `nasIp`, `nasName` or router `ip` exist: they are absent for customer-only keys.

---

### B-039 · `GET /reseller/sessions/traffic`

Traffic today and per day (download / upload) for the last 7, 15, 30 (default), 60 or 90 days.
*Panel equivalent: `GET /sessions/traffic`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/sessions/traffic` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `tenantId` | query | 24-hex id | no |
| `days` | query | integer, -9007199254740991-9007199254740991, default 30 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/sessions/traffic?tenantId=665f1c2a9b3e4d0012ab34cd&days=30" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "todayBytes": 1073741824,
  "days": [
    {
      "day": "string",
      "bytes": 1073741824,
      "downBytes": 1073741824,
      "upBytes": 1073741824
    }
  ],
  "operators": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "code": "R-0101",
      "downBytes": 1073741824,
      "upBytes": 1073741824,
      "days": [
        {}
      ]
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

## 4.3 Routers (NAS) and IP pools

### B-040 · `GET /reseller/ip-pools/names`

Names of active, offered IP pools on the caller’s routers (plan IP pool picker).
*Panel equivalent: `GET /ip-pools/names`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/ip-pools/names` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `plans.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/ip-pools/names" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
[
  {
    "name": "Example",
    "tag": "private",
    "routers": [
      "string"
    ]
  }
]
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-041 · `PATCH /reseller/ip-pools/{id}`

Edit an IP pool (pushed to the router when the panel may write).
*Panel equivalent: `PATCH /ip-pools/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/ip-pools/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, format ^[\w.-]{1,64}$ | no |
| `cidr` | string, len 0-18 | no |
| `netmask` | string, len 0-15 | no |
| `tag` | enum: private, public | no |
| `status` | enum: active, inactive | no |
| `provisioning` | boolean | no |
| `allIps` | boolean | no |
| `remark` | string, len 0-300 | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/ip-pools/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "cidr": "string", "netmask": "string", "tag": "private", "status": "active", "provisioning": false, "allIps": false, "remark": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "cidr": "string",
  "netmask": "string",
  "network": "string",
  "broadcast": "string",
  "first": "string",
  "last": "string",
  "total": 0,
  "ranges": "string",
  "allIps": false,
  "tag": "private",
  "status": "active",
  "provisioning": false,
  "remark": "string",
  "inUse": 0,
  "sync": {
    "state": "synced",
    "at": "2026-12-18T10:30:00.000Z",
    "message": "string"
  },
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-042 · `DELETE /reseller/ip-pools/{id}`

Delete an IP pool (also removed on the router if the panel created it there).
*Panel equivalent: `DELETE /ip-pools/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/ip-pools/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X DELETE "$BR_URL/reseller/ip-pools/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-043 · `GET /reseller/nas`

Routers.
*Panel equivalent: `GET /nas`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `q` | query | string, len 0-64 | no |
| `status` | query | enum: active, disabled | no |
| `needsSetup` | query | enum: true, false | no |
| `resellerId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas?limit=20&q=anita&status=active" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "ip": "100.64.1.10",
      "coaPort": 0,
      "routerOsVersion": "6",
      "location": {
        "popName": "Example",
        "address": "string",
        "lat": 0,
        "lng": 0
      },
      "description": "string",
      "status": "active",
      "radiusId": 0,
      "lastSeenAt": "2026-12-18T10:30:00.000Z",
      "apiEnabled": false,
      "apiHealth": {
        "ok": true,
        "at": "2026-12-18T10:30:00.000Z",
        "kind": "string"
      },
      "setupState": "none",
      "setupCompletedAt": "2026-12-18T10:30:00.000Z",
      "setupAttempt": "none",
      "setupAttemptSuperseded": false,
      "configMethod": "automatic",
      "manualVerification": "none",
      "oneClick": "none",
      "apiUnencrypted": false,
      "routerOsBuild": "string",
      "monitorPorts": [
        {}
      ],
      "owner": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "canManage": false
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-044 · `POST /reseller/nas`

Add a router.
*Panel equivalent: `POST /nas`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 1-64 | yes |
| `ip` | string | yes |
| `radiusSecret` | string | no |
| `coaPort` | integer, 1-65535, default 3799 | no |
| `routerOsVersion` | enum: 6, 7 | no |
| `location` | object | no |
| `location.popName` | string, len 0-80 | no |
| `location.address` | string, len 0-200 | no |
| `location.lat` | number, -90-90 | no |
| `location.lng` | number, -180-180 | no |
| `description` | string, len 0-500 | no |
| `vendor` | enum: mikrotik, cisco, juniper, huawei, other | no |
| `gatewayIp` | string | no |
| `resellerId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "ip": "100.64.1.10", "radiusSecret": "<redacted-in-docs>", "coaPort": 1, "routerOsVersion": "6", "location": {"popName": "Example", "address": "string", "lat": 0, "lng": 0}, "description": "string", "vendor": "mikrotik", "gatewayIp": "string", "resellerId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "ip": "100.64.1.10",
  "coaPort": 0,
  "routerOsVersion": "6",
  "location": {
    "popName": "Example",
    "address": "string",
    "lat": 0,
    "lng": 0
  },
  "description": "string",
  "status": "active",
  "radiusId": 0,
  "lastSeenAt": "2026-12-18T10:30:00.000Z",
  "apiEnabled": false,
  "apiHealth": {
    "ok": true,
    "at": "2026-12-18T10:30:00.000Z",
    "kind": "string"
  },
  "setupState": "none",
  "setupCompletedAt": "2026-12-18T10:30:00.000Z",
  "setupAttempt": "none",
  "setupAttemptSuperseded": false,
  "configMethod": "automatic",
  "manualVerification": "none",
  "oneClick": "none",
  "apiUnencrypted": false,
  "routerOsBuild": "string",
  "monitorPorts": [
    {
      "interface": "string",
      "label": "string"
    }
  ],
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "canManage": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-045 · `GET /reseller/nas/radius-target`

RADIUS host and ports routers must send to (this panel feeds that instance).
*Panel equivalent: `GET /nas/radius-target`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/radius-target` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/radius-target" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "instance": "production",
  "host": "string",
  "authPort": 0,
  "acctPort": 0,
  "apiSourceIps": [
    "string"
  ],
  "egress": {
    "ip": "100.64.1.10",
    "listed": false
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-046 · `GET /reseller/nas/{id}`

One router.
*Panel equivalent: `GET /nas/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "ip": "100.64.1.10",
  "coaPort": 0,
  "routerOsVersion": "6",
  "location": {
    "popName": "Example",
    "address": "string",
    "lat": 0,
    "lng": 0
  },
  "description": "string",
  "status": "active",
  "radiusId": 0,
  "lastSeenAt": "2026-12-18T10:30:00.000Z",
  "apiEnabled": false,
  "apiHealth": {
    "ok": true,
    "at": "2026-12-18T10:30:00.000Z",
    "kind": "string"
  },
  "setupState": "none",
  "setupCompletedAt": "2026-12-18T10:30:00.000Z",
  "setupAttempt": "none",
  "setupAttemptSuperseded": false,
  "configMethod": "automatic",
  "manualVerification": "none",
  "oneClick": "none",
  "apiUnencrypted": false,
  "routerOsBuild": "string",
  "monitorPorts": [
    {
      "interface": "string",
      "label": "string"
    }
  ],
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "canManage": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-047 · `PATCH /reseller/nas/{id}`

Edit a router.
*Panel equivalent: `PATCH /nas/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 1-64 | no |
| `ip` | string | no |
| `coaPort` | integer, 1-65535 | no |
| `routerOsVersion` | enum: 6, 7 | no |
| `location` | object | no |
| `location.popName` | string, len 0-80 | no |
| `location.address` | string, len 0-200 | no |
| `location.lat` | number, -90-90 | no |
| `location.lng` | number, -180-180 | no |
| `description` | string, len 0-500 | no |
| `vendor` | enum: mikrotik, cisco, juniper, huawei, other | no |
| `gatewayIp` | string | no |
| `status` | enum: active, disabled | no |
| `radiusSecret` | string | no |
| `rotateSecret` | boolean | no |
| `resellerId` | 24-hex id | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "ip": "100.64.1.10", "coaPort": 1, "routerOsVersion": "6", "location": {"popName": "Example", "address": "string", "lat": 0, "lng": 0}, "description": "string", "vendor": "mikrotik", "gatewayIp": "string", "status": "active", "radiusSecret": "<redacted-in-docs>"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "ip": "100.64.1.10",
  "coaPort": 0,
  "routerOsVersion": "6",
  "location": {
    "popName": "Example",
    "address": "string",
    "lat": 0,
    "lng": 0
  },
  "description": "string",
  "status": "active",
  "radiusId": 0,
  "lastSeenAt": "2026-12-18T10:30:00.000Z",
  "apiEnabled": false,
  "apiHealth": {
    "ok": true,
    "at": "2026-12-18T10:30:00.000Z",
    "kind": "string"
  },
  "setupState": "none",
  "setupCompletedAt": "2026-12-18T10:30:00.000Z",
  "setupAttempt": "none",
  "setupAttemptSuperseded": false,
  "configMethod": "automatic",
  "manualVerification": "none",
  "oneClick": "none",
  "apiUnencrypted": false,
  "routerOsBuild": "string",
  "monitorPorts": [
    {
      "interface": "string",
      "label": "string"
    }
  ],
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "canManage": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-048 · `DELETE /reseller/nas/{id}`

Remove a router.
*Panel equivalent: `DELETE /nas/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X DELETE "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-049 · `GET /reseller/nas/{id}/api`

Router API login (password never returned) and the ports shown with live graphs.
*Panel equivalent: `GET /nas/:id/api`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/api` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/api" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "enabled": false,
  "host": "string",
  "port": 0,
  "tls": false,
  "username": "Example",
  "hasPassword": false,
  "managed": false,
  "sourceIps": [
    "string"
  ],
  "monitorPorts": [
    {
      "interface": "string",
      "label": "string"
    }
  ],
  "health": {
    "ok": true,
    "at": "2026-12-18T10:30:00.000Z",
    "kind": "string",
    "step": "service",
    "message": "string",
    "tls": false,
    "pinned": false,
    "security": "string"
  },
  "openToAll": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-050 · `PUT /reseller/nas/{id}/api`

Save the router API login and monitored ports (auto: find the working port; not a RADIUS change).
*Panel equivalent: `PUT /nas/:id/api`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/api` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `enabled` | boolean | yes |
| `host` | string | no |
| `port` | integer, 1-65535, default 8728 | no |
| `tls` | boolean, default False | no |
| `auto` | boolean, default False | no |
| `username` | string, len 1-64 | yes |
| `password` | string, len 1-128 | no |
| `monitorPorts` | array, default [] | no |
| `monitorPorts[].interface` | string, format ^[\w.@<>:/ -]{1,64}$ | yes |
| `monitorPorts[].label` | string, len 0-40 | no |

**Example**

```bash
curl -sS -X PUT "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/api" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"enabled": false, "host": "string", "port": 1, "tls": false, "auto": false, "username": "Example", "password": "<redacted-in-docs>", "monitorPorts": [{"interface": "string", "label": "string"}]}'
```

**Output (200)**

```json
{
  "enabled": false,
  "host": "string",
  "port": 0,
  "tls": false,
  "username": "Example",
  "hasPassword": false,
  "managed": false,
  "sourceIps": [
    "string"
  ],
  "monitorPorts": [
    {
      "interface": "string",
      "label": "string"
    }
  ],
  "health": {
    "ok": true,
    "at": "2026-12-18T10:30:00.000Z",
    "kind": "string",
    "step": "service",
    "message": "string",
    "tls": false,
    "pinned": false,
    "security": "string"
  },
  "openToAll": false,
  "check": {
    "ok": true,
    "port": 0,
    "tls": false,
    "pinned": false,
    "step": "service",
    "message": "string",
    "attempts": [
      {
        "port": 0,
        "tls": false,
        "kind": "string",
        "message": "string"
      }
    ]
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Send the router API login from your server only.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not log or store it outside the panel store.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-051 · `GET /reseller/nas/{id}/history`

Who changed the router and how (audit log, secrets redacted), newest first.
*Panel equivalent: `GET /nas/:id/history`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/history` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/history?limit=20" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "at": "2026-12-18T10:30:00.000Z",
      "action": "string",
      "actor": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "type": "string",
        "name": "Example"
      },
      "before": {},
      "after": {}
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-052 · `GET /reseller/nas/{id}/live/info`

Router identity, version, uptime, CPU and memory (live from the router).
*Panel equivalent: `GET /nas/:id/live/info`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/live/info` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/live/info" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "identity": "string",
  "version": "string",
  "board": "string",
  "uptime": "string",
  "cpuLoadPct": 0,
  "memoryUsedPct": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-053 · `GET /reseller/nas/{id}/live/interfaces`

Router interfaces (live).
*Panel equivalent: `GET /nas/:id/live/interfaces`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/live/interfaces` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/live/interfaces" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
[
  {
    "name": "Example",
    "type": "string",
    "running": false,
    "disabled": false,
    "comment": "string"
  }
]
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-054 · `GET /reseller/nas/{id}/live/online`

PPPoE sessions the router counts (to compare with RADIUS online).
*Panel equivalent: `GET /nas/:id/live/online`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/live/online` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `sessions.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/live/online" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "pppActive": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-055 · `GET /reseller/nas/{id}/live/ping`

Ping from the router (3 packets): loss and min/avg/max latency.
*Panel equivalent: `GET /nas/:id/live/ping`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/live/ping` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `address` | query | string, default 8.8.8.8 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/live/ping?address=8.8.8.8" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "address": "string",
  "sent": 0,
  "received": 0,
  "lossPct": 0,
  "minMs": 0,
  "avgMs": 0,
  "maxMs": 0,
  "lastMs": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-056 · `GET /reseller/nas/{id}/live/traffic`

RX/TX bits per second now for up to 12 interfaces (poll every 2 s).
*Panel equivalent: `GET /nas/:id/live/traffic`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/live/traffic` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `interfaces` | query | string | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/live/traffic?interfaces=example" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "at": "2026-12-18T10:30:00.000Z",
  "interfaces": [
    {
      "name": "Example",
      "rxBps": 0,
      "txBps": 0
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-057 · `GET /reseller/nas/{id}/pools`

IP pools of a router, with live usage and whether the panel can push them.
*Panel equivalent: `GET /nas/:id/pools`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/pools` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/pools" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "cidr": "string",
      "netmask": "string",
      "network": "string",
      "broadcast": "string",
      "first": "string",
      "last": "string",
      "total": 0,
      "ranges": "string",
      "allIps": false,
      "tag": "private",
      "status": "active",
      "provisioning": false,
      "remark": "string",
      "inUse": 0,
      "sync": {
        "state": "synced",
        "at": "2026-12-18T10:30:00.000Z",
        "message": "string"
      },
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "canPush": false,
  "pushProblem": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-058 · `POST /reseller/nas/{id}/pools`

Add an IP pool to a router (created on the router when the panel may write).
*Panel equivalent: `POST /nas/:id/pools`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/pools` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, format ^[\w.-]{1,64}$ | yes |
| `cidr` | string, len 0-18 | yes |
| `netmask` | string, len 0-15 | no |
| `tag` | enum: private, public | no |
| `status` | enum: active, inactive | no |
| `provisioning` | boolean, default True | no |
| `allIps` | boolean, default False | no |
| `remark` | string, len 0-300 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/pools" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "cidr": "string", "netmask": "string", "tag": "private", "status": "active", "provisioning": true, "allIps": false, "remark": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "cidr": "string",
  "netmask": "string",
  "network": "string",
  "broadcast": "string",
  "first": "string",
  "last": "string",
  "total": 0,
  "ranges": "string",
  "allIps": false,
  "tag": "private",
  "status": "active",
  "provisioning": false,
  "remark": "string",
  "inUse": 0,
  "sync": {
    "state": "synced",
    "at": "2026-12-18T10:30:00.000Z",
    "message": "string"
  },
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-059 · `GET /reseller/nas/{id}/pools/script`

RouterOS commands that create the router’s active IP pools (paste into its terminal).
*Panel equivalent: `GET /nas/:id/pools/script`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/pools/script` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/pools/script" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

`200 text/plain`: RouterOS commands to paste into the router terminal.

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-060 · `POST /reseller/nas/{id}/pools/sync`

Push every active IP pool of a router to it again.
*Panel equivalent: `POST /nas/:id/pools/sync`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/pools/sync` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/pools/sync" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "cidr": "string",
      "netmask": "string",
      "network": "string",
      "broadcast": "string",
      "first": "string",
      "last": "string",
      "total": 0,
      "ranges": "string",
      "allIps": false,
      "tag": "private",
      "status": "active",
      "provisioning": false,
      "remark": "string",
      "inUse": 0,
      "sync": {
        "state": "synced",
        "at": "2026-12-18T10:30:00.000Z",
        "message": "string"
      },
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "canPush": false,
  "pushProblem": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-061 · `GET /reseller/nas/{id}/secret`

Router RADIUS secret and API password; off when the ISP turns it off; sensitive.
*Panel equivalent: `GET /nas/:id/secret`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/secret` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/secret" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "radiusSecret": "<redacted-in-docs>",
  "apiPassword": "<redacted-in-docs>",
  "fallbackSecret": "<redacted-in-docs>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- Can be switched off per ISP: `integration-setting --reseller-nas-secret off` (then 403).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Show it only to the signed-in reseller user; send actor headers.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Never store or log the RADIUS secret. Do not call it for every router in a loop (bulk alert). The ISP can switch this route off.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-062 · `POST /reseller/nas/{id}/setup`

One-line router install: single-use link (15 min) to a setup script with every value filled in.
*Panel equivalent: `POST /nas/:id/setup`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `hotspotProfiles` | array | no |
| `dhcpServers` | array | no |
| `strictExpired` | boolean | no |
| `createApiUser` | boolean | no |
| `apiTls` | boolean | no |
| `allowPlainApi` | boolean | no |
| `restrictApiService` | boolean | no |
| `managePools` | boolean | no |
| `fallback` | object | no |
| `fallback.ip` | string (ipv4) | yes |
| `fallback.secret` | string | no |
| `fallback.authPort` | integer, 1-65535, default 1812 | no |
| `fallback.acctPort` | integer, 1-65535, default 1813 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"hotspotProfiles": ["string"], "dhcpServers": ["string"], "strictExpired": false, "createApiUser": false, "apiTls": false, "allowPlainApi": false, "restrictApiService": false, "managePools": false, "fallback": {"ip": "100.64.1.10", "secret": "<redacted-in-docs>", "authPort": 1, "acctPort": 1}}'
```

**Output (200)**

```json
{
  "command": "string",
  "scriptUrl": "https://bharatradius.com/...",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "script": "string",
  "fileName": "Example",
  "importCommand": "string",
  "cleanupCommand": "string",
  "warnings": [
    "string"
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-063 · `POST /reseller/nas/{id}/setup/cancel`

Cancel the current (obsolete) automatic setup attempt: its link and automatic verification stop; its history is kept.
*Panel equivalent: `POST /nas/:id/setup/cancel`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/cancel` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/cancel" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "attempt": "cancelled"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-064 · `POST /reseller/nas/{id}/setup/guided`

RouterOS v6 guided setup: step-by-step commands (preflight, RADIUS, PPP AAA, CoA, firewall, API group / user / service, readback) to paste on the router; no download, no trusted CA needed. Verify with manual verification.
*Panel equivalent: `POST /nas/:id/setup/guided`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/guided` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `allowPlainApi` | boolean | no |
| `restrictApiService` | boolean | no |
| `apiPort` | integer, 1-65535 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/guided" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"allowPlainApi": false, "restrictApiService": false, "apiPort": 1}'
```

**Output (200)**

```json
{
  "steps": [
    {
      "key": "string",
      "title": "string",
      "detail": "string",
      "readOnly": false,
      "command": "string"
    }
  ],
  "login": {
    "username": "Example",
    "port": 0,
    "tls": false
  },
  "warnings": [
    "string"
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-065 · `POST /reseller/nas/{id}/setup/manual-verify`

Verify manual configuration: read-only check of a router configured by hand over the saved API login, then a test CoA (no setup attempt needed; changes nothing on the router).
*Panel equivalent: `POST /nas/:id/setup/manual-verify`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/manual-verify` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/manual-verify" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "source": "admin",
  "state": "checking",
  "method": "automatic",
  "message": "string",
  "requestedAt": "2026-12-18T10:30:00.000Z",
  "finishedAt": "2026-12-18T10:30:00.000Z",
  "lastVerifiedAt": "2026-12-18T10:30:00.000Z",
  "checks": [
    {
      "key": "string",
      "label": "string",
      "state": "ok",
      "detail": "string"
    }
  ],
  "connection": {
    "port": 0,
    "tls": false,
    "security": "string"
  },
  "routerOs": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-066 · `POST /reseller/nas/{id}/setup/push`

One-click setup: the panel logs in once with the engineer’s RouterOS API user (encrypted first; never stored, logged or returned), configures RADIUS, PPP AAA and CoA and its own read-only user, then verifies.
*Panel equivalent: `POST /nas/:id/setup/push`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/push` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `username` | string, len 1-64 | yes |
| `password` | string, len 1-128 | yes |
| `port` | integer, 1-65535 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/push" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"username": "Example", "password": "<redacted-in-docs>", "port": 1}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "state": "configured",
  "at": "2026-12-18T10:30:00.000Z",
  "username": "Example",
  "routerOs": "string",
  "transport": {
    "port": 0,
    "tls": false,
    "security": "string"
  },
  "tlsTried": {
    "port": 0,
    "kind": "string"
  },
  "plainUsed": false,
  "attempts": [
    {
      "port": 0,
      "tls": false,
      "kind": "string"
    }
  ],
  "steps": [
    {
      "key": "string",
      "changed": false,
      "note": "string"
    }
  ],
  "failedStep": "string",
  "message": "string",
  "warnings": [
    "string"
  ],
  "confirm": {
    "state": "scheduled",
    "at": "2026-12-18T10:30:00.000Z",
    "message": "string"
  },
  "outcome": "none",
  "operational": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Send the router login only over HTTPS from your server; one attempt, then show the result.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not log the request body (it carries the router password). Do not retry blindly: failed logins lock the router attempt counter.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-067 · `GET /reseller/nas/{id}/setup/remove-script`

Script that removes everything the setup added (paste into the router terminal).
*Panel equivalent: `GET /nas/:id/setup/remove-script`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/remove-script` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/remove-script" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "script": "string"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-068 · `GET /reseller/nas/{id}/setup/status`

Setup checklist (read-only, stored results): script ran, Radius hears the router, API, CoA; what the router has.
*Panel equivalent: `GET /nas/:id/setup/status`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/status` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `nas.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/status" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "steps": [
    {
      "key": "registered",
      "state": "ok",
      "label": "string",
      "detail": "string"
    }
  ],
  "warnings": [
    "string"
  ],
  "done": false,
  "configured": false,
  "waiting": false,
  "completedAt": "2026-12-18T10:30:00.000Z",
  "attempt": {
    "state": "issued",
    "superseded": false,
    "cancelledAt": "2026-12-18T10:30:00.000Z",
    "link": "unused",
    "issuedAt": "2026-12-18T10:30:00.000Z",
    "linkExpiresAt": "2026-12-18T10:30:00.000Z",
    "attemptExpiresAt": "2026-12-18T10:30:00.000Z",
    "fetchedAt": "2026-12-18T10:30:00.000Z",
    "reportedAt": "2026-12-18T10:30:00.000Z",
    "errors": [
      "string"
    ],
    "configCheck": {
      "at": "2026-12-18T10:30:00.000Z",
      "ok": true,
      "mismatches": [
        "string"
      ]
    },
    "verification": {
      "state": "scheduled",
      "tries": 0,
      "nextAt": "2026-12-18T10:30:00.000Z",
      "message": "string"
    }
  },
  "method": "automatic",
  "routerOsVersion": "6",
  "guided": {
    "generatedAt": "2026-12-18T10:30:00.000Z",
    "loginPending": false,
    "adoptedAt": "2026-12-18T10:30:00.000Z"
  },
  "manual": {
    "source": "admin",
    "state": "checking",
    "method": "automatic",
    "message": "string",
  ... (trimmed; full shape in apps/web/openapi.json)
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-069 · `POST /reseller/nas/{id}/setup/verify`

Re-test the router: API login (saves a working port, never enables or downgrades) and a test CoA from the workers.
*Panel equivalent: `POST /nas/:id/setup/verify`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/nas/{id}/setup/verify` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/nas/665f1c2a9b3e4d0012ab34cd/setup/verify" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "api": {
    "ok": true,
    "message": "string",
    "step": "service",
    "saved": false,
    "promoted": false
  },
  "apiSkipped": "string",
  "ran": false,
  "config": {
    "ok": true,
    "mismatches": [
      "string"
    ],
    "unreadable": [
      "string"
    ]
  },
  "confirmed": false,
  "coaProbe": "queued"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 502 `ROUTER_UNAVAILABLE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

## 4.4 Plans

### B-070 · `GET /reseller/plans`

Plans.
*Panel equivalent: `GET /plans`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `plans.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `status` | query | enum: active, archived | no |
| `q` | query | string, len 0-64 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/plans?limit=20&status=active&q=anita" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "name": "Example",
      "description": "string",
      "downloadKbps": 100000,
      "uploadKbps": 100000,
      "burst": {
        "downloadKbps": 100000,
        "uploadKbps": 100000,
        "thresholdDownloadKbps": 100000,
        "thresholdUploadKbps": 100000,
        "timeSecs": 1
      },
      "rateLimit": "string",
      "dataCapBytes": 1073741824,
      "fup": {
        "downloadKbps": 100000,
        "uploadKbps": 100000
      },
      "fupRate": "string",
      "fupCycle": "billing_cycle",
      "validityDays": 30,
      "ipPool": "string",
      "simUse": 0,
      "billingTypes": [
        "prepaid"
      ],
      "pricePaise": 59900,
      "gstRatePercent": 0,
      "hsnSac": "string",
      "extraAttributes": [
        {}
      ],
      "status": "active",
      "radiusId": 0,
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-071 · `POST /reseller/plans`

Create a plan.
*Panel equivalent: `POST /plans`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `plans.write` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `downloadKbps` | integer, 8-100000000 | yes |
| `uploadKbps` | integer, 8-100000000 | yes |
| `name` | string, len 1-64 | yes |
| `description` | string, len 0-500 | no |
| `burst` | object | no |
| `burst.downloadKbps` | integer, 8-100000000 | yes |
| `burst.uploadKbps` | integer, 8-100000000 | yes |
| `burst.thresholdDownloadKbps` | integer, 8-100000000 | yes |
| `burst.thresholdUploadKbps` | integer, 8-100000000 | yes |
| `burst.timeSecs` | integer, 1-3600 | yes |
| `dataCapBytes` | integer, 1000000-9007199254740991 | no |
| `fup` | object | no |
| `fup.downloadKbps` | integer, 8-100000000 | yes |
| `fup.uploadKbps` | integer, 8-100000000 | yes |
| `fupCycle` | enum: billing_cycle, calendar_month | no |
| `validityDays` | integer, 1-3660, default 30 | no |
| `ipPool` | string, format ^[\w.-]{1,64}$ | no |
| `simUse` | integer, 1-10, default 1 | no |
| `billingTypes` | array, default ['prepaid'] | no |
| `pricePaise` | integer, 0-2000000000 | yes |
| `gstRatePercent` | number | no |
| `hsnSac` | string, default 998422, format ^\d{4,8}$ | no |
| `extraAttributes` | array, default [] | no |
| `extraAttributes[].attribute` | string, format ^[A-Za-z][A-Za-z0-9-]{1,63}$ | yes |
| `extraAttributes[].op` | enum: :=, =, += | no |
| `extraAttributes[].value` | string, len 1-253 | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/plans" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"downloadKbps": 100000, "uploadKbps": 100000, "name": "Example", "description": "string", "burst": {"downloadKbps": 100000, "uploadKbps": 100000, "thresholdDownloadKbps": 100000, "thresholdUploadKbps": 100000, "timeSecs": 1}, "dataCapBytes": 1073741824, "fup": {"downloadKbps": 100000, "uploadKbps": 100000}, "fupCycle": "billing_cycle", "validityDays": 30, "ipPool": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "name": "Example",
  "description": "string",
  "downloadKbps": 100000,
  "uploadKbps": 100000,
  "burst": {
    "downloadKbps": 100000,
    "uploadKbps": 100000,
    "thresholdDownloadKbps": 100000,
    "thresholdUploadKbps": 100000,
    "timeSecs": 1
  },
  "rateLimit": "string",
  "dataCapBytes": 1073741824,
  "fup": {
    "downloadKbps": 100000,
    "uploadKbps": 100000
  },
  "fupRate": "string",
  "fupCycle": "billing_cycle",
  "validityDays": 30,
  "ipPool": "string",
  "simUse": 0,
  "billingTypes": [
    "prepaid"
  ],
  "pricePaise": 59900,
  "gstRatePercent": 0,
  "hsnSac": "string",
  "extraAttributes": [
    {
      "attribute": "string",
      "op": "string",
      "value": "string"
    }
  ],
  "status": "active",
  "radiusId": 0,
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-072 · `POST /reseller/plans/import`

Import plans from Excel (dryRun=true checks only; existing names are skipped unless updateExisting; invalid rows reject the file unless skipInvalid).
*Panel equivalent: `POST /plans/import`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans/import` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `plans.write` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `dryRun` | query | enum: true, false | no |
| `updateExisting` | query | enum: true, false | no |
| `skipInvalid` | query | enum: true, false | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/plans/import?dryRun=true&updateExisting=true&skipInvalid=true" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" --data-binary @file
```

**Output (200)**

```json
{
  "fileName": "Example",
  "status": "validated",
  "counts": {
    "read": 0,
    "create": 0,
    "update": 0,
    "unchanged": 0,
    "skip": 0,
    "invalid": 0,
    "created": 0,
    "updated": 0,
    "failed": 0
  },
  "rows": [
    {
      "row": 0,
      "name": "Example",
      "action": "create",
      "changes": [
        "string"
      ],
      "result": "created"
    }
  ],
  "errors": [
    {
      "row": 0,
      "column": "string",
      "message": "string"
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 413 / 415 `PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE`

**Do**

- Run with `dryRun=true` first and show the result.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not import without a dry run.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-073 · `GET /reseller/plans/import/template`

Excel template for plans, with column help.
*Panel equivalent: `GET /plans/import/template`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans/import/template` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `plans.write` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/plans/import/template" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

`200` file download (Excel or PDF, as the `Content-Disposition` says).

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-074 · `GET /reseller/plans/{id}`

One plan.
*Panel equivalent: `GET /plans/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans/{id}` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `plans.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/plans/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "name": "Example",
  "description": "string",
  "downloadKbps": 100000,
  "uploadKbps": 100000,
  "burst": {
    "downloadKbps": 100000,
    "uploadKbps": 100000,
    "thresholdDownloadKbps": 100000,
    "thresholdUploadKbps": 100000,
    "timeSecs": 1
  },
  "rateLimit": "string",
  "dataCapBytes": 1073741824,
  "fup": {
    "downloadKbps": 100000,
    "uploadKbps": 100000
  },
  "fupRate": "string",
  "fupCycle": "billing_cycle",
  "validityDays": 30,
  "ipPool": "string",
  "simUse": 0,
  "billingTypes": [
    "prepaid"
  ],
  "pricePaise": 59900,
  "gstRatePercent": 0,
  "hsnSac": "string",
  "extraAttributes": [
    {
      "attribute": "string",
      "op": "string",
      "value": "string"
    }
  ],
  "status": "active",
  "radiusId": 0,
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-075 · `PATCH /reseller/plans/{id}`

Edit or archive a plan (online users on it get the new speed by CoA).
*Panel equivalent: `PATCH /plans/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/plans/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `plans.write` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 1-64 | no |
| `description` | string, len 0-500 | no |
| `downloadKbps` | integer, 8-100000000 | no |
| `uploadKbps` | integer, 8-100000000 | no |
| `burst` | object | no |
| `burst.downloadKbps` | integer, 8-100000000 | yes |
| `burst.uploadKbps` | integer, 8-100000000 | yes |
| `burst.thresholdDownloadKbps` | integer, 8-100000000 | yes |
| `burst.thresholdUploadKbps` | integer, 8-100000000 | yes |
| `burst.timeSecs` | integer, 1-3600 | yes |
| `dataCapBytes` | integer, 1000000-9007199254740991 | no |
| `fup` | object | no |
| `fup.downloadKbps` | integer, 8-100000000 | yes |
| `fup.uploadKbps` | integer, 8-100000000 | yes |
| `fupCycle` | enum: billing_cycle, calendar_month | no |
| `validityDays` | integer, 1-3660 | no |
| `ipPool` | string, format ^[\w.-]{1,64}$ | no |
| `simUse` | integer, 1-10 | no |
| `billingTypes` | array | no |
| `pricePaise` | integer, 0-2000000000 | no |
| `gstRatePercent` | number | no |
| `hsnSac` | string, format ^\d{4,8}$ | no |
| `extraAttributes` | array | no |
| `extraAttributes[].attribute` | string, format ^[A-Za-z][A-Za-z0-9-]{1,63}$ | yes |
| `extraAttributes[].op` | enum: :=, =, += | no |
| `extraAttributes[].value` | string, len 1-253 | yes |
| `status` | enum: active, archived | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/plans/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "description": "string", "downloadKbps": 100000, "uploadKbps": 100000, "burst": {"downloadKbps": 100000, "uploadKbps": 100000, "thresholdDownloadKbps": 100000, "thresholdUploadKbps": 100000, "timeSecs": 1}, "dataCapBytes": 1073741824, "fup": {"downloadKbps": 100000, "uploadKbps": 100000}, "fupCycle": "billing_cycle", "validityDays": 30, "ipPool": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "name": "Example",
  "description": "string",
  "downloadKbps": 100000,
  "uploadKbps": 100000,
  "burst": {
    "downloadKbps": 100000,
    "uploadKbps": 100000,
    "thresholdDownloadKbps": 100000,
    "thresholdUploadKbps": 100000,
    "timeSecs": 1
  },
  "rateLimit": "string",
  "dataCapBytes": 1073741824,
  "fup": {
    "downloadKbps": 100000,
    "uploadKbps": 100000
  },
  "fupRate": "string",
  "fupCycle": "billing_cycle",
  "validityDays": 30,
  "ipPool": "string",
  "simUse": 0,
  "billingTypes": [
    "prepaid"
  ],
  "pricePaise": 59900,
  "gstRatePercent": 0,
  "hsnSac": "string",
  "extraAttributes": [
    {
      "attribute": "string",
      "op": "string",
      "value": "string"
    }
  ],
  "status": "active",
  "radiusId": 0,
  "updatedAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

## 4.5 Resellers and branding

### B-076 · `GET /reseller/resellers`

The reseller and its branch.
*Panel equivalent: `GET /resellers`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `parentId` | query | 24-hex id | no |
| `status` | query | enum: active, suspended | no |
| `q` | query | string, len 1-64 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers?limit=20&parentId=665f1c2a9b3e4d0012ab34cd&status=active" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example",
      "ownerName": "Example",
      "phone": "9876543210",
      "email": "user@example.in",
      "gstin": "string",
      "address": {
        "line1": "string",
        "city": "string",
        "district": "string",
        "state": "string",
        "pincode": "560001"
      },
      "parentId": "665f1c2a9b3e4d0012ab34cd",
      "level": 0,
      "creditLimitPaise": 59900,
      "canCreateSubResellers": false,
      "importEnabled": false,
      "status": "active",
      "suspendReason": "string",
      "blockedBy": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "counts": {
        "subResellers": 0,
        "directCustomers": 0,
        "totalCustomers": 0
      },
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-077 · `POST /reseller/resellers`

Add a sub-reseller.
*Panel equivalent: `POST /resellers`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `parentId` | 24-hex id | no |
| `name` | string, len 1-120 | yes |
| `ownerName` | string, len 1-120 | yes |
| `phone` | string | no |
| `email` | string (email), len 0-254 | no |
| `gstin` | string, format ^\d{2}[0-9A-Z]{13}$ | no |
| `address` | object | no |
| `address.line1` | string, len 1-200 | no |
| `address.city` | string, len 1-80 | no |
| `address.district` | string, len 0-80 | no |
| `address.state` | string, len 1-80 | no |
| `address.pincode` | string, format ^\d{6}$ | no |
| `creditLimitPaise` | integer, 0-2000000000, default 0 | no |
| `canCreateSubResellers` | boolean, default True | no |
| `permissions` | array | no |
| `owner` | object | no |
| `owner.email` | string (email), len 0-254 | no |
| `owner.phone` | string | no |
| `owner.password` | string, len 10-128 | yes |
| `owner.roleId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/resellers" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"parentId": "665f1c2a9b3e4d0012ab34cd", "name": "Example", "ownerName": "Example", "phone": "9876543210", "email": "user@example.in", "gstin": "string", "address": {"line1": "string", "city": "string", "district": "string", "state": "string", "pincode": "560001"}, "creditLimitPaise": 59900, "canCreateSubResellers": true, "permissions": ["subscribers.read"]}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false,
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "tenantId": "665f1c2a9b3e4d0012ab34cd",
    "type": "superadmin",
    "resellerId": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "email": "user@example.in",
  ... (trimmed; full shape in apps/web/openapi.json)
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-078 · `GET /reseller/resellers/{id}`

One reseller with counts.
*Panel equivalent: `GET /resellers/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-079 · `PATCH /reseller/resellers/{id}`

Edit a sub-reseller.
*Panel equivalent: `PATCH /resellers/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 1-120 | no |
| `ownerName` | string, len 1-120 | no |
| `phone` | string | no |
| `email` | string (email), len 0-254 | no |
| `gstin` | string, format ^\d{2}[0-9A-Z]{13}$ | no |
| `address` | object | no |
| `address.line1` | string, len 1-200 | no |
| `address.city` | string, len 1-80 | no |
| `address.district` | string, len 0-80 | no |
| `address.state` | string, len 1-80 | no |
| `address.pincode` | string, format ^\d{6}$ | no |
| `creditLimitPaise` | integer, 0-2000000000 | no |
| `canCreateSubResellers` | boolean | no |
| `permissions` | array | no |
| `importEnabled` | boolean | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "ownerName": "Example", "phone": "9876543210", "email": "user@example.in", "gstin": "string", "address": {"line1": "string", "city": "string", "district": "string", "state": "string", "pincode": "560001"}, "creditLimitPaise": 59900, "canCreateSubResellers": false, "permissions": ["subscribers.read"], "importEnabled": false}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-080 · `DELETE /reseller/resellers/{id}`

Delete an empty reseller (no sub-resellers or customers); its sign-ins are disabled.
*Panel equivalent: `DELETE /resellers/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X DELETE "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "ok": true
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Level-1 rules apply; confirm twice in your UI.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not automate it.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-081 · `POST /reseller/resellers/{id}/activate`

Lift a suspension.
*Panel equivalent: `POST /resellers/:id/activate`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/activate` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/activate" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-082 · `GET /reseller/resellers/{id}/activity`

What the reseller and the resellers below it did, newest first (from the audit log).
*Panel equivalent: `GET /resellers/:id/activity`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/activity` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/activity?limit=20" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "at": "2026-12-18T10:30:00.000Z",
      "actor": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example"
      },
      "action": "string",
      "entity": {
        "type": "string",
        "id": "665f1c2a9b3e4d0012ab34cd",
        "label": "string"
      }
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-083 · `GET /reseller/resellers/{id}/branding`

Name and logo of a reseller.
*Panel equivalent: `GET /resellers/:id/branding`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/branding` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/branding" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "name": "Example",
  "logoUrl": "https://bharatradius.com/...",
  "effective": {
    "name": "Example",
    "logoUrl": "https://bharatradius.com/...",
    "fromResellerId": "665f1c2a9b3e4d0012ab34cd"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-084 · `PUT /reseller/resellers/{id}/branding`

Set the name shown for a reseller.
*Panel equivalent: `PUT /resellers/:id/branding`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/branding` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `branding.manage` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 0-60 | yes |

**Example**

```bash
curl -sS -X PUT "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/branding" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example"}'
```

**Output (200)**

```json
{
  "name": "Example",
  "logoUrl": "https://bharatradius.com/...",
  "effective": {
    "name": "Example",
    "logoUrl": "https://bharatradius.com/...",
    "fromResellerId": "665f1c2a9b3e4d0012ab34cd"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-085 · `PUT /reseller/resellers/{id}/branding/logo`

Upload this reseller’s logo.
*Panel equivalent: `PUT /resellers/:id/branding/logo`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/branding/logo` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `branding.manage` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X PUT "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/branding/logo" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: image/png" --data-binary @file
```

**Output (200)**

```json
{
  "name": "Example",
  "logoUrl": "https://bharatradius.com/...",
  "effective": {
    "name": "Example",
    "logoUrl": "https://bharatradius.com/...",
    "fromResellerId": "665f1c2a9b3e4d0012ab34cd"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`; 413 / 415 `PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-086 · `DELETE /reseller/resellers/{id}/branding/logo`

Remove this reseller’s logo.
*Panel equivalent: `DELETE /resellers/:id/branding/logo`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/branding/logo` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `branding.manage` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X DELETE "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/branding/logo" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "name": "Example",
  "logoUrl": "https://bharatradius.com/...",
  "effective": {
    "name": "Example",
    "logoUrl": "https://bharatradius.com/...",
    "fromResellerId": "665f1c2a9b3e4d0012ab34cd"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-087 · `POST /reseller/resellers/{id}/move`

Move a reseller and its whole branch under another parent (null = top level).
*Panel equivalent: `POST /resellers/:id/move`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/move` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `parentId` | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/move" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"parentId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Confirm the new parent with the user.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not move resellers in bulk.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-088 · `GET /reseller/resellers/{id}/rates`

Per-plan wallet price, customer price and sell-ability of a reseller.
*Panel equivalent: `GET /resellers/:id/rates`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/rates` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `resellers.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/rates" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "canSetWalletPrices": false,
  "canSetCustomerPrices": false,
  "walletModel": "prepaid",
  "sharePercent": 0,
  "items": [
    {
      "planId": "665f1c2a9b3e4d0012ab34cd",
      "planName": "Example",
      "planPricePaise": 59900,
      "gstRatePercent": 0,
      "walletPricePaise": 59900,
      "customerPricePaise": 59900,
      "active": true,
      "custom": false
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-089 · `PUT /reseller/resellers/{id}/rates`

Set rates: wallet price / sell-ability (parent or staff), customer price (the reseller or staff).
*Panel equivalent: `PUT /resellers/:id/rates`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/rates` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `rates` | array, default [] | no |
| `rates[].planId` | 24-hex id | yes |
| `rates[].walletPricePaise` | integer, 0-10000000000 | no |
| `rates[].customerPricePaise` | integer, 0-10000000000 | no |
| `rates[].active` | boolean | no |
| `model` | object | no |
| `model.walletModel` | string | yes |

**Example**

```bash
curl -sS -X PUT "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/rates" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"rates": [{"planId": "665f1c2a9b3e4d0012ab34cd", "walletPricePaise": 59900, "customerPricePaise": 59900, "active": true}], "model": {"walletModel": "prepaid"}}'
```

**Output (200)**

```json
{
  "canSetWalletPrices": false,
  "canSetCustomerPrices": false,
  "walletModel": "prepaid",
  "sharePercent": 0,
  "items": [
    {
      "planId": "665f1c2a9b3e4d0012ab34cd",
      "planName": "Example",
      "planPricePaise": 59900,
      "gstRatePercent": 0,
      "walletPricePaise": 59900,
      "customerPricePaise": 59900,
      "active": true,
      "custom": false
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-090 · `GET /reseller/resellers/{id}/router-enroll`

Reseller “Auto-add routers”: on/off and the self-register command.
*Panel equivalent: `GET /resellers/:id/router-enroll`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/router-enroll` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read, sensitive, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/router-enroll" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "enabled": false,
  "command": "string",
  "enabledAt": "2026-12-18T10:30:00.000Z",
  "routersAdded": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Sensitive: 30 a minute and 300 an hour per key; more than 20 in 10 minutes raises the bulk-access alert. Every call is audited with the app user.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-091 · `PUT /reseller/resellers/{id}/router-enroll`

Turn “Auto-add routers” on (renew: new command, the old one stops working) or off.
*Panel equivalent: `PUT /resellers/:id/router-enroll`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/router-enroll` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `nas.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `enabled` | boolean | yes |
| `renew` | boolean | no |

**Example**

```bash
curl -sS -X PUT "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/router-enroll" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"enabled": false, "renew": true}'
```

**Output (200)**

```json
{
  "enabled": false,
  "command": "string",
  "enabledAt": "2026-12-18T10:30:00.000Z",
  "routersAdded": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).
- Treat a timeout as unknown: read the record again before repeating the change.

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not retry a change blindly after a 5xx or timeout.

---

### B-092 · `POST /reseller/resellers/{id}/suspend`

Suspend: the branch cannot sign in or recharge; customers stay online.
*Panel equivalent: `POST /resellers/:id/suspend`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/resellers/{id}/suspend` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `resellers.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `reason` | string, len 1-60 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/resellers/665f1c2a9b3e4d0012ab34cd/suspend" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"reason": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "code": "R-0101",
  "name": "Example",
  "ownerName": "Example",
  "phone": "9876543210",
  "email": "user@example.in",
  "gstin": "string",
  "address": {
    "line1": "string",
    "city": "string",
    "district": "string",
    "state": "string",
    "pincode": "560001"
  },
  "parentId": "665f1c2a9b3e4d0012ab34cd",
  "level": 0,
  "creditLimitPaise": 59900,
  "canCreateSubResellers": false,
  "importEnabled": false,
  "status": "active",
  "suspendReason": "string",
  "blockedBy": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "counts": {
    "subResellers": 0,
    "directCustomers": 0,
    "totalCustomers": 0
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "path": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    }
  ],
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "permissions": [
    "string"
  ],
  "grantablePermissions": [
    "string"
  ],
  "permissionsSet": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Confirm with the user.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not suspend as a way to limit a key.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

## 4.6 Panel users and roles

### B-093 · `GET /reseller/roles`

Built-in and custom roles.
*Panel equivalent: `GET /roles`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/roles` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `users.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/roles" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
[
  {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "tenantId": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "scope": "tenant",
    "permissions": [
      "string"
    ],
    "builtIn": false,
    "requireMfa": false
  }
]
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-094 · `GET /reseller/users`

List staff accounts.
*Panel equivalent: `GET /users`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/users` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `users.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `q` | query | string, len 1-60 | no |
| `status` | query | enum: active, locked, disabled | no |
| `resellerId` | query | 24-hex id | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/users?limit=20&q=anita&status=active" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "tenantId": "665f1c2a9b3e4d0012ab34cd",
      "type": "superadmin",
      "resellerId": "665f1c2a9b3e4d0012ab34cd",
      "name": "Example",
      "email": "user@example.in",
      "phone": "9876543210",
      "roleIds": [
        "665f1c2a9b3e4d0012ab34cd"
      ],
      "status": "active",
      "mfaEnabled": false,
      "hasTempPassword": false,
      "passwordViewable": false,
      "lockedUntil": "string",
      "lastLoginAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-095 · `POST /reseller/users`

Create a staff account.
*Panel equivalent: `POST /users`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/users` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `users.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `tenantId` | 24-hex id | no |
| `name` | string, len 1-120 | yes |
| `email` | string (email), len 0-254 | no |
| `phone` | string | no |
| `password` | string, len 10-128 | yes |
| `roleIds` | array | no |
| `resellerId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/users" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"tenantId": "665f1c2a9b3e4d0012ab34cd", "name": "Example", "email": "user@example.in", "phone": "9876543210", "password": "<redacted-in-docs>", "roleIds": ["665f1c2a9b3e4d0012ab34cd"], "resellerId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "tenantId": "665f1c2a9b3e4d0012ab34cd",
  "type": "superadmin",
  "resellerId": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "email": "user@example.in",
  "phone": "9876543210",
  "roleIds": [
    "665f1c2a9b3e4d0012ab34cd"
  ],
  "status": "active",
  "mfaEnabled": false,
  "hasTempPassword": false,
  "passwordViewable": false,
  "lockedUntil": "string",
  "lastLoginAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Create only users your own app has verified; tell the owner (the call counts toward the high-impact alert).
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not create panel logins automatically in bulk: a panel user keeps working after the key is disabled.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-096 · `GET /reseller/users/{id}`

Get a staff account.
*Panel equivalent: `GET /users/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/users/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `users.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/users/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "tenantId": "665f1c2a9b3e4d0012ab34cd",
  "type": "superadmin",
  "resellerId": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "email": "user@example.in",
  "phone": "9876543210",
  "roleIds": [
    "665f1c2a9b3e4d0012ab34cd"
  ],
  "status": "active",
  "mfaEnabled": false,
  "hasTempPassword": false,
  "passwordViewable": false,
  "lockedUntil": "string",
  "lastLoginAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-097 · `PATCH /reseller/users/{id}`

Edit a staff account (disabling or changing roles signs it out).
*Panel equivalent: `PATCH /users/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/users/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `users.write` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `name` | string, len 1-120 | no |
| `email` | string (email), len 0-254 | no |
| `phone` | string | no |
| `roleIds` | array | no |
| `status` | enum: active, disabled | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/users/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"name": "Example", "email": "user@example.in", "phone": "9876543210", "roleIds": ["665f1c2a9b3e4d0012ab34cd"], "status": "active"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "tenantId": "665f1c2a9b3e4d0012ab34cd",
  "type": "superadmin",
  "resellerId": "665f1c2a9b3e4d0012ab34cd",
  "name": "Example",
  "email": "user@example.in",
  "phone": "9876543210",
  "roleIds": [
    "665f1c2a9b3e4d0012ab34cd"
  ],
  "status": "active",
  "mfaEnabled": false,
  "hasTempPassword": false,
  "passwordViewable": false,
  "lockedUntil": "string",
  "lastLoginAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Change one thing at a time; keep the app user in `X-Actor-*`.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not change roles or status of the reseller's own sign-ins from an automated job.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

## 4.7 Wallets and top-up requests

### B-098 · `GET /reseller/wallets`

Wallet accounts (staff: all; level 1: its whole branch; other resellers: direct children).
*Panel equivalent: `GET /wallets`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `parentWalletId` | query | 24-hex id | no |
| `state` | query | enum: low, empty, frozen | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets?limit=20&parentWalletId=665f1c2a9b3e4d0012ab34cd&state=low" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "ownerType": "tenant",
      "owner": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "walletType": "string",
      "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
      "balancePaise": 59900,
      "unlimited": false,
      "creditLimitPaise": 59900,
      "lowBalanceThresholdPaise": 59900,
      "state": "normal",
      "frozenReason": "string",
      "totals": {
        "receivedPaise": 59900,
        "allocatedPaise": 59900,
        "rechargedPaise": 59900,
        "refundedPaise": 59900
      },
      "updatedAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-099 · `GET /reseller/wallets/mine`

The caller’s wallet dashboard (Master for ISP staff).
*Panel equivalent: `GET /wallets/mine`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/mine` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets/mine" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "ownerType": "tenant",
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletType": "string",
  "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "unlimited": false,
  "creditLimitPaise": 59900,
  "lowBalanceThresholdPaise": 59900,
  "state": "normal",
  "frozenReason": "string",
  "totals": {
    "receivedPaise": 59900,
    "allocatedPaise": 59900,
    "rechargedPaise": 59900,
    "refundedPaise": 59900
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "children": 0,
  "lowChildren": 0,
  "customers": 0,
  "canTopUp": false,
  "canViewLedger": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-100 · `GET /reseller/wallets/topup-requests`

Top-up requests asked of my wallet (incoming) or sent by me (outgoing), newest first.
*Panel equivalent: `GET /wallets/topup-requests`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/topup-requests` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `box` | query | enum: incoming, outgoing | no |
| `status` | query | enum: pending, approved, rejected, cancelled | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets/topup-requests?limit=20&box=incoming&status=pending" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "reseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "walletId": "665f1c2a9b3e4d0012ab34cd",
      "balancePaise": 59900,
      "amountPaise": 59900,
      "approvedPaise": 59900,
      "paidVia": "cash",
      "reference": "string",
      "note": "string",
      "status": "pending",
      "decisionNote": "string",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "decidedAt": "2026-12-18T10:30:00.000Z",
      "canDecide": false,
      "canCancel": false
    }
  ],
  "nextCursor": "<opaque>",
  "pending": 0
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-101 · `POST /reseller/wallets/topup-requests`

Reseller asks the wallet directly above it for money.
*Panel equivalent: `POST /wallets/topup-requests`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/topup-requests` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, high-impact, idempotent |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `amountPaise` | integer, 1-10000000000 | yes |
| `paidVia` | enum: cash, upi, bank | no |
| `reference` | string, len 0-60 | no |
| `note` | string, len 0-200 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/wallets/topup-requests" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"amountPaise": 59900, "paidVia": "cash", "reference": "string", "note": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "amountPaise": 59900,
  "approvedPaise": 59900,
  "paidVia": "cash",
  "reference": "string",
  "note": "string",
  "status": "pending",
  "decisionNote": "string",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "decidedAt": "2026-12-18T10:30:00.000Z",
  "canDecide": false,
  "canCancel": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Generate one `Idempotency-Key` per user action; reuse the SAME key when retrying the same request.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not reuse a key for a different request (422), and do not send two calls with one key at once (409).

---

### B-102 · `POST /reseller/wallets/topup-requests/{id}/approve`

Send the money asked for (or another amount); a normal transfer, once per request.
*Panel equivalent: `POST /wallets/topup-requests/:id/approve`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/topup-requests/{id}/approve` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `amountPaise` | integer, 1-10000000000 | no |
| `note` | string, len 0-200 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/wallets/topup-requests/665f1c2a9b3e4d0012ab34cd/approve" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"amountPaise": 59900, "note": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "amountPaise": 59900,
  "approvedPaise": 59900,
  "paidVia": "cash",
  "reference": "string",
  "note": "string",
  "status": "pending",
  "decisionNote": "string",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "decidedAt": "2026-12-18T10:30:00.000Z",
  "canDecide": false,
  "canCancel": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `topup_approve`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- A different app user from the one who asked must approve.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not approve your own request.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-103 · `POST /reseller/wallets/topup-requests/{id}/cancel`

Withdraw my own pending request.
*Panel equivalent: `POST /wallets/topup-requests/:id/cancel`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/topup-requests/{id}/cancel` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required) |
| Type | write, high-impact, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/wallets/topup-requests/665f1c2a9b3e4d0012ab34cd/cancel" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "amountPaise": 59900,
  "approvedPaise": 59900,
  "paidVia": "cash",
  "reference": "string",
  "note": "string",
  "status": "pending",
  "decisionNote": "string",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "decidedAt": "2026-12-18T10:30:00.000Z",
  "canDecide": false,
  "canCancel": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Generate one `Idempotency-Key` per user action; reuse the SAME key when retrying the same request.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).
- Do not reuse a key for a different request (422), and do not send two calls with one key at once (409).

---

### B-104 · `POST /reseller/wallets/topup-requests/{id}/reject`

Turn down a top-up request with a note.
*Panel equivalent: `POST /wallets/topup-requests/:id/reject`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/topup-requests/{id}/reject` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, high-impact, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `note` | string, len 3-200 | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/wallets/topup-requests/665f1c2a9b3e4d0012ab34cd/reject" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"note": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "reseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "amountPaise": 59900,
  "approvedPaise": 59900,
  "paidVia": "cash",
  "reference": "string",
  "note": "string",
  "status": "pending",
  "decisionNote": "string",
  "createdAt": "2026-12-18T10:30:00.000Z",
  "decidedAt": "2026-12-18T10:30:00.000Z",
  "canDecide": false,
  "canCancel": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Give a note.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not reject your own request.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-105 · `POST /reseller/wallets/transfer`

Top-up (ISP → level 1; level 1 → anyone in its branch, no balance limit) or allocation (reseller → direct child). Idempotency-Key header required.
*Panel equivalent: `POST /wallets/transfer`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/transfer` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `toWalletId` | 24-hex id | yes |
| `amountPaise` | integer, 1-10000000000 | yes |
| `receivedVia` | enum: cash, upi, bank | no |
| `reference` | string, len 0-60 | no |
| `note` | string, len 0-200 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/wallets/transfer" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"toWalletId": "665f1c2a9b3e4d0012ab34cd", "amountPaise": 59900, "receivedVia": "cash", "reference": "string", "note": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "replayed": false,
  "from": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "ownerType": "tenant",
    "owner": {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    },
    "walletType": "string",
    "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
    "balancePaise": 59900,
    "unlimited": false,
    "creditLimitPaise": 59900,
    "lowBalanceThresholdPaise": 59900,
    "state": "normal",
    "frozenReason": "string",
    "totals": {
      "receivedPaise": 59900,
      "allocatedPaise": 59900,
      "rechargedPaise": 59900,
      "refundedPaise": 59900
    },
    "updatedAt": "2026-12-18T10:30:00.000Z"
  },
  "to": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "ownerType": "tenant",
    "owner": {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "code": "R-0101",
      "name": "Example"
    },
    "walletType": "string",
    "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
    "balancePaise": 59900,
    "unlimited": false,
    "creditLimitPaise": 59900,
    "lowBalanceThresholdPaise": 59900,
    "state": "normal",
    "frozenReason": "string",
    "totals": {
      "receivedPaise": 59900,
      "allocatedPaise": 59900,
      "rechargedPaise": 59900,
      "refundedPaise": 59900
    },
    "updatedAt": "2026-12-18T10:30:00.000Z"
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `transfer`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Show the amount and the receiving wallet to the user first; one new `Idempotency-Key` per confirmed action.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not retry with a new key after a timeout: retry with the SAME key. Do not split amounts to get under the money cap.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-106 · `GET /reseller/wallets/{id}`

Wallet dashboard.
*Panel equivalent: `GET /wallets/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "ownerType": "tenant",
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletType": "string",
  "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "unlimited": false,
  "creditLimitPaise": 59900,
  "lowBalanceThresholdPaise": 59900,
  "state": "normal",
  "frozenReason": "string",
  "totals": {
    "receivedPaise": 59900,
    "allocatedPaise": 59900,
    "rechargedPaise": 59900,
    "refundedPaise": 59900
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "children": 0,
  "lowChildren": 0,
  "customers": 0,
  "canTopUp": false,
  "canViewLedger": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-107 · `PATCH /reseller/wallets/{id}`

Low-balance level (parent or staff); unfreeze after a reconciliation check (staff).
*Panel equivalent: `PATCH /wallets/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.transfer` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Content-Type: application/json` |
| Type | write, high-impact |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `lowBalanceThresholdPaise` | integer, 0-10000000000 | no |
| `unfreeze` | boolean | no |

**Example**

```bash
curl -sS -X PATCH "$BR_URL/reseller/wallets/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Content-Type: application/json" \
  -d '{"lowBalanceThresholdPaise": 59900, "unfreeze": true}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "ownerType": "tenant",
  "owner": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "walletType": "string",
  "parentWalletId": "665f1c2a9b3e4d0012ab34cd",
  "balancePaise": 59900,
  "unlimited": false,
  "creditLimitPaise": 59900,
  "lowBalanceThresholdPaise": 59900,
  "state": "normal",
  "frozenReason": "string",
  "totals": {
    "receivedPaise": 59900,
    "allocatedPaise": 59900,
    "rechargedPaise": 59900,
    "refundedPaise": 59900
  },
  "updatedAt": "2026-12-18T10:30:00.000Z",
  "children": 0,
  "lowChildren": 0,
  "customers": 0,
  "canTopUp": false,
  "canViewLedger": false
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Use to set the low-balance threshold or to unfreeze after review.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not unfreeze automatically: a freeze means reconciliation found something.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-108 · `GET /reseller/wallets/{id}/ledger`

Ledger: every credit and debit with balances before and after.
*Panel equivalent: `GET /wallets/:id/ledger`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/{id}/ledger` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `type` | query | enum: TOPUP, ALLOCATE, RECHARGE, REFUND, ADJUSTMENT | no |
| `direction` | query | enum: credit, debit | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets/665f1c2a9b3e4d0012ab34cd/ledger?limit=20&type=TOPUP&direction=credit" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "type": "TOPUP",
      "direction": "credit",
      "amountPaise": 59900,
      "balanceBeforePaise": 59900,
      "balanceAfterPaise": 59900,
      "referenceId": "665f1c2a9b3e4d0012ab34cd",
      "description": "string",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "createdBy": "string"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-109 · `GET /reseller/wallets/{id}/report`

Date-wise credits and debits (IST days).
*Panel equivalent: `GET /wallets/:id/report`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/wallets/{id}/report` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/wallets/665f1c2a9b3e4d0012ab34cd/report?from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "rows": [
    {
      "day": "string",
      "creditsPaise": 59900,
      "debitsPaise": 59900,
      "byType": {},
      "countByType": {},
      "count": 0
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

## 4.8 Recharges, payments and invoices

### B-110 · `GET /reseller/billing/notifications`

SMS log.
*Panel equivalent: `GET /billing/notifications`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/billing/notifications` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `status` | query | enum: queued, sent, failed, skipped | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/billing/notifications?limit=20&status=queued" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "to": "string",
      "templateKey": "expiry_reminder",
      "status": "queued",
      "attempts": 0,
      "error": "string",
      "createdAt": "2026-12-18T10:30:00.000Z",
      "sentAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-111 · `GET /reseller/billing/summary`

ISP billing overview.
*Panel equivalent: `GET /billing/summary`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/billing/summary` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**: none (no body, no parameters).

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/billing/summary" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "today": {
    "recharges": 0,
    "rechargePaise": 59900
  },
  "month": {
    "recharges": 0,
    "invoicedPaise": 59900,
    "collectedPaise": 59900
  },
  "unpaid": {
    "count": 0,
    "balancePaise": 59900,
    "overdue": 0
  },
  "wallets": {
    "resellerBalancePaise": 59900,
    "low": 0,
    "frozen": 0,
    "masterBalancePaise": 59900
  },
  "yesterday": {
    "invoices": 0,
    "invoicedPaise": 59900
  },
  "sms": {
    "queued": 0,
    "failed24h": 0
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-112 · `GET /reseller/invoices`

GST invoices (a reseller sees its branch).
*Panel equivalent: `GET /invoices`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/invoices` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `subscriberId` | query | 24-hex id | no |
| `status` | query | enum: issued, partially_paid, paid, overdue, cancelled, unpaid | no |
| `type` | query | enum: prepaid_recharge, postpaid_monthly | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `q` | query | string, len 1-20 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/invoices?limit=20&subscriberId=665f1c2a9b3e4d0012ab34cd&status=issued" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "number": "string",
      "type": "prepaid_recharge",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "customerNo": "C-100245"
      },
      "issueDate": "string",
      "dueDate": "string",
      "periodStart": "string",
      "periodEnd": "string",
      "taxablePaise": 59900,
      "cgstPaise": 59900,
      "sgstPaise": 59900,
      "igstPaise": 59900,
      "roundOffPaise": 59900,
      "totalPaise": 59900,
      "paidPaise": 59900,
      "creditedPaise": 59900,
      "balancePaise": 59900,
      "status": "issued"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-113 · `GET /reseller/invoices/{id}`

One invoice.
*Panel equivalent: `GET /invoices/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/invoices/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/invoices/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "number": "string",
  "type": "prepaid_recharge",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "issueDate": "string",
  "dueDate": "string",
  "periodStart": "string",
  "periodEnd": "string",
  "taxablePaise": 59900,
  "cgstPaise": 59900,
  "sgstPaise": 59900,
  "igstPaise": 59900,
  "roundOffPaise": 59900,
  "totalPaise": 59900,
  "paidPaise": 59900,
  "creditedPaise": 59900,
  "balancePaise": 59900,
  "status": "issued",
  "seller": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "buyer": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "placeOfSupply": "string",
  "lines": [
    {
      "description": "string",
      "hsnSac": "string",
      "qty": 0,
      "ratePaise": 59900,
      "taxablePaise": 59900,
      "gstRatePercent": 0,
      "cgstPaise": 59900,
      "sgstPaise": 59900,
      "igstPaise": 59900,
      "totalPaise": 59900
    }
  ],
  "creditNote": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "number": "string",
    "reason": "string",
    "createdAt": "2026-12-18T10:30:00.000Z"
  ... (trimmed; full shape in apps/web/openapi.json)
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-114 · `POST /reseller/invoices/{id}/credit-note`

Cancel a postpaid invoice with a credit note (ISP staff, level-1 resellers).
*Panel equivalent: `POST /invoices/:id/credit-note`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/invoices/{id}/credit-note` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.refund` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `reason` | string, len 5-200 | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/invoices/665f1c2a9b3e4d0012ab34cd/credit-note" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"reason": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "number": "string",
  "type": "prepaid_recharge",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "issueDate": "string",
  "dueDate": "string",
  "periodStart": "string",
  "periodEnd": "string",
  "taxablePaise": 59900,
  "cgstPaise": 59900,
  "sgstPaise": 59900,
  "igstPaise": 59900,
  "roundOffPaise": 59900,
  "totalPaise": 59900,
  "paidPaise": 59900,
  "creditedPaise": 59900,
  "balancePaise": 59900,
  "status": "issued",
  "seller": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "buyer": {
    "name": "Example",
    "gstin": "string",
    "stateCode": "string",
    "address": "string"
  },
  "placeOfSupply": "string",
  "lines": [
    {
      "description": "string",
      "hsnSac": "string",
      "qty": 0,
      "ratePaise": 59900,
      "taxablePaise": 59900,
      "gstRatePercent": 0,
      "cgstPaise": 59900,
      "sgstPaise": 59900,
      "igstPaise": 59900,
      "totalPaise": 59900
    }
  ],
  "creditNote": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "number": "string",
    "reason": "string",
    "createdAt": "2026-12-18T10:30:00.000Z"
  ... (trimmed; full shape in apps/web/openapi.json)
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `credit_note`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Give a reason; one `Idempotency-Key` per action.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not issue it to correct a typo in a customer name.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-115 · `GET /reseller/invoices/{id}/pdf`

Invoice as PDF.
*Panel equivalent: `GET /invoices/:id/pdf`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/invoices/{id}/pdf` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/invoices/665f1c2a9b3e4d0012ab34cd/pdf" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -o out.bin
```

**Output (200)**

`200 application/pdf` (the invoice), `Cache-Control: private, no-store`.

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-116 · `GET /reseller/payments`

Payments: cash and online (a reseller sees its branch).
*Panel equivalent: `GET /payments`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/payments` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `subscriberId` | query | 24-hex id | no |
| `method` | query | enum: razorpay, cashfree, cash, wallet, bank_transfer | no |
| `status` | query | enum: created, pending, captured, failed, refunded | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/payments?limit=20&subscriberId=665f1c2a9b3e4d0012ab34cd&method=razorpay" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "customerNo": "C-100245"
      },
      "method": "razorpay",
      "amountPaise": 59900,
      "status": "created",
      "purpose": {
        "type": "recharge",
        "planId": "665f1c2a9b3e4d0012ab34cd",
        "invoiceId": "665f1c2a9b3e4d0012ab34cd"
      },
      "linkUrl": "https://bharatradius.com/...",
      "gatewayPaymentId": "string",
      "receiptNo": "string",
      "failureReason": "string",
      "rechargeId": "665f1c2a9b3e4d0012ab34cd",
      "invoiceId": "665f1c2a9b3e4d0012ab34cd",
      "capturedAt": "2026-12-18T10:30:00.000Z",
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-117 · `POST /reseller/payments/cash`

Cash received against an invoice. Idempotency-Key header required.
*Panel equivalent: `POST /payments/cash`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/payments/cash` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.cash` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `invoiceId` | 24-hex id | yes |
| `amountPaise` | integer, 1-10000000000 | yes |
| `receiptNo` | string, len 0-40 | no |
| `note` | string, len 0-200 | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/payments/cash" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"invoiceId": "665f1c2a9b3e4d0012ab34cd", "amountPaise": 59900, "receiptNo": "string", "note": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "method": "razorpay",
  "amountPaise": 59900,
  "status": "created",
  "purpose": {
    "type": "recharge",
    "planId": "665f1c2a9b3e4d0012ab34cd",
    "invoiceId": "665f1c2a9b3e4d0012ab34cd"
  },
  "linkUrl": "https://bharatradius.com/...",
  "gatewayPaymentId": "string",
  "receiptNo": "string",
  "failureReason": "string",
  "rechargeId": "665f1c2a9b3e4d0012ab34cd",
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "capturedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `cash`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Record cash only after it is actually collected; one `Idempotency-Key` per receipt.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not use it to fix balances; it creates a payment.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-118 · `POST /reseller/payments/link`

Online payment link (Razorpay or Cashfree) for a recharge or an invoice.
*Panel equivalent: `POST /payments/link`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/payments/link` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `recharges.create` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, high-impact, idempotent |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `subscriberId` | 24-hex id | yes |
| `gateway` | enum: razorpay, cashfree | yes |
| `planId` | 24-hex id | no |
| `invoiceId` | 24-hex id | no |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/payments/link" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"subscriberId": "665f1c2a9b3e4d0012ab34cd", "gateway": "razorpay", "planId": "665f1c2a9b3e4d0012ab34cd", "invoiceId": "665f1c2a9b3e4d0012ab34cd"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "method": "razorpay",
  "amountPaise": 59900,
  "status": "created",
  "purpose": {
    "type": "recharge",
    "planId": "665f1c2a9b3e4d0012ab34cd",
    "invoiceId": "665f1c2a9b3e4d0012ab34cd"
  },
  "linkUrl": "https://bharatradius.com/...",
  "gatewayPaymentId": "string",
  "receiptNo": "string",
  "failureReason": "string",
  "rechargeId": "665f1c2a9b3e4d0012ab34cd",
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "capturedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- New key per tap; show the expiry.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not create a link per page view.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-119 · `GET /reseller/payments/{id}`

One payment.
*Panel equivalent: `GET /payments/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/payments/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/payments/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "customerNo": "C-100245"
  },
  "method": "razorpay",
  "amountPaise": 59900,
  "status": "created",
  "purpose": {
    "type": "recharge",
    "planId": "665f1c2a9b3e4d0012ab34cd",
    "invoiceId": "665f1c2a9b3e4d0012ab34cd"
  },
  "linkUrl": "https://bharatradius.com/...",
  "gatewayPaymentId": "string",
  "receiptNo": "string",
  "failureReason": "string",
  "rechargeId": "665f1c2a9b3e4d0012ab34cd",
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "capturedAt": "2026-12-18T10:30:00.000Z",
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-120 · `GET /reseller/recharges`

Recharge history (a reseller sees its branch).
*Panel equivalent: `GET /recharges`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/recharges` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `cursor` | query | 24-hex id | no |
| `limit` | query | integer, 1-200, default 50 | no |
| `subscriberId` | query | 24-hex id | no |
| `siteResellerId` | query | 24-hex id | no |
| `channel` | query | enum: online, reseller_wallet, cash, staff, import | no |
| `status` | query | enum: SUCCESS, REVERSED | no |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/recharges?limit=20&subscriberId=665f1c2a9b3e4d0012ab34cd&siteResellerId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "items": [
    {
      "id": "665f1c2a9b3e4d0012ab34cd",
      "subscriber": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example",
        "username": "Example",
        "customerNo": "C-100245"
      },
      "plan": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example"
      },
      "siteReseller": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "code": "R-0101",
        "name": "Example"
      },
      "amountPaise": 59900,
      "customerPricePaise": 59900,
      "taxPaise": 59900,
      "channel": "online",
      "status": "SUCCESS",
      "oldExpiresAt": "2026-12-18T10:30:00.000Z",
      "periodStart": "string",
      "newExpiresAt": "2026-12-18T10:30:00.000Z",
      "quantity": 0,
      "by": {
        "id": "665f1c2a9b3e4d0012ab34cd",
        "name": "Example"
      },
      "invoiceId": "665f1c2a9b3e4d0012ab34cd",
      "paymentId": "665f1c2a9b3e4d0012ab34cd",
      "walletModel": "prepaid",
      "sharePercent": 0,
      "override": {
        "customerTotal": {},
        "expiresAt": {},
        "reason": "string"
      },
      "reversal": {
        "reason": "string",
        "at": "2026-12-18T10:30:00.000Z",
        "creditNoteId": "665f1c2a9b3e4d0012ab34cd"
      },
      "replayed": false,
      "createdAt": "2026-12-18T10:30:00.000Z"
    }
  ],
  "nextCursor": "<opaque>"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- Page size `limit` 1-200 (default 50).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Page with `nextCursor` until it is `null`; pass the cursor back unchanged.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not parse or build cursors; do not re-request page 1 to "refresh" in a loop.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-121 · `POST /reseller/recharges`

Prepaid recharge. Reseller: debits its own wallet. Staff: cash or complimentary. Idempotency-Key required.
*Panel equivalent: `POST /recharges`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/recharges` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `recharges.create` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `subscriberId` | 24-hex id | yes |
| `planId` | 24-hex id | no |
| `payment` | enum: cash, none | no |
| `quantity` | integer, 1-12, default 1 | no |
| `override` | object | no |
| `override.customerTotalPaise` | integer, 0-10000000000 | no |
| `override.expiresOn` | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `override.reason` | string, len 3-200 | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/recharges" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"subscriberId": "665f1c2a9b3e4d0012ab34cd", "planId": "665f1c2a9b3e4d0012ab34cd", "payment": "cash", "quantity": 1, "override": {"customerTotalPaise": 59900, "expiresOn": "2026-12-18", "reason": "string"}}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "username": "Example",
    "customerNo": "C-100245"
  },
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "siteReseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "amountPaise": 59900,
  "customerPricePaise": 59900,
  "taxPaise": 59900,
  "channel": "online",
  "status": "SUCCESS",
  "oldExpiresAt": "2026-12-18T10:30:00.000Z",
  "periodStart": "string",
  "newExpiresAt": "2026-12-18T10:30:00.000Z",
  "quantity": 0,
  "by": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "paymentId": "665f1c2a9b3e4d0012ab34cd",
  "walletModel": "prepaid",
  "sharePercent": 0,
  "override": {
    "customerTotal": {
      "quotedPaise": 59900,
      "setPaise": 59900
    },
    "expiresAt": {
      "quoted": "string",
      "set": "string"
    },
    "reason": "string"
  },
  "reversal": {
    "reason": "string",
    "at": "2026-12-18T10:30:00.000Z",
    "creditNoteId": "665f1c2a9b3e4d0012ab34cd"
  },
  "replayed": false,
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `recharge`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Call `GET recharges/quote` first and show the user the price; new `Idempotency-Key` per confirmed action.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not retry a timeout with a new key. Do not recharge in a tight loop: the money cap and the high-impact alert apply.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

### B-122 · `GET /reseller/recharges/quote`

What a recharge would cost and the new expiry, before doing it.
*Panel equivalent: `GET /recharges/quote`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/recharges/quote` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `recharges.create` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `subscriberId` | query | 24-hex id | yes |
| `planId` | query | 24-hex id | no |
| `quantity` | query | integer, 1-12, default 1 | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/recharges/quote?subscriberId=665f1c2a9b3e4d0012ab34cd&planId=665f1c2a9b3e4d0012ab34cd&quantity=1" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "validityDays": 30
  },
  "quantity": 0,
  "walletPricePaise": 59900,
  "walletBalancePaise": 59900,
  "walletUnlimited": false,
  "customerPricePaise": 59900,
  "customerTotalPaise": 59900,
  "periodStart": "string",
  "newExpiresAt": "2026-12-18T10:30:00.000Z",
  "walletModel": "prepaid",
  "sharePercent": 0,
  "canOverride": false,
  "maxExpiresAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-123 · `GET /reseller/recharges/{id}`

One recharge.
*Panel equivalent: `GET /recharges/:id`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/recharges/{id}` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `billing.read` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/recharges/665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "username": "Example",
    "customerNo": "C-100245"
  },
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "siteReseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "amountPaise": 59900,
  "customerPricePaise": 59900,
  "taxPaise": 59900,
  "channel": "online",
  "status": "SUCCESS",
  "oldExpiresAt": "2026-12-18T10:30:00.000Z",
  "periodStart": "string",
  "newExpiresAt": "2026-12-18T10:30:00.000Z",
  "quantity": 0,
  "by": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "paymentId": "665f1c2a9b3e4d0012ab34cd",
  "walletModel": "prepaid",
  "sharePercent": 0,
  "override": {
    "customerTotal": {
      "quotedPaise": 59900,
      "setPaise": 59900
    },
    "expiresAt": {
      "quoted": "string",
      "set": "string"
    },
    "reason": "string"
  },
  "reversal": {
    "reason": "string",
    "at": "2026-12-18T10:30:00.000Z",
    "creditNoteId": "665f1c2a9b3e4d0012ab34cd"
  },
  "replayed": false,
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-124 · `POST /reseller/recharges/{id}/refund`

Reverse a recharge: REFUND entry, credit note, expiry rolled back (ISP staff, level-1 resellers).
*Panel equivalent: `POST /recharges/:id/refund`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/recharges/{id}/refund` |
| Who can call | A `reseller` key, or a `staff` key. Both key types must send `X-Reseller-Id`. |
| Right needed | `wallets.refund` (level-1 only) |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required); `Idempotency-Key` (required); `Content-Type: application/json` |
| Type | write, money, high-impact, idempotent |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `id` | path | 24-hex id | yes |

Body (JSON):

| Field | Type and limits | Required |
|---|---|---|
| `reason` | string, len 5-200 | yes |

**Example**

```bash
curl -sS -X POST "$BR_URL/reseller/recharges/665f1c2a9b3e4d0012ab34cd/refund" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"reason": "string"}'
```

**Output (200)**

```json
{
  "id": "665f1c2a9b3e4d0012ab34cd",
  "subscriber": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example",
    "username": "Example",
    "customerNo": "C-100245"
  },
  "plan": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "siteReseller": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "code": "R-0101",
    "name": "Example"
  },
  "amountPaise": 59900,
  "customerPricePaise": 59900,
  "taxPaise": 59900,
  "channel": "online",
  "status": "SUCCESS",
  "oldExpiresAt": "2026-12-18T10:30:00.000Z",
  "periodStart": "string",
  "newExpiresAt": "2026-12-18T10:30:00.000Z",
  "quantity": 0,
  "by": {
    "id": "665f1c2a9b3e4d0012ab34cd",
    "name": "Example"
  },
  "invoiceId": "665f1c2a9b3e4d0012ab34cd",
  "paymentId": "665f1c2a9b3e4d0012ab34cd",
  "walletModel": "prepaid",
  "sharePercent": 0,
  "override": {
    "customerTotal": {
      "quotedPaise": 59900,
      "setPaise": 59900
    },
    "expiresAt": {
      "quoted": "string",
      "set": "string"
    },
    "reason": "string"
  },
  "reversal": {
    "reason": "string",
    "at": "2026-12-18T10:30:00.000Z",
    "creditNoteId": "665f1c2a9b3e4d0012ab34cd"
  },
  "replayed": false,
  "createdAt": "2026-12-18T10:30:00.000Z"
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).
- `Idempotency-Key` required (8-100 chars `[A-Za-z0-9_.:-]`). Kept 48 h: same key + same request replays the first answer (`Idempotent-Replayed: true`); same key + different request: 422; still running: 409.
- Money cap: counts toward the key's hourly cap (default Rs 5,00,000; kind `refund`). Over it: 429 `MONEY_CAP_EXCEEDED`.
- High-impact action: more than 30 such calls by one key in 10 minutes alerts the ISP.
- A write: `X-Reseller-Id` is required for every key type, and the reseller (and every reseller above it) must be active.
- Level-1 only: allowed only when the reseller named in `X-Reseller-Id` is level 1 with this right ticked.

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 409 `CONFLICT`; 422 `IDEMPOTENCY_KEY_REUSED`; 409 `WALLET_INSUFFICIENT`; 409 `WALLET_FROZEN / WALLET_INACTIVE / BRANCH_SUSPENDED`; 429 `MONEY_CAP_EXCEEDED`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Only for a level-1 reseller with the refund right; confirm with the user; keep the same key on retry.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.

**Don't**

- Do not refund twice; the panel and the API both refuse a second refund of one recharge.
- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.
- Do not call a write with a staff key and no `X-Reseller-Id` (400).

---

## 4.9 Reports

### B-125 · `GET /reseller/reports/gstr1`

GSTR-1 summary for a month (row counts per sheet, totals); ISP staff only.
*Panel equivalent: `GET /reports/gstr1`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/reports/gstr1` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `reports.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `month` | query | string, format ^\d{4}-(0[1-9]\|1[0-2])$ | yes |
| `resellerId` | query | string, format ^[a-f0-9]{24}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/reports/gstr1?month=example&resellerId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "month": "string",
  "sheets": [
    {
      "name": "Example",
      "rows": 0
    }
  ],
  "summary": {
    "invoices": 0,
    "creditNotes": 0,
    "taxablePaise": 59900,
    "igstPaise": 59900,
    "cgstPaise": 59900,
    "sgstPaise": 59900,
    "netTaxablePaise": 59900
  }
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-126 · `GET /reseller/reports/gstr1/download`

GSTR-1 Excel in the GST offline tool layout (b2b, b2cl, b2cs, cdnr, cdnur, hsn, docs).
*Panel equivalent: `GET /reports/gstr1/download`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/reports/gstr1/download` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `reports.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `month` | query | string, format ^\d{4}-(0[1-9]\|1[0-2])$ | yes |
| `resellerId` | query | string, format ^[a-f0-9]{24}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/reports/gstr1/download?month=example&resellerId=665f1c2a9b3e4d0012ab34cd" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -o out.bin
```

**Output (200)**

`200` file download (Excel or PDF, as the `Content-Disposition` says).

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-127 · `GET /reseller/reports/insights`

Financial insights for a date range: key figures vs the previous period, alerts, receivables ageing, reseller margin, plan revenue, anomalies and a 30-day forecast; a reseller sees its branch.
*Panel equivalent: `GET /reports/insights`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/reports/insights` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `reports.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/reports/insights?from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "from": "string",
  "to": "string",
  "previous": {
    "from": "string",
    "to": "string"
  },
  "generatedAt": "2026-12-18T10:30:00.000Z",
  "narrative": [
    "string"
  ],
  "kpis": [
    {
      "key": "string",
      "label": "string",
      "kind": "money",
      "value": 0,
      "previous": 0,
      "change": 0,
      "higherIsBetter": false
    }
  ],
  "alerts": [
    {
      "code": "R-0101",
      "severity": "critical",
      "title": "string",
      "detail": "string"
    }
  ],
  "daily": [
    {
      "day": "string",
      "netPaise": 59900,
      "collectedPaise": 59900
    }
  ],
  "anomalies": [
    {
      "day": "string",
      "valuePaise": 59900,
      "expectedPaise": 59900,
      "kind": "spike"
    }
  ],
  "ageing": [
    {
      "key": "string",
      "label": "string",
      "amountPaise": 59900,
      "invoices": 0
    }
  ],
  "defaulters": [
    {
  ... (trimmed; full shape in apps/web/openapi.json)
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-128 · `GET /reseller/reports/{name}`

A report for a date range, for the branch.
*Panel equivalent: `GET /reports/:name`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/reports/{name}` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `reports.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `name` | path | enum: financial, revenue, collections, subscribers, recharges, reseller-sales, usage, tickets | yes |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/reports/665f1c2a9b3e4d0012ab34ce?from=2026-12-01&to=2026-12-18" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma"
```

**Output (200)**

```json
{
  "name": "Example",
  "title": "string",
  "from": "string",
  "to": "string",
  "generatedAt": "2026-12-18T10:30:00.000Z",
  "tables": [
    {
      "title": "string",
      "columns": [
        {}
      ],
      "rows": [
        {}
      ],
      "totals": {}
    }
  ]
}
```

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

### B-129 · `GET /reseller/reports/{name}/download`

The same report as Excel or PDF.
*Panel equivalent: `GET /reports/:name/download`.*

| | |
|---|---|
| URL | `$BR_URL/reseller/reports/{name}/download` |
| Who can call | A `reseller` key, or a `staff` key. A staff key may omit `X-Reseller-Id` (ISP-wide read). |
| Right needed | `reports.view` |
| Headers | `Authorization: Bearer $BR_KEY`; `X-Reseller-Id` (24-hex reseller id); `X-Actor-Id`, `X-Actor-Name` (the signed-in app user; required) |
| Type | read |

**Input**

| Parameter | In | Type and limits | Required |
|---|---|---|---|
| `name` | path | enum: financial, revenue, collections, subscribers, recharges, reseller-sales, usage, tickets | yes |
| `from` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `to` | query | string, format ^\d{4}-\d{2}-\d{2}$ | no |
| `format` | query | enum: xlsx, pdf | no |

**Example**

```bash
curl -sS -X GET "$BR_URL/reseller/reports/665f1c2a9b3e4d0012ab34ce/download?from=2026-12-01&to=2026-12-18&format=xlsx" \
  -H "Authorization: Bearer $BR_KEY" \
  -H "X-Reseller-Id: $RESELLER_ID" \
  -H "X-Actor-Id: u-1042" -H "X-Actor-Name: Asha Verma" \
  -o out.bin
```

**Output (200)**

`200` file download (Excel or PDF, as the `Content-Disposition` says).

**Limits**

- Per key, all routes: 100 requests/s sustained, burst 200 by default; the owner raises it per key (`integration-limits --rps --burst`). Over it: 429 `TOO_MANY_ATTEMPTS` + `Retry-After`.
- Per reseller (`X-Reseller-Id`), per route: 20/s (burst 20) by default (`INTEGRATION_RESELLER_RPS`).

**Errors**: 400 `VALIDATION_FAILED`; 401 `UNAUTHENTICATED`; 403 `FORBIDDEN`; 403 `RESELLER_SUSPENDED`; 404 `NOT_FOUND`; 429 `TOO_MANY_ATTEMPTS`

**Do**

- Cache the answer only as long as the data can stay stale for your screen.
- Take `X-Reseller-Id` from your own server-side session for the signed-in reseller user.
- Send `X-Actor-Id` and `X-Actor-Name` for the signed-in app user (audited).

**Don't**

- Do not let a browser or mobile client choose `X-Reseller-Id`; keep the key off the client.

---

## 5. Webhooks and events

### 5.1 Webhook delivery

One HTTPS URL per key. The ISP sets it with `integration-webhook --id <id> --webhook <https url>` (the signing secret is printed once) and may filter types with `integration-webhook --id <id> --types a,b|all`; absent = all types.

```http
POST <your url>
content-type: application/json
x-bharatradius-event: recharge.completed
x-bharatradius-event-id: 665f1c2a9b3e4d0012ab34cd
x-bharatradius-signature: t=1766053800,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

{"id":"665f...","type":"recharge.completed","createdAt":"2026-12-18T10:30:00.000Z","tenantId":"665f...",
 "subject":{"type":"recharge","id":"665f..."},"data":{...}}
```

| Item | Rule |
|---|---|
| Delivered | Any 2xx within 10 s. Redirects are not followed. |
| Retry | Backoff 30 s, doubling up to 1 h, for 24 h, then given up (catch up with `GET /events`). |
| Verify | Compute HMAC-SHA256 of `"<t>.<raw body>"` with the webhook secret; compare with `v1` in constant time. Replay tolerance for `t`: `TBD`. |
| Order | Not guaranteed; deduplicate on `id`. |
| Replay | `GET /events?after=<id>&types=a,b&limit<=500`, oldest first, kept 7 days (see A-29). |

### 5.2 Event types and `data`

| Type | Subject | `data` | Since |
|---|---|---|---|
| `subscriber.updated` | subscriber | `{subscriberId, profile}` | main |
| `subscriber.status_changed` | subscriber | `{subscriberId, from:{status,expired}, to:{status,expired,suspendReason,expiresAt}}` | main |
| `subscriber.phone_changed` | subscriber | `{subscriberId, from, to}` | main |
| `subscriber.deleted` | subscriber | `{subscriberId, customerNo}` | main |
| `payment.captured` | payment | `{paymentId, subscriberId, amountPaise, method, purpose, invoiceId, rechargeId, receiptNo, gatewayPaymentId, capturedAt}` | main |
| `recharge.completed` | recharge | `{rechargeId, subscriberId, planId, channel, customerPricePaise, taxPaise, quantity, oldExpiresAt, newExpiresAt, rechargeDate}` | main |
| `nas.down, nas.up` | nas | `{incidentId, kind, status, nas:{id,name,ip}, startedAt, detectedAt, resolvedAt, affectedCount, affectedSubscriberIds}` | main |
| `incident.opened, incident.resolved` | incident | `same as nas.*` | main |
| `auth.reject_burst` | subscriber | `{subscriberId, username, count, windowSecs, lastAt, reasons[]}` | main |
| `customer.expiring` | subscriber | `{subscriberId, expiresAt, withinDays (7, 3 or 1), planId}` | PR #156 |
| `wallet.low_balance` | wallet | `{walletId, resellerId, balancePaise, thresholdPaise}` | PR #156 |
| `wallet.frozen` | wallet | `{walletId, resellerId}` | PR #156 |
| `topup_request.created` | topup_request | `{topupRequestId, walletId, resellerId, amountPaise, status}` | PR #156 |
| `topup_request.decided` | topup_request | `{topupRequestId, walletId, resellerId, amountPaise, status}` | PR #156 |
| `reseller.suspended` | reseller | `{resellerId, at}` | PR #156 |

Rules: `customer.expiring` fires once per expiry per threshold (7, 3, 1 days) when the expiry crosses it, checked every 10 minutes; customers already inside a threshold when PR #156 is deployed get only their next threshold. `wallet.low_balance` and `wallet.frozen` fire once per crossing. Events do **not** mask topology: `nas.ip` and `nas.name` are in every `nas.*` and `incident.*` payload.

**Do**: verify the signature before trusting a payload; answer 2xx fast and process later; deduplicate by `id`. **Don't**: expose the webhook secret, accept unsigned calls, or do slow work before answering (10 s timeout).

---

## 6. Error codes

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_FAILED` | Bad parameter, body or header (also missing actor, reseller or idempotency header) |
| 401 | `UNAUTHENTICATED` | Key missing, wrong, disabled or expired |
| 403 | `FORBIDDEN` | Scope or right not enough; route switched off for the ISP |
| 403 | `RESELLER_SUSPENDED` | The reseller or one above it is suspended |
| 404 | `NOT_FOUND` | Missing, deleted, or another ISP's / branch's record |
| 409 | `CONFLICT` | State conflict; idempotent call still running; request already decided |
| 409 | `WALLET_INSUFFICIENT, WALLET_FROZEN, WALLET_INACTIVE, BRANCH_SUSPENDED` | Wallet cannot pay |
| 409 | `GATEWAY_ERROR` | Online payment not set up |
| 410 | `LINK_EXPIRED` | KYC or pay link expired |
| 413 / 415 | `PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE` | File too big or wrong type |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same `Idempotency-Key` with a different request |
| 429 | `TOO_MANY_ATTEMPTS` | Rate limit (key, route, reseller, sensitive); `Retry-After` |
| 429 | `CUSTOMER_RATE_LIMITED` | Per-customer limit or cooldown; `Retry-After` |
| 429 | `MONEY_CAP_EXCEEDED` | Hourly money cap of the key reached; `Retry-After` |
| 502 | `ROUTER_UNAVAILABLE` | Router API did not answer |
| 500 | `INTERNAL` | Server error; report the `requestId` |

---

## 7. Known gaps and open decisions

1. **Not merged, not deployed:** PR #156 (Part B, billing for customer keys, payment link, new events, new limiter). Load test at 1,200 requests/s: **NOT RUN**.
2. `customers/verify` is phone-only (`assurance: low`), no OTP. Do not use it alone to authorise money or secrets.
3. Trust is a header (D1): a leaked reseller or staff key can act as any reseller of its ISP, including money moves, panel-user creation and secret reads. Compensating controls: audit, per-key money cap, high-impact and bulk alerts, per-reseller limits, per-ISP switches, key disable. No IP lock by owner decision.
4. The router name (`nas.name`) is still returned to customer keys (owner decision: leave); webhook and event payloads always carry router address and name.
5. Limits are per API replica. Every customer read writes one DPDP access-log row (about 1.2k inserts a second at Samadhan's average); batching is deferred pending the load test.
6. The money cap is a one-hour window and is checked before a call, so concurrent calls can pass together; the wallet balance is the hard limit.
7. Part B mirrors the panel: routes not listed are not reachable. Excluded: tickets (Samadhan owns them); panel-user password, 2FA and lock routes.
8. A Part B app key can change roles and status of a reseller's own panel users, including locking its panel login.
9. Reject-reason strings of `auth-log`, date formats of some `from`/`to` parameters, webhook replay tolerance and the KYC link lifetime are `TBD` in the code reviewed.
