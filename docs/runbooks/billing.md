# Billing runbook (Step 3)

Money engine: `packages/db-mongo/src/billing/`. API: `apps/api/src/billing/`. Jobs: `apps/workers/src/billing.ts` + `packages/db-mongo/src/billing/jobs.ts`.

## Jobs (isp-workers, lease-based, one replica runs each)

| Job | Every | Does |
|---|---|---|
| `notifications` | 10 s | Sends queued SMS; 3 attempts (1 min, 5 min, 30 min), then `failed` |
| `postpaid-invoice` | 30 min | Invoices every postpaid subscriber for the previous IST month (one per period, pro rata for new joiners) |
| `postpaid-overdue` | 1 h | Unpaid after due → `overdue`; after due + grace → subscriber suspended (`suspendReason: overdue`, Disconnect) |
| `expiry-reminders` | 1 h (from 10:00 IST) | Prepaid reminders N days ahead, "expired" notice the next day; once per day each |
| `reconcile-wallets` | 24 h | Balance = Σ ledger, unbroken before/after chain, transfer legs, recharge entries; mismatch freezes the wallet |
| `gateway-reconcile` | 1 h | Asks Razorpay/Cashfree about open links (last 48 h) and settles paid ones; closes links older than 8 days |

Status: `docker exec isp-workers wget -qO- http://127.0.0.1:4101/metrics | grep -E 'isp_job_|isp_wallets_frozen|isp_sms_'`

## Alerts

### WalletFrozen
A wallet's stored balance no longer matches its ledger (or a transfer/recharge has missing legs). No money moves in or out of it.

1. Panel → Wallets → **Frozen** tab → open the wallet: the red line gives the reason.
2. Find the cause in the ledger (and Audit log for `wallet.*`). Never edit `wallets` or `wallet_txns` by hand.
3. Correct with an **Adjust** entry (reason mandatory) if the ledger is right and the balance was wrong, or the other way round after checking with accounts.
4. **Unfreeze** (ISP staff with wallet adjustment rights). The next nightly run checks again.

### BillingJobFailing
`isp_job_failing{job=…} == 1` for 15 min. Logs: `docker logs isp-workers --since 1h | grep -i <job>`. Jobs are idempotent: after fixing the cause the next run catches up (no manual replay).

### SmsFailing
More than 20 SMS failed after all retries in 24 h. Panel → ISP settings → Billing, gateways & SMS → **SMS log** shows the provider's answer per message. Usual causes: wrong API key, sender ID / template not approved on DLT, provider balance.

## Payment gateways

- Keys: ISP settings → Billing → Payment gateways. Secrets are stored encrypted and never shown again.
- Webhook URLs are shown there; set them in the Razorpay / Cashfree dashboards with the same secret.
- A webhook is only trusted after its signature checks out **and** the gateway API confirms the link is paid.
- Lost webhook: the hourly `gateway-reconcile` settles it. Duplicate webhook: answered 200, nothing happens.
- A reseller's customer paying online: the amount tops up that reseller's wallet, then the recharge debits the reseller's wallet price (PRD §15 item 1 default).

## SMS (RapidSMS)

Settings → SMS: the provider's HTTP GET URL with placeholders `{apiKey} {sender} {entityId} {templateId} {to} {message}`, API key, 6-letter sender ID, optional success pattern (e.g. `^OK`). Each template is pasted exactly as approved on DLT with `{#var#}` placeholders, in the order the settings page lists.

## Money rules (for support questions)

- Prepaid renewal: new expiry = max(now, current expiry) + validity days, ending 23:59:59 IST.
- Recharge with another plan while days are left, customers of a reseller below level 1: the new period starts now and the unused days of the old plan end, however it is paid and whoever recharges (panel, integration API, portal, payment links). A payment link follows this on the day it is paid, also when it was opened before the plan changed. The recharge window, the payment link window and the portal say how many days end. When the new end date is earlier than the old one, an online customer is reconnected once. The same plan adds its days (so does a bulk renewal, which never changes the plan). Customers of level 1 and of the ISP keep their days with any plan.
- A recharge debits only the wallet of the level that performs it. *Prepaid top-up* model (default): its wallet price per plan, default MRP. *Revenue share* model: the share % its parent set × plan MRP (excl. GST), half up to the paisa. Set per child reseller on its Prices tab by the parent (staff for level 1).
- A reseller below level 1 can't charge a direct child less than it pays itself for that plan, by wallet price or revenue share: the save is refused with its own cost. ISP staff and level 1 may set any price. Prices already below the parent's cost (its own price went up later, or staff set them) stay and keep charging; the parent sees them marked *Below your cost* on the Prices tab.
- Customer prices: each reseller sets its own for the plans assigned to it, on *My business → My prices*, with `resellers.write` or `recharges.override`. Recharges, bulk renewals, payment links and the customer portal use the price of the reseller that owns the customer. Its own wallet price is read-only.
- Top-up requests: a reseller asks the wallet directly above (Wallets → *Request top-up*); the parent approves (a normal transfer, idempotent per request, may change the amount) or rejects with a reason; the requester may withdraw while waiting; at most 5 waiting per wallet.
- Recharge popup edits (`recharges.override`: ISP Admin, Reseller Owner): customer total incl. GST (whole rupees) and valid-until (ends 23:59:59 IST), with a reason. Only the invoice, cash payment and expiry change; the wallet debit stays price/share × periods. Resellers may shorten the period but not extend it beyond what they paid for; staff may set any date after the period start. Recorded on the recharge (`override`: quoted → set) and in the audit log.
- Recharges are refused with "Insufficient Wallet Balance" when the balance (plus credit limit) is short; nothing is deducted.
- A recharge of a suspended or disabled customer makes it active, however it was paid (staff, reseller, bulk renewal, online, integration API). A terminated customer stays terminated until staff activate it.
- Refund: REFUND ledger entry, credit note, old plan and expiry put back if it was the latest recharge. Older recharges refunded before it are skipped: the customer returns to the state before them, unless the date was changed by hand (or the plan cancelled) in between. Refunding an older recharge alone leaves the plan and date as they are. If that recharge had activated a suspended or disabled customer who is still active, the old status and reason come back and the customer is disconnected. Nothing is deleted.
- Who can refund: anyone with `wallets.refund` (*Reverse & refund*). Resellers get it by a tick at every level, only from a parent that has it; it is never inherited. ISP staff and level 1 can refund any recharge. Below level 1 only within 24 hours, while the customer's expiry is still the one this recharge set and there is no later recharge, and only when a wallet in the reseller's own branch paid (not online, not staff cash). Credit notes on invoices: ISP staff and level 1 only.
- Cancel plan (`subscribers.cancel_plan`, given like `wallets.refund`: own tick at every level, never inherited): ends a running prepaid plan now, with a reason, and disconnects the customer. No wallet, invoice or payment changes; status, plan and login stay. A later recharge starts a new period from that day. Refused for postpaid, terminated, or no running plan. Audited as `subscriber.cancel_plan` with the reason and the old expiry. To return the money, refund the recharge instead.
- Expiry date by hand: ISP staff and level 1 can extend it; shortening it or removing the plan also needs `subscribers.cancel_plan`. Below level 1 the date of an existing customer is read-only (panel and integration API); only a recharge extends it.
- Days only from a recharge (below level 1, panel and integration API): a new customer with a plan is saved as already expired and nothing is charged; sending an expiry date or postpaid billing is refused. A first plan for a customer without a date, or moving a postpaid customer without a date to prepaid, also saves it as expired. Existing postpaid customers stay postpaid and can be edited; changing the plan of a customer who has one but no date does not end it. ISP staff, level 1 and the Excel import are not limited.
- Another plan (below level 1, panel and integration API): while a prepaid period is running the plan changes only in a recharge. An expired customer can be given another plan and stays expired. ISP staff and level 1 change it as before.
- Invoice numbers: `PREFIX/2627/00001`, consecutive per financial year; CGST+SGST when the customer's state is the ISP's GST state, otherwise IGST.

## Run a billing job by hand

```bash
cd ~/isp-platform
C="docker compose -f deploy/ubuntu/app/docker-compose.yml exec api node dist/cli.js"
$C run-job reconcile-wallets                                   # balance = Σ ledger for every wallet
$C run-job postpaid-invoice --at 2026-12-01T10:00:00+05:30     # bill last month as if it were the 1st
$C run-job postpaid-overdue --at 2026-12-11T10:00:00+05:30     # past due (7th) + grace (3 days)
```

`--at` only changes the clock the job sees; use it on staging only.
