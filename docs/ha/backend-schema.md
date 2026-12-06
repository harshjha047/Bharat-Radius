# Backend schema changes: Bharat Radius high availability

Version 1.0 · 6 Dec 2026 · Applies to `claude/BACKEND_SCHEMA (3).md` and repo `main` @ `c0f81f5`
Proposed names are marked *(proposed)*. Existing names are as found in the repo.

## 1. PostgreSQL `radius` database

### 1.1 Database-level change (Part 1)

| Item | Now | Target |
|---|---|---|
| Locale provider | libc `en_US.UTF-8` | **builtin `C.UTF-8`** |
| Creation | inherited from the OS | explicit `LOCALE_PROVIDER builtin`, `BUILTIN_LOCALE 'C.UTF-8'`, `TEMPLATE template0` |
| Per-database role settings | `app.pw_key` set on `radius_app` | re-applied after restore (not carried by `pg_dump`) |
| Old database | — | `radius_old`, kept 7 days, then dropped |

Effect: text sorting becomes code-point order (capitals before lowercase) in any SQL `ORDER BY` on names. The API should sort case-insensitively where the UI expects it.

### 1.2 Extensions (Part 2)

| Extension | Purpose |
|---|---|
| `pg_stat_statements` | Query cost ranking (needs `shared_preload_libraries`) |
| `amcheck` | Nightly index check on the replica |

### 1.3 Table changes

| Table | Change | Part | Why |
|---|---|---|---|
| `radacct` | add `handled_by text` *(proposed)*: `br-prod` / `acs-prod` | 4 | Shows which server took each session; drives `StandbyAnsweringWhilePrimaryHealthy` |
| `radpostauth` (auth log) | add `handled_by text` *(proposed)* | 4 | Same |
| `radpostauth` | loaded in batches (COPY) from a local file instead of a per-login insert | 4 | Cuts writes during reconnect storms |
| `nas` | no change. Mongo `nas_devices` stays the source; the outbox syncs | — | — |

`radius_acct()` and `radius_log_auth()` take the server name from a per-server FreeRADIUS setting. Partitions and functions are otherwise unchanged.

### 1.4 Replication and cluster objects (infrastructure, not app schema)
- **Patroni** owns the replication slots. The manual `standby` slot is removed at the Part 4 migration.
- **Leftover `windows_standby` slot:** drop it if present and inactive.

## 2. Mongo `rs-isp`

### 2.1 Replica set configuration (Part 3)

| Member | Host (tunnel) | Votes | Priority | Hidden |
|---|---|---|---|---|
| `mongo-a` | br-prod 10.98.0.1 | 1 | 2 | no |
| `mongo-b` | acs-prod 10.98.0.2 | 1 | 1 | no |
| `mongo-w` | laptop 10.98.0.3 | 1 | 0 | no |
| `mongo-x` | Windows 10.98.0.4 | 0 | 0 | yes |

- **Write concern:** `w: majority` (already the default).
- **Oplog:** at least 48 h.

### 2.2 Changes to existing collections

| Collection | Change | Part | Why |
|---|---|---|---|
| `payments` | add `purpose` *(proposed)*: `{ tenantId, subscriberId?, planId?, invoiceId?, amount, currency }`, written when the link is created and mirrored into gateway link notes | 2 | Settle a payment even if its local record never replicated |
| `payments` | index `{ tenantId: 1, gateway: 1, createdAt: -1 }` | 2 | By-time reconciliation |
| `nas_devices` | add `haPreferredServer` *(proposed)*: `'br-prod' \| 'acs-prod'` | 5 | Half-and-half RADIUS order per router |
| `nas_devices` | add `radiusEntriesVerifiedAt` *(proposed)*: date | 5 | Panel shows both managed `/radius` entries verified |
| `_jobs` | add `lastRunHost` *(proposed)*: string | 4 | Shows which server ran each job; checks for duplicates after failover |
| `outbox` | no field change. Consumed by change stream, with polling as fallback | 5 | — |
| `recharges`, `wallet_txns`, `wallet_transfers` | none (idempotency keys already unique) | — | — |

### 2.3 New collections *(proposed)*

| Collection | Key fields | Indexes | Retention | Part |
|---|---|---|---|---|
| `gateway_sync_cursors` | `tenantId`, `gateway` (`razorpay`/`cashfree`), `lastFetchedTo`, `lastRunAt`, `lastResult` | unique `{tenantId, gateway}` | permanent | 2 |
| `reconcile_runs` | `kind` (`gateway`/`wallet`/`resync`/`after-failover`), `window {from,to}`, `startedAt`, `finishedAt`, `host`, `counts {checked, fixed, flagged}`, `flagged[]` | `{kind, startedAt: -1}` | 180 days (TTL) | 2 |
| `ha_events` | `type` (`promotion`, `demotion`, `rejoin`, `fence`, `witness-offline`, `secrets-mismatch`), `host`, `at`, `details` | `{at: -1}`, `{type, at: -1}` | 2 years | 4 |
| `resync_requests` | `scope` (`all`/`since`), `since`, `entities[]`, `requestedBy`, `status`, `progress` | `{status, createdAt}` | 90 days (TTL) | 2 |
| `dashboard_summaries` | `tenantId`, `resellerId?`, `metrics {online, active, expiringToday, revenueToday, …}`, `computedAt` | unique `{tenantId, resellerId}` | overwritten | 5 |

The settings for these new collections are created by `packages/db-mongo/src/migrations.ts` (new numbered migrations), following the existing pattern.

## 3. Configuration and environment

| Key | Where | Value / purpose | Part |
|---|---|---|---|
| `HA_NODE_NAME` *(proposed)* | both servers | `br-prod` / `acs-prod`: tags `handled_by`, `lastRunHost`, `ha_events.host` | 2 |
| `DATABASE_URL` | API, workers | multi-host: `10.98.0.1,10.98.0.2`, `target_session_attrs=read-write` | 4 |
| `MONGO_URI` | API, workers | all members, `replicaSet=rs-isp` | 3 |
| `RADIUS_PUBLIC_HOSTS` *(proposed, replaces single `RADIUS_PUBLIC_HOST`)* | API | `151.158.118.179,154.49.142.251`: CoA source check, router setup links | 5 |
| `PRIMARY_WG` / `STANDBY_WG` | `deploy/ubuntu/standby/common.sh` | `10.98.0.1` / `10.98.0.2` (from 10.99.0.x) | 1 |
| `WITNESS_WG` *(proposed)* | `common.sh` | `10.98.0.3` | 3 |
| Cloudflare token (LB pool edit) / Vercel token (DNS record) | witness only, SOPS | front-door switching fallback | 5 |
| pgBackRest repo and cipher | both servers, secrets bundle | point-in-time recovery | 2 |
| Recovery age public key | backup, log and oplog scripts | second recipient | 2 |

## 4. Data flow summary

| Data | Source of truth | Copies | Confirmed when |
|---|---|---|---|
| Wallets, recharges, payments, subscribers, plans | Mongo primary | 2 voters + Windows | majority (2 voters) |
| RADIUS tables (`radcheck`-style views, `nas`, plans) | PostgreSQL, filled from Mongo by the outbox | Patroni replica | applied on the replica (`remote_apply`) |
| Accounting (`radacct`) | PostgreSQL primary | replica | applied on the replica. Spooled locally first on each server |
| Auth log | PostgreSQL primary | replica | batched every 5 s |
| Router syslog / NAT | files on both servers | off-site sealed days | sealed daily, hash-chained |
