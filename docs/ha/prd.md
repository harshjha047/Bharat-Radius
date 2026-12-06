# PRD: Bharat Radius high availability (two-server failover)

Version 1.0 · 6 Dec 2026 · Owner: Harsh (BharatRadius) · Status: draft for approval
Companion docs: `claude/ha-trd-2026-12-06.md`, `claude/ha-backend-schema-2026-12-06.md`, `claude/ha-implementation-plan-2026-12-06.md`. Evidence: `claude/standby-audit-2026-12-06.md`.

## 1. Problem

All of BharatRadius runs on one server, br-prod (V-Connect): RADIUS, the panel, payments and the databases. If it dies:
- subscribers who reconnect can't log in;
- the panel, recharges and payments stop;
- recovery today means building a new server from backups, which takes 3–6 hours and can lose up to 24 hours of data.

A standby server exists (acs-prod, NetForChoice), but on 6 Dec it had **no live copy**. The setup (PR #129) was never applied, and acs-prod is still running the old system on data from 20 Nov.

## 2. Goal

If either server dies completely, the other serves everyone **without anyone acting**, with current data, and no user is inconvenienced.

## 3. Users and what they must experience

| User | Must experience during a server failure |
|---|---|
| Subscriber (PPPoE) | No disconnection. Reconnects succeed. Correct speed, plan and expiry |
| Reseller / ISP admin | Panel back within 60 s (Cloudflare) or 3 min (DNS fallback). No recharge or payment lost or doubled |
| End customer paying online | Payment credited exactly once, even if made seconds before the failure |
| Owner / ops | Telegram alert within 1 min. No manual step needed to recover. Clear status of which server is primary |
| Legal / compliance | No gap in router syslog and NAT logs. 3-year retention intact |

## 4. Success measures

| Measure | Target |
|---|---|
| Subscriber login availability | 99.99 % per month; no failure lasting more than 2 s per request during a failover |
| Panel downtime per server failure | ≤ 60 s with Cloudflare LB (≤ 3 min with DNS fallback) |
| Confirmed money writes lost at failover | 0 |
| Database promotion time | ≤ 60 s, automatic |
| Two writable primaries at once | Never (drill-verified) |
| Restore to any point in time | PostgreSQL ≤ 5 min loss within 14 days; Mongo ≤ 1 h loss within 7 days |
| Log gap when one server dies | 0 |
| Monthly drill | Passes 3 months in a row before calling the project done |

## 5. Scope: five parts

| Part | Name | What users get |
|---|---|---|
| 1 | Foundation and live copy | A real, current copy on acs-prod. Old stale system removed. Backup logins work if br-prod's RADIUS fails |
| 2 | Safety nets | Nothing unrecoverable: point-in-time backups, offline recovery kit, identical secrets, each server watching the other, payments always matchable |
| 3 | Mongo automatic majority | Money data (wallets, recharges, payments) confirmed on two servers; Mongo picks its own primary |
| 4 | PostgreSQL automatic failover | RADIUS data fails over by itself in under 60 s with zero loss; cut-off server stops writing on its own |
| 5 | Active-active front, logs and go-live | Both servers serve traffic every day; panel switches automatically; logs on both servers; lower database load; drills |

## 6. Requirements

### Part 1: Foundation and live copy
- **FR-1.1** acs-prod stops serving stale data. The old API, workers, web and FreeRADIUS on 20 Nov data are stopped before anything else.
- **FR-1.2** Every router, API allow-list and third-party allow-list accepts br-prod's new outgoing address 151.158.118.179.
- **FR-1.3** The tunnel between the servers works (UDP 51820 open) and uses an address range that clashes with nothing (not 10.99.0.0/24, which the lab uses).
- **FR-1.4** The `radius` database uses OS-independent sorting (built-in `C.UTF-8`) before any copy is made.
- **FR-1.5** A continuous live copy of PostgreSQL and Mongo exists on acs-prod. acs-prod's FreeRADIUS answers logins from it.
- **FR-1.6** Nothing unidentified runs on production (the `funny_pare` container).

### Part 2: Safety nets
- **FR-2.1** Secrets and settings are identical on both servers at all times. A mismatch alerts. A server never generates new keys on its own.
- **FR-2.2** PostgreSQL archives continuously, so it can be restored to any minute (14 days). Mongo oplog is archived hourly (7 days). Archiving continues automatically from whichever server is primary.
- **FR-2.3** Backups open with either of two keys. The recovery key exists only offline, in two places.
- **FR-2.4** Each server monitors the other, and an outside point (the laptop) monitors both. Every alert reaches Telegram even if one server is dead.
- **FR-2.5** Every payment link carries what it pays for (tenant, subscriber, plan or invoice, amount). Payments are reconciled against Razorpay and Cashfree **by time** daily and at every failover.
- **FR-2.6** Response times are measured per API route and for RADIUS, and the slowest database queries are visible.

### Part 3: Mongo automatic majority
- **FR-3.1** Three voting copies: br-prod, acs-prod and the tie-breaker laptop. Windows keeps an extra non-voting copy.
- **FR-3.2** A money write is confirmed only when two voting copies hold it.
- **FR-3.3** Mongo elects a new primary automatically when one voter is lost. A cut-off primary steps down by itself.

### Part 4: PostgreSQL automatic failover
- **FR-4.1** A failover manager promotes acs-prod automatically within 60 s when br-prod is lost, and only if acs-prod is fully caught up.
- **FR-4.2** A server that loses the majority stops accepting writes before the other side may take over. Nothing depends on a provider powering a server off.
- **FR-4.3** Commits wait until the copy has applied them (zero loss). If the copy is down, waiting stops automatically so the panel never freezes.
- **FR-4.4** The app, workers and FreeRADIUS always reach "whichever server is primary" without reconfiguration.
- **FR-4.5** A returning server rejoins as the copy automatically.

### Part 5: Active-active front, logs and go-live
- **FR-5.1** RADIUS on both servers: half the routers list br-prod first, half acs-prod first. CoA works from both servers.
- **FR-5.2** The panel, API and pay page run on both servers. Cloudflare Load Balancing sends traffic only to healthy servers and moves it in seconds.
- **FR-5.3** Routers send syslog and NAT logs to both servers. Each keeps a sealed, hash-chained copy. The primary ships sealed days off-site.
- **FR-5.4** Database requests are kept low: accounting spool, batched auth log, outbox push (no 1 s polling), cached reference data, no N+1 queries, precomputed dashboards.
- **FR-5.5** Drills (kill each server, cut the link, kill the tie-breaker, fail back) pass, then run monthly.

### Non-functional
- **NFR-1** No Ubuntu version change on either server.
- **NFR-2** acs-prod is not resized (4 vCPU / 8 GB): it must carry the full load alone for 72 h with CPU < 70 %, RAM < 85 %, no sustained swapping.
- **NFR-3** No step needs V-Connect or NetForChoice action during an incident.
- **NFR-4** Server-side response targets: RADIUS login < 20 ms; accounting reply < 10 ms; panel read p95 < 150 ms; panel write p95 < 250 ms.
- **NFR-5** All inter-server traffic is encrypted (WireGuard). Database and cluster ports are never public.
- **NFR-6** New running cost ≤ about $12/month (Cloudflare LB $5; Lightsail witness $7 only if the laptop proves unreliable).

## 7. Decisions already made

| Decision | Choice |
|---|---|
| Failover mode | Automatic (manual promotion rejected: it can't meet the goal) |
| Fencing | Majority vote with self-demotion. No provider power-off |
| Tie-breaker | Owner's Ubuntu laptop (UPS, always on). Lightsail Mumbai if its uptime shows gaps |
| Windows server (NetForChoice, 1 TB / 64 GB) | Non-voting Mongo copy, off-site backup copy, spare Mongo capacity |
| Front door | Cloudflare DNS + Load Balancing. Vercel DNS API switch as fallback |
| Writes | Single writer per database. No multi-master |
| Logs | Both servers collect |
| Recovery keys | Offline only: owner + one trusted person. Not on any server |

## 8. Risks

| Risk | Mitigation |
|---|---|
| Both servers are 1.5 ms apart, very likely the same city or data centre. A site-wide disaster takes out both | Off-site point-in-time backups (Part 2). Confirm each server's location with the providers |
| Laptop offline at the moment of a failure leaves no automatic failover | UPS, no sleep, a "witness offline" alert. Move to Lightsail if needed |
| Part 4 changes how live PostgreSQL is run | Lab rehearsal, quiet-hour window, rollback plan |
| NetForChoice keeps UDP 51820 blocked | Ticket. Fallback: reverse the tunnel (br-prod listens, needs V-Connect inbound UDP) |
| Data residency (O-11) forbids storage abroad | Same design with an Indian S3-compatible store |

## 9. Open questions

| # | Question | Needed by |
|---|---|---|
| O-1 | NetForChoice opening UDP 51820 inbound on 154.49.142.251 | Part 1 |
| O-2 | Evening-peak numbers for br-prod | Part 1 (final capacity sign-off) |
| O-3 | Which routers list 154.49.142.251 in `/radius` today | Part 1, before stopping old FreeRADIUS |
| O-4 | What the `funny_pare` container on br-prod is | Part 1 |
| O-5 | Cloudflare move confirmed | Part 5 |
| O-6 | Laptop: UPS, hostname, SSH user | Part 3 |
| O-7 | Second recovery-key holder | Part 2 |
| O-8 | O-11 data residency answer | Part 2 |
| O-9 | Repo write access for Claude | Part 1 code changes |
| O-10 | Each server's data-centre city and building | Risk register |

## 10. Out of scope
- Multi-master databases.
- A third full application server.
- Moving GenieACS off acs-prod.
- Changing providers.
- Anycast or a dedicated hardware load balancer.
