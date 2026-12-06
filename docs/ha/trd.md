# TRD: Bharat Radius high availability

Version 1.0 · 6 Dec 2026 · Implements `claude/ha-prd-2026-12-06.md` · Repo baseline `main` @ `c0f81f5`

## 1. Current state (measured 6 Dec)

| | br-prod | acs-prod | Windows | Laptop |
|---|---|---|---|---|
| Provider | V-Connect | NetForChoice | NetForChoice | Owner's home |
| Address | 151.158.118.179 (in and out, 1:1 NAT live) | 154.49.142.251 | to confirm | behind home NAT |
| OS | Ubuntu 26.04 | Ubuntu 24.04 | Windows | Ubuntu |
| CPU / RAM / disk free | 8 / 18 GB / 434 GB | 4 / 7.8 GB / 54 GB | ? / 64 GB / 1 TB | — |
| RAM in use | 2.5 GB | 2.8 GB (old stack + GenieACS ~0.9 GB) | — | — |
| PostgreSQL | 18.6, `radius` 130 MB, libc `en_US.UTF-8` | 16.15, old data (last accounting 20 Nov) | — | — |
| Mongo | `mongo:8.0`, ~200 MB | old `isp-mongo`; GenieACS `acs-mongo` | — | — |
| Load | 297 online sessions, 5 routers | — | — | — |

- **Link:** br-prod to acs-prod round trip is 1.5 ms (public addresses).
- **Tunnel:** absent. UDP 51820 is blocked upstream of acs-prod.
- **Lab clash:** acs-prod's `brlab0` holds 10.99.0.1/24, which is the address `common.sh` gives the tunnel.

## 2. Target architecture

| Component | br-prod | acs-prod | Laptop (witness) | Windows |
|---|---|---|---|---|
| FreeRADIUS | active | active | — | — |
| API, workers, web, Caddy | active | active (hot) | — | — |
| PostgreSQL 18 (Patroni) | primary or replica | replica or primary | — | — |
| Consul server (Patroni lease) | voter | voter | voter | — |
| Mongo 8.0 replica set `rs-isp` | `mongo-a`: data, vote, priority 2 | `mongo-b`: data, vote, priority 1 | `mongo-w`: data, vote, priority 0 | `mongo-x`: data, **no vote**, priority 0, hidden |
| rsyslog collector + seal | yes | yes | — | — |
| Monitoring (Prometheus + Alertmanager) | yes, watches both | yes, watches both | blackbox probes of both | — |
| Backups / archives | from the current primary | from the current primary | — | off-site copy target |

- **WireGuard full mesh:** br-prod, acs-prod and the laptop, with the laptop dialling out to both. Windows connects over WireGuard for Windows.
- **Tunnel subnet:** **10.98.0.0/24** (br-prod .1, acs-prod .2, laptop .3, Windows .4), replacing the 10.99.0.x constants in `common.sh`.

**Change from the audit's 5-vote Mongo design.** Mongo allows only one arbiter by default. With arbiters, `w: majority` writes also stall when a data-bearing member is down. Three data-bearing voters with no arbiter keep writes flowing whenever any one site is lost. The laptop holds about 200 MB of data on an encrypted disk.

## 3. Part 1: foundation and live copy

1. **Stop the stale stack on acs-prod:** `isp-api`, `isp-workers`, `isp-web` and FreeRADIUS on the old data (after checking routers' `/radius`). GenieACS (`acs-*`), the walled garden and monitoring keep running.
2. **Address change to 151.158.118.179:** Bharta Nas API firewall and `api` user address, other router allow-lists, acs-prod ufw (keep only the new address), integration allow-lists.
3. **Tunnel:**
   - change `PRIMARY_WG` and `STANDBY_WG` to 10.98.0.1 and 10.98.0.2 (and add a laptop peer later);
   - NetForChoice opens UDP 51820 inbound. If they don't, reverse the roles: the standby dials out and br-prod listens.
4. **Collation:**
   - create `radius` again with `LOCALE_PROVIDER builtin`, `BUILTIN_LOCALE 'C.UTF-8'`, `TEMPLATE template0`;
   - `pg_dump` and restore, swap names, re-apply per-database role settings (`app.pw_key` for `radius_app`);
   - re-check stored functions, then restart FreeRADIUS. Window: about 10 min, with sessions staying up.
   - Pin the locale in `install.sh` for future clusters.
5. **Apply PR #129** in runbook order (init, primary-setup, bundle, clean, join, mongo, mongo-join), with the new source address and subnet.
   - Verify: `pg_stat_replication` shows `streaming`, `rs.status()` is healthy, and a standby login test passes.
6. **acs-prod ufw RADIUS rules** match the current `nas` list (Bharta Nas, Boss Net, City broadband, extrem, The IndiaNet).

## 4. Part 2: safety nets

| Item | Design |
|---|---|
| Secrets parity | br-prod publishes an age-encrypted bundle (`app_keys.env`, RADIUS envs, Mongo keyfile and users, `settings.env`, CA) to acs-prod on change and daily. Both export SHA-256 fingerprints as metrics, and `SecretsMismatch` alerts. `app-up.sh` refuses to start when keys are missing and never generates keys unless run with `--init` on a fresh primary |
| PostgreSQL point-in-time recovery | pgBackRest (with PG 18 support) to an S3-compatible repo (B2 or an Indian store per O-11). `archive_mode=on` and `archive_timeout=60` on both servers. Weekly full and daily differential backups taken from the replica. 14-day retention, repo encryption on |
| Mongo point-in-time recovery | Oplog sized for at least 48 h. Hourly oplog slice from a secondary, age-encrypted with both recipients, to off-site storage and the Windows copy. Nightly `mongodump --oplog` kept |
| Recovery kit | Second age recipient (offline key) added to the backup, log and oplog encryption. Kit: age keys, B2 credentials, SOPS owner key, pgBackRest cipher pass |
| Monitoring | Prometheus and Alertmanager on both servers, each scraping both over the tunnel. The laptop runs blackbox probes of both public endpoints. Telegram from each, with duplicates suppressed |
| Payments | Link creation stores `purpose` (tenant, subscriber, plan or invoice, amount) in Razorpay `notes` and Cashfree link notes, and in the local record. `gateway-reconcile` gains a by-time mode: Razorpay payments listed by `from`/`to`, Cashfree PG Reconciliation by date range. Daily at 03:30, and on demand with a window |
| Latency | Per-route request-duration histograms in the API. FreeRADIUS response-time stats. `pg_stat_statements`, plus Mongo slow-query log at 100 ms |

## 5. Part 3: Mongo automatic majority

- **Members:**
  - `mongo-a` (br-prod): priority 2, 1 vote.
  - `mongo-b` (acs-prod): priority 1, 1 vote, no longer hidden.
  - `mongo-w` (laptop): priority 0, 1 vote.
  - `mongo-x` (Windows): priority 0, 0 votes, hidden.
- **Keyfile and TLS:** shared through the secrets bundle.
- **App URI:** lists all members with `replicaSet=rs-isp`. Reads come from the primary by default; reference data may use `nearest`.
- **Write concern:** `w: majority` (already the default in the repo), so a money write is on two voters.
- **Drills:** stop `mongo-a`, then `mongo-b`, then `mongo-w`. Cut the tunnel to the laptop.

## 6. Part 4: PostgreSQL automatic failover

- **Consul:** 3 servers (br-prod, acs-prod, laptop) on the tunnel, with ACLs on and gossip encrypted.
- **Patroni** on br-prod and acs-prod, scope `isp-radius`:
  - `synchronous_mode: true` (not strict) and `synchronous_commit: remote_apply`;
  - `use_pg_rewind: true`; `maximum_lag_on_failover` 1 MB;
  - TTL 30 s and loop_wait 10 s, with watchdog (`softdog`) on.
- **Clients:**
  - API and workers use a libpq multi-host string (both tunnel addresses) with `target_session_attrs=read-write`.
  - FreeRADIUS uses two SQL instances: `sql_read` (local, any state) for authorize, and `sql_write` (multi-host, read-write) for accounting and the auth log.
- **Accounting:** always to the local detail spool (`isp_acct_spool`). A detail reader replays it in order to `sql_write`, so link blips are absorbed.
- **Auth log:** `linelog` to a local file, bulk-loaded every 5 s.
- **Migration:**
  1. Rehearse in the lab first.
  2. Bring the existing PG 18 cluster under Patroni on br-prod (bootstrap from the existing data directory).
  3. Re-create acs-prod as a Patroni replica.
  4. Retire `standby-setup.sh`'s manual replica logic.
- **Spool and the standby FreeRADIUS mode** remain as the degraded path when no primary can be reached.

## 7. Part 5: active-active front, logs and efficiency

- **Health endpoint** `/healthz/primary`: 200 only where the local PostgreSQL and Mongo are primary; cached for 5 s. The link is only 1.5 ms, so a later option is `/healthz/ready` on both for true 50/50 panel traffic.
- **Cloudflare:**
  - zone moved from Vercel (records recreated first, website records DNS-only to Vercel);
  - Load Balancer with pool br-prod and pool acs-prod, failover steering, 15 s HTTPS monitor on `/healthz/primary`, proxied.
  - **Fallback:** the witness job updates the Vercel A record through the API (TTL 60 s).
- **Caddy:** certificates by DNS-01 (Cloudflare plugin) on both servers. The origin accepts 443 only from Cloudflare ranges (plus the monitoring addresses).
- **Routers:**
  - managed `/radius` entries for both servers (roles `primary` and `standby`, comment `isp-radius`), order per router from `nas_devices.haPreferredServer`;
  - CoA allow rules include both server addresses;
  - CHR-020 leaves unchanged entries alone;
  - `RADIUS_PUBLIC_HOSTS` holds both addresses.
- **Logs:**
  - two RouterOS remote logging actions (both servers);
  - rsyslog plus daily seal and hash chain on both, 7–14 days local on acs-prod;
  - the primary ships sealed days off-site;
  - the heartbeat re-pointing job is dropped.
- **Efficiency:**
  - outbox uses a Mongo change stream with a 30 s fallback poll (replacing `POLL_MS = 1000`);
  - in-memory cache of plans, tariffs, settings and NAS lists, invalidated on change;
  - dashboards precomputed every minute;
  - N+1 removal and indexes from `pg_stat_statements` and the Mongo profiler;
  - bulk writes in workers.

## 8. Failure behaviour

| Event | RADIUS | Panel | PostgreSQL | Mongo |
|---|---|---|---|---|
| br-prod lost | Its half of the routers fall back after 1 s | Cloudflare moves to acs-prod | acs-prod + laptop hold the lease, acs-prod is promoted in ≤ 60 s | `mongo-b` elected |
| acs-prod lost | Its half fall back to br-prod | No change | Sync waiting dropped | Majority holds |
| Laptop lost | — | — | Majority holds (2/3) | Majority holds |
| br-prod ↔ NetForChoice link cut | Routers use what they reach | Follows the primary | The side with the laptop keeps the lease; the other demotes | Same |
| NetForChoice site lost | acs-prod routers fall back | No change | br-prod + laptop | `mongo-a` + `mongo-w` |
| V-Connect site lost | br-prod routers fall back | Moves to acs-prod | acs-prod + laptop | `mongo-b` + `mongo-w` |

## 9. Ports (all cluster traffic inside WireGuard)

| Port | Where | From |
|---|---|---|
| UDP 51820 | acs-prod (and br-prod if reversed) | peers |
| UDP 1812/1813, 3799 (CoA) | both | routers (allow-list) |
| UDP 514 | both | routers |
| TCP 443 | both | Cloudflare ranges + monitors |
| TCP 5432, 8008 (Patroni REST), 8300–8302 (Consul), 27017 | tunnel only | peers |

## 10. Observability (new alerts)

- `PrimaryUnreachable`, `ReplicaLagHigh` (> 10 s), `SyncStandbyMissing`, `PatroniNoLeader`, `ConsulQuorumLost`
- `MongoNoPrimary`, `MongoMajorityLagHigh`
- `WitnessOffline` (5 min)
- `SecretsMismatch`, `WalArchiveFailing`, `OplogSliceMissing`
- `StandbyAnsweringWhilePrimaryHealthy`
- `SwapActive` (acs-prod)
- `RadiusLatencyHigh` (p95 > 50 ms), `ApiLatencyHigh` (p95 > 500 ms)

## 11. Capacity

Full stack on acs-prod after failover is about 4–4.5 GB of 7.8 GB. Container memory limits:
- Mongo cache 1 GB;
- PostgreSQL `shared_buffers` 1 GB;
- API 768 MB, workers 256 MB, web 256 MB;
- GenieACS capped at 1.2 GB in total.

Set `vm.swappiness=10`. Load-test 2× today's peak (600 sessions plus panel traffic) on acs-prod alone in Part 5.

## 12. Rollback per part

| Part | Rollback |
|---|---|
| 1 | Restart the old acs-prod services. The collation swap keeps `radius_old` for 7 days |
| 2 | Additive; disable timers |
| 3 | Reconfigure back to `mongo-b` hidden, 0 votes |
| 4 | Stop Patroni and start PostgreSQL directly from the same data directory. Keep `standby-setup.sh` until Part 5 sign-off |
| 5 | Cloudflare LB off, restore the single A record, router order back to br-prod first |
