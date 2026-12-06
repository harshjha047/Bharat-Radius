# Implementation plan: Bharat Radius high availability

Version 1.0 · 6 Dec 2026 · Implements `claude/ha-prd-2026-12-06.md` / `claude/ha-trd-2026-12-06.md`
**Owner** = Harsh (servers, providers, decisions) · **Dev** = Claude via repo PRs (needs write access, O-9)

## Overview

| Part | Name | Weeks | Downtime | Depends on |
|---|---|---|---|---|
| 1 | Foundation and live copy | 1 | ~10 min collation window + short Mongo blip | O-1 (UDP 51820), O-3, O-9 |
| 2 | Safety nets | 1 | none | Part 1; O-7, O-8 |
| 3 | Mongo automatic majority | 0.5 | seconds (reconfigure) | Parts 1–2; O-6 (laptop) |
| 4 | PostgreSQL automatic failover | 1.5–2 | one quiet-hour window, 15–30 min (logins continue) | Part 3 |
| 5 | Active-active front, logs, go-live | 1–1.5 | none (rolled out per router) | Part 4; O-5 (Cloudflare) |

**Total:** about 5–6 weeks. Each part ends with its acceptance tests passing before the next starts.

---

## Part 1: Foundation and live copy

| # | Task | Who | Acceptance |
|---|---|---|---|
| 1.1 | Check each router's `/radius` list for 154.49.142.251 | Owner | List recorded |
| 1.2 | Stop old `isp-api`, `isp-workers`, `isp-web` and FreeRADIUS on acs-prod (GenieACS stays) | Owner (Dev gives commands) | `docker ps` shows only `acs-*`, monitoring, walled garden; FreeRADIUS inactive |
| 1.3 | Update br-prod's address to 151.158.118.179 everywhere: Bharta Nas API firewall and `api` user, other routers, integrations; remove the 43.227.186.101 ufw rule on acs-prod | Owner | Panel reaches every router's API |
| 1.4 | Identify `funny_pare` on br-prod; remove it, or name and limit it | Owner | No unnamed or unlimited containers |
| 1.5 | NetForChoice ticket: UDP 51820 inbound on 154.49.142.251. Re-run the nc/tcpdump test | Owner | `hello-from-br-prod` received |
| 1.6 | PR: tunnel subnet 10.98.0.0/24 in `common.sh`; locale pinned in `install.sh` | Dev | CI green, merged |
| 1.7 | Collation migration of `radius` to builtin `C.UTF-8` (quiet hour) | Owner + Dev live | Logins and accounting work; `radius_old` kept |
| 1.8 | Apply PR #129 in runbook order with the new address and subnet | Owner + Dev live | `pg_stat_replication` shows `streaming`; `rs.status()` healthy; tunnel ping OK |
| 1.9 | acs-prod ufw RADIUS rules match the current `nas` list | Dev (script) + Owner | All 5 routers allowed |
| 1.10 | Standby login test: stop br-prod FreeRADIUS for 2 min in a quiet hour, log in via acs-prod | Owner | Test user logs in. Accounting lands in the spool |
| 1.11 | Evening-peak measurement of both servers | Owner | Numbers in the audit doc |

**Rollback:** restart the old acs-prod services; rename `radius_old` back; `standby-setup.sh` undo section.

---

## Part 2: Safety nets

| # | Task | Who | Acceptance |
|---|---|---|---|
| 2.1 | PR: secrets bundle sync (on change + daily), fingerprint metrics, `SecretsMismatch` alert, `app-up.sh` never generates keys without `--init` | Dev | Rotating a secret on br-prod clears the mismatch within one cycle |
| 2.2 | Decide the off-site store per O-11 (B2 or an Indian S3-compatible store) | Owner | Bucket + keys exist |
| 2.3 | PR: pgBackRest point-in-time recovery (archive on both servers, backups from the replica, alerts) | Dev | Restore to a timestamp in a scratch database succeeds |
| 2.4 | PR: Mongo oplog slices hourly + oplog ≥ 48 h + copy to Windows | Dev | Restore nightly dump + slices to a timestamp succeeds |
| 2.5 | Recovery kit: offline age key generated on an offline laptop, second recipient added, two sealed copies | Owner (Dev gives steps) | Decrypt test from the sealed kit passes |
| 2.6 | PR: monitoring on both servers scraping each other; Telegram from both; new HA alerts (TRD §10) | Dev | Stopping either server's monitoring still alerts from the other |
| 2.7 | PR: payment `purpose` on links + by-time gateway reconcile (Razorpay, Cashfree) + `gateway_sync_cursors`, `reconcile_runs` | Dev | A payment whose local record is deleted is found and settled once |
| 2.8 | PR: on-demand Mongo-to-PostgreSQL resync job (`resync_requests`) | Dev | A forced drift is corrected |
| 2.9 | PR: API latency histograms, FreeRADIUS stats, `pg_stat_statements`, Mongo slow log | Dev | Grafana shows p50/p95 per route |
| 2.10 | Windows server: install WireGuard for Windows, prepare disk for the backup copy | Owner | Tunnel to both servers up |

**Rollback:** all additive; disable the timers or revert the PRs.

---

## Part 3: Mongo automatic majority

| # | Task | Who | Acceptance |
|---|---|---|---|
| 3.1 | Laptop: UPS for the laptop and router, no sleep, disk encryption, automatic updates at a fixed hour | Owner | Checklist done |
| 3.2 | PR + run: laptop joins WireGuard (10.98.0.3, dials out to both) | Dev + Owner | Pings to both servers over the tunnel |
| 3.3 | PR + run: `mongo-w` (laptop) and `mongo-x` (Windows) join; `mongo-b` voting, unhidden; priorities per schema doc | Dev + Owner | `rs.status()`: 3 voters healthy, Windows hidden copy in sync |
| 3.4 | `WitnessOffline` and `MongoNoPrimary` alerts | Dev | Alert fires when the laptop is unplugged |
| 3.5 | Drills: stop each voter in turn; cut the laptop link | Owner + Dev | A primary always exists; money writes succeed; no data loss |

**Rollback:** reconfigure `mongo-b` back to hidden with 0 votes, and remove `mongo-w` and `mongo-x`.

---

## Part 4: PostgreSQL automatic failover

| # | Task | Who | Acceptance |
|---|---|---|---|
| 4.1 | PR: Consul servers on br-prod, acs-prod and the laptop (tunnel only, ACLs, gossip encryption) | Dev | `consul members` shows 3 alive; quorum survives losing one |
| 4.2 | PR: Patroni config (sync mode, `remote_apply`, rewind, watchdog), install scripts, runbook | Dev | Lab rehearsal passes |
| 4.3 | Lab rehearsal on the CHR lab or staging: bootstrap from an existing cluster, failover, rejoin, rollback | Dev + Owner | All four steps documented with timings |
| 4.4 | PR: API and workers use the multi-host PostgreSQL string | Dev | App survives a switchover with no restart |
| 4.5 | PR: FreeRADIUS `sql_read` (local) / `sql_write` (primary), accounting always via spool reader, auth log batched, `handled_by` columns | Dev | Accounting continues through a 30 s tunnel cut; no duplicates |
| 4.6 | Production migration window (quiet hour): br-prod under Patroni, acs-prod re-created as a Patroni replica | Owner + Dev live | Patroni shows leader br-prod, sync standby acs-prod |
| 4.7 | Drills: kill br-prod PostgreSQL; cut the V-Connect ↔ NetForChoice link; restore br-prod | Owner + Dev | Promotion ≤ 60 s; never two writable primaries; br-prod rejoins on its own |

**Rollback:** stop Patroni and run PostgreSQL directly from the same data directory. Keep the PR #129 replica scripts until Part 5 sign-off.

---

## Part 5: Active-active front, logs and go-live

| # | Task | Who | Acceptance |
|---|---|---|---|
| 5.1 | Move DNS to Cloudflare (records recreated first, website DNS-only to Vercel) | Owner (Dev gives the record list) | Website and panel resolve correctly |
| 5.2 | PR: `/healthz/primary`; Caddy DNS-01 certificates on both; origin 443 limited to Cloudflare | Dev | Both servers serve valid HTTPS |
| 5.3 | Cloudflare Load Balancer (2 pools, failover steering, 15 s monitor) + Vercel API fallback job on the witness | Owner + Dev | Stopping br-prod's app moves panel traffic in < 60 s |
| 5.4 | PR: app hot on both servers (remove the standby refusal in `app-up.sh`), `RADIUS_PUBLIC_HOSTS`, managed standby `/radius` role, CoA allow rules for both, CHR-020 covers the standby entry | Dev | Router setup verifies both entries; CoA works from both |
| 5.5 | Router rollout: half the routers acs-prod first (`haPreferredServer`), one router at a time | Owner | Each router: logins on both, CoA OK |
| 5.6 | PR + run: dual log collection (two RouterOS logging actions), seal on both, 7–14 days local on acs-prod, primary ships off-site; remove the heartbeat job from the plan | Dev + Owner | Kill either server: no log gap |
| 5.7 | PR: outbox change stream, reference-data cache, dashboard summaries, top-10 query fixes, bulk writes | Dev | Mongo query count and p95 latency drop versus the Part 2 baseline |
| 5.8 | Load test acs-prod alone at 2× peak | Owner + Dev | CPU < 70 %, RAM < 85 %, no swapping, latency targets met |
| 5.9 | Full drills: kill br-prod, kill acs-prod, cut the link, kill the witness, fail back | Owner + Dev | PRD §4 targets met |
| 5.10 | Update runbooks (provider and host names N11, new standby/HA runbook), schedule the monthly drill | Dev | Docs merged; drill on the calendar |
| 5.11 | Remove the PR #129 manual promote design and the old acs-prod PostgreSQL 16 cluster | Dev + Owner | Clean state |

**Rollback:** Cloudflare LB off with a single A record; routers back to br-prod first; app on acs-prod stopped.

---

## Today's checklist (before Part 1 proper)
1. Raise the NetForChoice ticket for UDP 51820 (1.5).
2. Check routers' `/radius` lists (1.1), then stop the stale stack on acs-prod (1.2).
3. Test Bharta Nas from the panel after the address change (1.3).
4. Tell me what `funny_pare` is (1.4).
5. Evening-peak numbers (1.11).
6. Give repo write access (O-9) so 1.6 can be merged.

## Tracking
Each task becomes a GitHub issue labelled `ha-part-N`, with acceptance as its checklist. A part closes only when every acceptance item is ticked and the part's drill is recorded in `ha_events`.
