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

*Per-route detail (input table, curl, output, limits, errors, do and don't for every route) is in the full file `BharatRadius-Integration-API-Complete-Reference.md`, generated from `apps/web/openapi.json`.*

## 4. Part B: Reseller and staff app API (129 routes, PR #156)

Base path `$BR_URL/reseller/...`. Each route is the panel's own handler for a reseller: same schemas, rights, audit entries and response as the panel. With `X-Reseller-Id` the call gets the rights the panel gives when it opens that reseller's panel ("login as site"): the reseller's rights narrowed by its level and chain, scoped to its branch (its customers and those of resellers below it; never a sibling's or anything above). A suspended reseller, or one below a suspended reseller, gets 403 `RESELLER_SUSPENDED` on every call, reads included.

*Per-route detail for all Part B routes is in the full file.*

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
