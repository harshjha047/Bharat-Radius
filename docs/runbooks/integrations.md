# Integrations: Samadhan (support) and other ISP apps

The ISP's own apps call `/api/v1/integrations/*` server to server with a key. BharatRadius stays the system of
record; the app keeps its own copy of the customer profile and gets changes by webhook. Design:
`claude/samadhan-integration-spec-2026-11-29.md` in the project.

## Keys

One key per app server and scope, made on the server command line (never from the panel):

```bash
# staff key: everything below; customer key: verify, profile, snapshot (no login failures), routers, outages
cd ~/isp-platform/deploy/ubuntu/app
sudo docker compose run --rm --no-deps api node dist/cli.js integration-create \
  --tenant <isp-slug> --name Samadhan --scopes staff --expires 2027-06-30 \
  --webhook https://samadhan.example.in/hooks/bharatradius
sudo docker compose run --rm --no-deps api node dist/cli.js integration-create \
  --tenant <isp-slug> --name "Samadhan app" --scopes customer --ip 203.0.113.7/32
# ops: the two actions only (disconnect, MAC reset); combine with staff for a NOC app that also reads
sudo docker compose run --rm --no-deps api node dist/cli.js integration-create \
  --tenant <isp-slug> --name "Drishyam NOC" --scopes staff,ops --expires 2027-06-30
```

Scopes: `staff` includes `customer`. `ops` is separate both ways: an ops-only key reads nothing (403 on every
read route), and a staff key cannot act (403 on kick and mac-reset). `reseller` (`--scopes reseller`) reaches only
the reseller app routes below (`integrations/reseller/…`); `staff` keys reach them too. `reseller` and `ops` are
separate, and a reseller key gets 403 on every customer, staff and ops route.

The key (`brk_<id>_<secret>`) and the webhook signing secret (`whsec_…`) are printed once; put them in the app's
secret store. Only a SHA-256 of the key is kept.

- IP lock: off for every key. While `INTEGRATION_IP_ALLOW_ENFORCED=false` (the default) every key works from any
  address on every route, password and KYC included, even a key that has addresses listed (see "Risk accepted"
  below). The command prints for every new key: *This key works from any address, including password reveal and
  KYC: keep it secret, rotate it if exposed.*
- `--ip <cidr,…>` (optional) is still accepted and stored, but while enforcement is off the command prints
  `--ip: ignored while INTEGRATION_IP_ALLOW_ENFORCED is false` and `integration-list` marks the list `(ignored)`.
  To turn the lock back on, see "IP lock (off by default)" below.
- `--expires <date>` (optional, ISO date or date-time) refuses the key after that moment (401, audited
  `integration.key_expired`, at most once a minute per key). Rotate or create a new key before it runs out.
- `--rps <n> --burst <n>` (optional, both together) gives the key its own all-routes limit instead of
  `INTEGRATION_KEY_RPS` / `INTEGRATION_KEY_BURST` (100/s, burst 200). A busy app server (Samadhan) gets more, e.g.
  `--rps 5000 --burst 10000`; the owner sets that, per key.

The client address is the TCP peer, or the `X-Forwarded-For` address only when the peer is in `TRUST_PROXY`
(Caddy on the same host). A forwarded address from anywhere else is ignored.

Other commands (same `docker compose run --rm --no-deps api node dist/cli.js …`):

| Task | Command |
|---|---|
| List | `integration-list [--tenant <slug>]` (id, scopes, IPs (`(ignored)` while the lock is off) or `any address`, expiry, webhook, last use) |
| New key (leak, staff change) | `integration-rotate --id <id>`; the old key stops within 30 s |
| Webhook URL / new secret | `integration-webhook --id <id> --webhook <https url>` or `--remove` |
| Router secrets in the reseller app API | `integration-setting --tenant <slug> --reseller-nas-secret on\|off` (at once) |
| Key's own rate limit | `integration-limits --id <id> --rps <n> --burst <n>`, or `--default` to go back to the env defaults; applies within 30 s |
| Key's own money cap | `integration-limits --id <id> --money-cap-paise <n>` (or `default`); applies within 30 s |
| Stop / resume | `integration-disable --id <id>` / `integration-enable --id <id>` |

Every command is written to the audit log (`integration.*`, actor `cli`).

### IP lock (off by default)

The API logs one line at startup with the state (`integration keys: IP allow-lists ignored …` or `… enforced`). To
enforce the lock again: set `INTEGRATION_IP_ALLOW_ENFORCED=true` in `/etc/isp-app/app.env`, give each key that needs it an
allow-list (`integration-create … --ip`; a key without one keeps working from any address), restart the API
(`sudo docker compose up -d api`) and check the startup line. From then on a key with an allow-list gets 403 from any
other address, on every route. Stored lists are never deleted while the lock is off, so turning it on restores them
as they were; check `integration-list` first, since an outdated list will lock the app out.

## Calling the API

```
Authorization: Bearer brk_…
X-Actor-Id: <app user id>        # required on password, KYC, kick and mac-reset; recommended everywhere
X-Actor-Name: <app user name>
```

| Route | Key | What |
|---|---|---|
| `POST customers/verify` `{phone, deviceId?, ip?}` | customer | Full profile, or `match: null`; always `assurance: "low"` |
| `GET customers/:id` | customer | Profile (resync) |
| `GET customers/:id/snapshot` | customer | Online, last session, router health, open outage; last 5 refused logins for staff keys. Cached 30 s |
| `GET customers/:id/password` | staff + actor | PPPoE password; audited with the app user; do not store it |
| `GET customers/:id/kyc` | staff + actor | Documents, each with a link valid `INTEGRATION_KYC_LINK_SECS` (300 s); issue and every open audited |
| `GET customers/:id/payments` | customer | Short bundle: latest 24 invoices, 50 payments, 50 recharges in one response, no paging. For full history use the paged `invoices`, `payments-list` and `recharges` routes |
| `GET customers?q=&status=&planId=&resellerId=&connectionType=` | staff | Search (name, username, phone, customer number prefix); items are the `customers/:id` profile. 30 a minute per key; each call counts toward the search alert; one access-log row per customer returned |
| `GET customers/:id/sessions?from&to` | customer | Session history (default 90 days) |
| `GET customers/:id/usage?from&to` | customer | Daily usage (IST days, default 31) and data-cap cycle |
| `GET customers/:id/device` | customer | Device MAC last seen, and a newer login refused from another MAC |
| `GET customers/:id/plans` | customer | Plans this customer can recharge with (price incl. GST); one page |
| `GET customers/:id/incidents?status=` | customer | Outages that affected this customer |
| `GET customers/:id/auth-log?from&to` | staff | Login attempts with the reject reason (default 90 days) |
| `GET customers/:id/coa-log` | staff | Latest 50 CoA / disconnect results (`nextCursor` always null) |
| `GET customers/:id/invoices?status&type&from&to` | customer | Invoices, newest first |
| `GET customers/:id/invoices/:invoiceId`, `…/pdf` | customer | One invoice (or its PDF); 404 if it is not this customer's |
| `GET customers/:id/payments-list?method&status&from&to` | customer | Payments, paged (the full list; `customers/:id/payments` is the short bundle) |
| `GET customers/:id/recharges?channel&status&from&to` | customer | Recharges, paged |
| `POST customers/:id/payment-link` `{planId?, invoiceId?}` | customer + `Idempotency-Key` | "Pay now": the ISP's gateway link (Razorpay / Cashfree, as the portal and pay page) for the current plan, another plan or an invoice; one customer only; the link stops working 7 days after it is made (`linkExpiresAt`); an open link from the last 30 minutes is reused. Audited `payment.link` |

Customer billing (`invoices`, `payments`, `payments-list`, `recharges`, `payment-link`) uses permissions only app keys
hold (`invoices.read`, `payments.read`, `recharges.read`, `payments.link`; never on a panel role), not the staff-wide
`billing.read`. Staff keys keep them too.
| `GET nas/:id/status` | customer | `up`, `likely_down`, `unknown` |
| `GET incidents?status=open\|resolved\|all`, `GET incidents/:id` | customer | Outages; detail lists affected customers |
| `GET resellers/:id`, `GET resellers/:id/subscribers?q=` | staff | Reseller and its branch's customers |
| `POST customers/:id/kick` | ops + actor | Disconnect the live session; `{ok: true}`. Audited `subscriber.kick` with the app user; 30 a minute per key |
| `POST customers/:id/mac-reset` | ops + actor | Clear the MAC binding, bind to the next device that logs in; returns the `customers/:id` profile. Audited `subscriber.mac_reset`; 30 a minute per key; 409 for static-IP customers |
| `GET events?after=<id>&types=a,b` | staff | Replay, oldest first, kept 7 days |

Router topology is for staff and reseller keys: for a key with neither, every response leaves out `nasIp` and `nasName`, and the `ip` of a router object (`nas.ip` in snapshot and outages, `ip` in `nas/:id/status`).

## Reseller app API (Drishyam)

The panel's own routes for a reseller, under `/api/v1/integrations/reseller/`, with the same services, checks,
audit entries and response shapes as the panel. Headers on every call:

| Header | Rule |
|---|---|
| `X-Reseller-Id` | The reseller the app user works for (24 hex characters, else 400; unknown or other ISP: 404). Required for `reseller` keys. `staff` keys may leave it out on reads (then: ISP-wide reads only) but must send it on every change (400 without) |
| `X-Actor-Id`, `X-Actor-Name` | The app user, required (400 without); audited as `<key id>:<actor id>`, name `<key> · <actor> (as <reseller code>)` |

With `X-Reseller-Id` the call gets exactly what the panel's "open reseller panel" (view-as) gives: the reseller
permissions its chain allows it (level-1-only rights such as delete and export only for a level-1 reseller that has
them ticked; `wallets.refund` and `subscribers.cancel_plan` need a tick at every level; refunds, the expiry date
and postpaid billing have the panel's limits below level 1, see [billing](billing.md)), scoped to its branch: its customers and those of resellers below it, never a sibling's or anything
above it. **Trust is the header** (owner decision D1): whoever holds the key can name any reseller of the ISP; the key
is the boundary, so keep it on the app server, rotate it if exposed.

- A suspended reseller, or one below a suspended reseller: 403 `RESELLER_SUSPENDED` on every route, reads included.
- `INTEGRATION_RESELLER_RPS` (20) calls a second per reseller per route (`X-Reseller-Id`, burst the same), in
  memory per API replica; over it 429.
- Sensitive reads (PPPoE password, KYC list, router secret) count toward the key's sensitive limits and bulk alert,
  and each writes an access-log row with the app user, the reseller (`reseller.id`, `reseller.code`) and the
  customer or router. Revealed values are never written to the audit or access log.
- Router secrets: on by default; `integration-setting --tenant <slug> --reseller-nas-secret off` turns them off for
  that ISP at once (read on every call, no restart), `on` turns them back on. Off: 403 on `nas/:id/secret`.
- KYC files: resellers do not hold `kyc.view`, so the panel's file view is not theirs. Owner exception:
  `GET customers/:id/kyc/documents/:docId/file` opens one document of a customer in the reseller's branch (sibling or
  another ISP: 404), audited `kyc.view`, access-logged with the reseller, counted as sensitive. On by default;
  `integration-setting --tenant <slug> --reseller-kyc-files off` turns it off at once (403), `on` back on.
- Money POSTs (transfer, recharge, cash entry, refund, credit note, payment link, top-up request and its decision)
  need an `Idempotency-Key` (8–100 of `A-Z a-z 0-9 . _ : -`). The answer is kept 48 h: the same key with the same
  request gets it again (header `Idempotent-Replayed: true`, nothing moves twice); the same key with a different
  request is 422 `IDEMPOTENCY_KEY_REUSED`; a second call while the first still runs is 409 (retry). Errors are not
  kept. The wallet and recharge services keep their own per-key idempotency underneath.

| Method and path | Permission | Panel route it wraps |
|---|---|---|
| `GET customers` | `subscribers.read` | `GET /subscribers` (one access-log row per customer returned) |
| `GET customers/export` | `subscribers.export` (level 1) | `GET /subscribers/export` |
| `POST customers` | `subscribers.write` | `POST /subscribers` |
| `GET customers/:id` | `subscribers.read` | `GET /subscribers/:id` |
| `PATCH customers/:id` | `subscribers.write` | `PATCH /subscribers/:id` |
| `POST customers/:id/suspend`, `…/activate`, `…/terminate` | `subscribers.write` | `POST /subscribers/:id/suspend`, `…/activate`, `…/terminate` |
| `DELETE customers/:id` | `subscribers.delete` (level 1) | `DELETE /subscribers/:id` |
| `POST customers/:id/kick` | `subscribers.kick` | `POST /subscribers/:id/kick` |
| `POST customers/:id/mac-reset` | `subscribers.write` | `POST /subscribers/:id/mac-reset` |
| `GET customers/:id/password` | `subscribers.password.reveal` | `GET /subscribers/:id/password` |
| `POST customers/:id/password` `{pppoePassword}` | `subscribers.write` | `PATCH /subscribers/:id` (password only) |
| `GET customers/:id/sessions` | `sessions.read` | `GET /subscribers/:id/sessions` |
| `GET customers/:id/kyc` | `subscribers.read` | `GET /subscribers/:id/kyc` |
| `POST customers/:id/kyc/documents` | `kyc.upload` | `POST /subscribers/:id/kyc/documents` |
| `GET sessions/live` | `sessions.read` | `GET /sessions/live` |
| `GET nas`, `GET nas/:id` | `nas.read` | `GET /nas`, `GET /nas/:id` |
| `POST nas`, `PATCH nas/:id` | `nas.write` | `POST /nas`, `PATCH /nas/:id` |
| `GET nas/:id/secret` | `nas.write` | `GET /nas/:id/secret` |
| `GET plans` | `plans.read` | `GET /plans`; `youPayPaise` and `customerPricePaise` are the named reseller's own prices before GST |
| `GET resellers`, `GET resellers/:id` | `resellers.read` | `GET /resellers`, `GET /resellers/:id` |
| `POST resellers`, `PATCH resellers/:id` | `resellers.write` | `POST /resellers`, `PATCH /resellers/:id` |
| `GET resellers/:id/branding` | `resellers.read` | `GET /resellers/:id/branding` |
| `PUT resellers/:id/branding` | `branding.manage` | `PUT /resellers/:id/branding` |
| `GET reports/:name`, `…/download` | `reports.view` | `GET /reports/:name`, `…/download` |
| `GET customers/:id/kyc/documents/:docId/file` | `subscribers.read` + setting | none (exception above) |

Every other panel route a reseller can call answers under the same path here (`subscribers/…` becomes
`customers/…`): the panel's own handler, schemas, audit and access log, with the rights and branch of
`X-Reseller-Id` (`integrations/reseller-mirror.ts`; a unit test fails when a new panel route is left uncovered).
That is: customer cancel-plan, usage, device, auth-log, CoA log, CAF, consent, portal reset, live speed, expiring and summary;
session summary, traffic, activity and lookup; billing summary and notifications; invoices (list, one, PDF, credit
note); payments (list, one, cash entry, link); recharges (list, quote, one, create, refund); wallets (list, mine,
one, ledger, report, settings, transfer, rates); top-up requests (list, ask, approve, reject, cancel); plans (one,
create, edit, Excel import and template: level 1 only); resellers (activity, suspend, activate, move, delete, logo);
panel users of the branch (list, one, add, edit) and roles; GSTR-1 and insights reports; routers (delete, history,
RADIUS target, API login, live info, interfaces, online, ping, traffic, live speed, IP pools, Hotspots and DHCP servers, RADIUS order, setup, remove script,
status, verify, auto-add); RADIUS log, summary, why, tail, router problems and address check.

Left out on purpose: tickets (Samadhan owns them); panel users' sign-in password, two-factor reset and unlock
(sign-in credentials).

Stop a key at once: `integration-disable --id <id>`; it is refused within 30 s (the API caches a key for 30 s).

Money and high-impact controls (every app key, reseller routes and the rest):

- **Money cap**: an app key may move at most `INTEGRATION_MONEY_CAP_PAISE_PER_HOUR` (50,000,000 = Rs 5,00,000) an
  hour, or its own `--money-cap-paise`: transfers, recharges, cash entries, refunds, credit notes and approved
  top-ups together. Each amount is read from what the service did (the transfer, recharge, payment or credit note it
  recorded), after the call succeeded; a failed call and a replay count nothing. Once the hour's total reaches the
  cap, every further money call is 429 `MONEY_CAP_EXCEEDED` with `Retry-After` until the hour ends; the first
  refusal of the hour is audited `integration.money_capped` and `IntegrationKeyMoneyCap` (critical) alerts. A call
  can take the total past the cap by its own amount (the amount is known only after it ran).
- **High-impact alert**: every call of these counts per key in 10 minutes: money POSTs (above, plus payment links
  and top-up requests and decisions), users add and edit, reseller suspend, activate, move and delete, wallet
  settings (unfreeze), router delete, router setup push, connecting Hotspots and DHCP servers, KYC file view, router secret, auto-add command. Past
  `INTEGRATION_HIGH_IMPACT_MAX` (30): `IntegrationKeyHighImpact` (critical, at most hourly per key) with the key
  name, its scopes, the count and the window; never a customer.
- **Top-ups**: an app user who asked for a top-up (as the child reseller) cannot approve or reject it (as the
  parent), even with the same key: 403. Another app user of the parent decides it.

What app keys leave in records: services stamp who did it (`createdBy`, `updatedBy`, `actor`, `decidedBy`,
`requestedBy`) with the key id, as they would with a user id; the audit log has the app user (`<key>:<actor>`). A
top-up request made through an app records the app user. User edits made through an app have no "own account"
(an app is never a panel user), so the app can change any branch user's roles and status that the reseller could.

## Limits, audit and alerts (every key)

| What | Limit / record |
|---|---|
| All calls | Token bucket per key: `INTEGRATION_KEY_RPS` (100) a second, `INTEGRATION_KEY_BURST` (200) at once, or the key's own `--rps` / `--burst`; over it: 429 `TOO_MANY_ATTEMPTS` with `Retry-After` |
| One customer (`customers/:id/…` routes) | `INTEGRATION_CUSTOMER_RPS` (10) a second, `INTEGRATION_CUSTOMER_BURST` (20) at once, per customer per route, all keys of the ISP together; over it: 429 `CUSTOMER_RATE_LIMITED` with `Retry-After`. Still over it 5 s in a row: refused for 30 s. The customer is the id in the path (never `X-Actor-Id`); it is counted before the lookup, so unknown ids (404) count too. Search, verify and events have no customer in the path and skip this |
| Customer sign-in `POST customers/verify` | 60 a second per key, plus per phone (10), app device (20) and end-user IP (30) per 15 minutes |
| Customer search `GET customers` | 30 per key per minute (429 with `Retry-After`); every call also counts toward the search alert below |
| Actions `POST customers/:id/kick`, `POST customers/:id/mac-reset` | 30 per key per minute for each action (429 with `Retry-After`); `X-Actor-Id` and `X-Actor-Name` required (400 without) |
| Sensitive calls: `GET customers/:id/password`, `GET customers/:id/kyc`, each open of a KYC file link | `INTEGRATION_SENSITIVE_PER_MIN` (30) per key per minute and `INTEGRATION_SENSITIVE_PER_HOUR` (300) per key per hour; over either: 429 with `Retry-After`; the first refusal in each window is audited `integration.sensitive_limited` (`perMinute` / `perHour`) |
| Audit of sensitive calls | `subscriber.password_reveal`, `kyc.links_issue`, `kyc.view`: key name and app user, client address, subscriber id; never the password or the document |
| New address | Each key keeps the 50 addresses it was used from most recently (`seen`); IPv6 counts by /64 (`2001:db8:1:2::/64`), so one host rotating inside its /64 is one address. A new one is audited `integration.new_address` (at most 10 entries per key per hour) and alerts (`IntegrationKeyNewAddress`, warning) |
| Bulk | More than 20 sensitive calls (password, KYC, KYC file opens) by one key in 10 minutes alerts (`IntegrationKeyBulkSensitive`, critical). Customer searches count apart: more than 20 in 10 minutes alerts `IntegrationKeyBulkSearch` (critical) |
| High impact | More than `INTEGRATION_HIGH_IMPACT_MAX` (30) high-impact calls by one key in 10 minutes alerts `IntegrationKeyHighImpact` (critical); see "Money and high-impact controls" |
| Money | `INTEGRATION_MONEY_CAP_PAISE_PER_HOUR` (Rs 5,00,000) per key per hour; over it 429 `MONEY_CAP_EXCEEDED`, audited `integration.money_capped`, `IntegrationKeyMoneyCap` (critical) |

The all-calls, per-customer, per-route (search, actions) and verify-per-key limits are kept in the API process's
memory: no database write per call. **They are per API replica**: with N API containers behind Caddy a client can
make up to N times each of them. The sensitive limits, both bulk alerts, the verify per-phone/device/IP limits and
the new-address and expired-key records stay in MongoDB (shared by every replica). Memory is bounded: each layer
keeps at most `INTEGRATION_LIMITER_MAX_ENTRIES` (100 000) buckets and drops one idle for 5 minutes.

Refusals are counted on the API's `/metrics` (not under `/api`, so not reachable through Caddy; scraped by the
monitoring stack as `isp-api`): `isp_integration_rate_limited_total{scope, reason}` with reason `key`, `route`,
`customer`, `cooldown`, `sensitive`, `verify` or `reseller`. No key id or customer is a label.

Each alert fires at most once per key per hour (`integration.alert` in the audit log). The API stamps the key; the
workers export `isp_integration_alert_timestamp_seconds{client, kind}` and Prometheus raises the alert for an
hour (Alertmanager → Telegram). A KYC file link counts against the key it was issued to and stops working when that
key is disabled or expired; it is not IP-locked (the app user's browser opens it).

On an alert: find the entries (`db.audit_logs.find({action: /^integration\./, "entity.id": "<key id>"})`), check
the address with the app's owner; if it is not theirs, `integration-rotate --id <id>` at once (old key stops
within 30 s), then look at what was revealed (`subscriber.password_reveal`, `kyc.view` with that key's actor id).

## Risk accepted

Owner decision: no IP-based access control for integration keys. With `INTEGRATION_IP_ALLOW_ENFORCED=false` (the
default) this applies to ALL keys, including keys with addresses listed: any staff key can reveal PPPoE passwords
and open KYC documents from any address. Whoever holds a leaked staff key can do so until it is rotated, disabled or
expires; it stays inside that key's ISP (tenant scoping is unchanged). Mitigations: one key per app, the audit trail
above, the per-key limits (30 sensitive calls a minute, 300 an hour), the new-address and bulk alerts, and optional
expiry. The IP lock is the stronger control and can be turned back on (see "IP lock (off by default)").

Phone sign-in proves nothing (no OTP until DLT): verify is limited per phone (10), app device (20) and end-user IP
(30) per 15 minutes; every attempt is audited with the phone masked. When OTP goes live, end every phone-only
session in the app and make customers sign in again.

Profiles never carry the PPPoE password, KYC files or full Aadhaar/PAN (stored masked only).

## Webhooks

`POST <url>` with JSON `{id, type, createdAt, tenantId, subject, data}` and headers `X-BharatRadius-Event`,
`X-BharatRadius-Event-Id`, `X-BharatRadius-Signature: t=<unix>,v1=<hex>`.

Check: `v1 == HMAC-SHA256(secret, "<t>.<raw body>")` (constant-time compare) and `t` within 5 minutes; dedupe on
the event id. Answer 2xx fast. Anything else is retried 30 s, 1, 2, 4 … minutes (max 1 h between tries) for 24 h,
then given up; the app catches up with `GET events?after=<last id it processed>`.

| Event | When | `data` |
|---|---|---|
| `subscriber.updated` | Anything in the profile changed (first sight too) | `{subscriberId, profile}` |
| `subscriber.status_changed` | Active / suspended / disabled / terminated, or prepaid validity ran out or was renewed | `{subscriberId, from, to}` |
| `subscriber.phone_changed` | Registered phone changed: end that customer's app session | `{subscriberId, from, to}` |
| `subscriber.deleted` | Customer deleted: end the session, erase the stored profile (DPDP) | `{subscriberId, customerNo}` |
| `payment.captured` | Gateway or cash payment captured | `{paymentId, subscriberId, amountPaise, …}` |
| `recharge.completed` | Validity extended | `{rechargeId, subscriberId, newExpiresAt, …}` |
| `nas.down` + `incident.opened` | Router silent with customers online | `{incidentId, nas, startedAt, affectedSubscriberIds, …}` |
| `nas.up` + `incident.resolved` | Router talking again | same, with `resolvedAt` |
| `auth.reject_burst` | ≥ `INTEGRATION_REJECT_BURST` (5) refused logins in `INTEGRATION_REJECT_WINDOW_SECS` (10 min) | `{subscriberId, count, reasons, lastAt}` |
| `customer.expiring` | A prepaid expiry comes within each of `INTEGRATION_EXPIRING_DAYS` (7, 3, 1) days; a new or renewed customer already inside gets the nearest. Once per customer per expiry per threshold | `{subscriberId, expiresAt, withinDays, planId}` |
| `wallet.low_balance` | A reseller wallet (not level 1) falls to its low-balance level; again only after it went back above | `{walletId, resellerId, balancePaise, thresholdPaise}` |
| `wallet.frozen` | Reconciliation froze a reseller wallet (once per freeze) | `{walletId, resellerId}` |
| `topup_request.created` | A reseller asked its parent for money | `{topupRequestId, walletId, resellerId, amountPaise, status}` |
| `topup_request.decided` | Approved, rejected or cancelled | same |
| `reseller.suspended` | A reseller was suspended | `{resellerId, at}` |

A key's webhook gets every type unless limited: `integration-webhook --id <id> --types wallet.low_balance,wallet.frozen`
(or `--types all`). The replay feed `GET events?types=…` always has every type.

Events are produced by `isp-workers` sweeps (every 10 s; routers and login failures every 60 s; wallets, top-ups and
suspensions every 30 s; expiring customers every 10 minutes), only for ISPs
with an active key. A fact never becomes two events (unique `key`), so restarts and replicas are safe.

## Outage detection (RADIUS silence)

A router is `likely_down` when it has sessions open and its newest accounting update is older than
`max(INTEGRATION_NAS_SILENCE_SECS (720), 2 × interim + 120 s)`. Routers send an interim update per session every
interim interval and a Stop when a customer drops, so silence with sessions open means the router stopped
talking. The incident lists the customers online on it at that moment and resolves when a newer packet arrives.
A router with no sessions is `unknown`, never down. Detection needs the workers running: stale sessions are
closed after 3 × interim, after which an outage that was not caught in time is no longer visible.

## Check

```bash
docker exec isp-workers wget -qO- http://127.0.0.1:4101/metrics | grep 'job="integration'
# undelivered webhooks with their last error
docker exec -i isp-mongo mongosh --quiet -u root -p "$(sudo cat /etc/isp-app/mongo_root_pw)" --authenticationDatabase admin \
  isp --eval 'db.webhook_deliveries.find({status: {$ne: "delivered"}}, {eventId:1, attempts:1, lastStatus:1, lastError:1, nextAttemptAt:1}).sort({createdAt: -1}).limit(20)'
# open outages
docker exec -i isp-mongo mongosh … isp --eval 'db.incidents.find({status: "open"}, {nasName:1, startedAt:1, affectedCount:1})'
```

Resend everything from a point: `db.webhook_deliveries.updateMany({status: "failed"}, {$set: {status: "pending",
nextAttemptAt: new Date(), createdAt: new Date()}})` (24 h retry window starts again).
