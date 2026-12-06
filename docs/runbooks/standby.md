# Standby server (acs-prod) — live database copy

Plan: `docs/ha/` (HA Part 1, "Foundation and live copy"). This runbook covers the live copy only; automatic failover
comes in HA Parts 3–4.

| | Primary: br-prod (V-Connect) | Standby: acs-prod (NetForChoice) |
|---|---|---|
| Public address | 151.158.118.179 (1:1 NAT, in and out; private 172.18.33.179) | 154.49.142.251 |
| Tunnel `isp-wg` | 10.98.0.1 | 10.98.0.2 |
| Tunnel default (`standby-listens`) | dials out to 154.49.142.251:51820 (keepalive 25 s) | listens UDP 51820, ufw only from 151.158.118.179 |
| Tunnel fallback (`primary-listens`) | listens UDP 51820, ufw only from 154.49.142.251 | dials out to 151.158.118.179:51820 |
| PostgreSQL 18 | Primary; slot `standby`; `hostssl replication` from 10.98.0.2 | Streaming replica (read-only), `~postgres/.pgpass` |
| FreeRADIUS | Normal | Answers logins from the replica; accounting → `/var/log/freeradius/radacct/isp-spool/detail` |
| MongoDB `rs-isp` | Member `mongo-a:27017` (primary) | Member `mongo-b:27017`: hidden, priority 0, votes 0 |
| App (api, workers, web) | Running | Not running (`app-up.sh` refuses on the standby) |

Tunnel addresses: 10.98.0.0/24. 10.98.0.3 (witness laptop) and 10.98.0.4 (Windows server) are reserved for HA Parts
2–3. 10.99.0.0/24 is the CHR lab (`deploy/ubuntu/lab/chr-lab.sh`, `brlab0` on acs-prod) and must not be used for the
tunnel: `wg_up` refuses a tunnel subnet that another interface already holds.

br-prod's public address defaults to 151.158.118.179 in `deploy/ubuntu/standby/common.sh`; override with
`PRIMARY_PUBLIC_IP=<ip>` (or the third argument of `join`). 43.227.186.101 (br-prod's NAT before 1:1) is obsolete.

On the replica: simultaneous-use is not enforced (its `radacct` stops when the primary fails), `stale`, `partitions`
and `events` timers skip, the auth log is not written.

## Provider ports (once, per server)

| Server | Provider panel | Open inbound |
|---|---|---|
| acs-prod 154.49.142.251 | NetForChoice | UDP 51820 from 151.158.118.179 (default tunnel mode; ticket pending). Already open: UDP 1812/1813/11812/11813, TCP 8089 |
| br-prod 151.158.118.179 | V-Connect | Only for `primary-listens`: UDP 51820 from 154.49.142.251 |

Test UDP 51820 before step 4 (listening side first):
`sudo tcpdump -ni any udp port 51820` on the listener, then from the other host
`echo hello-from-br-prod | nc -u -w1 <listener-public-ip> 51820`. Nothing arrives → the provider still blocks it: use
`primary-listens` (below) or wait for the ticket.

## Apply order (once)

Scripts: `deploy/ubuntu/standby/`. Run from the repo checkout (`~/isp-platform`, `git pull` first) on each host.
Destructive scripts dry-run by default; read the output, then add `--apply`.

| # | Host | Step | Downtime |
|---|---|---|---|
| 0 | both | Owner checks first: routers' `/radius` lists for 154.49.142.251 (task 1.1); UDP 51820 test above | none |
| 1 | acs-prod | `retire-stale.sh` — stop the old stack on 20 Nov data | acs-prod RADIUS off (stale anyway) |
| 2 | br-prod | `collation-migrate.sh` — `radius` to builtin `C.UTF-8`, quiet hour | logins + accounting pause ~1–3 min |
| 3 | acs-prod | `standby-setup.sh init` | none |
| 4 | br-prod | `primary-setup.sh` (tunnel, replication slot, bundle), quiet hour | FreeRADIUS restart, seconds |
| 5 | — | copy the bundle br-prod → acs-prod | none |
| 6 | acs-prod | `standby-setup.sh clean` | none |
| 7 | acs-prod | `standby-setup.sh join` | none |
| 8 | acs-prod | `standby-setup.sh mongo` | none |
| 9 | br-prod | `mongo-join.sh`, quiet hour | API reconnects, seconds |
| 10 | acs-prod | `radius-ufw.sh` — ufw RADIUS rules = current routers | none |
| 11 | both | Standby login test (task 1.10), quiet hour | br-prod RADIUS off 2 min |

### 1. acs-prod — retire the stale stack

```bash
sudo bash deploy/ubuntu/standby/retire-stale.sh            # shows what stops and what stays
sudo bash deploy/ubuntu/standby/retire-stale.sh --apply
```

Stops and disables containers `isp-api`, `isp-workers`, `isp-web` (restart policy `no`), unit `freeradius` and the
RADIUS timers `isp-radius-{nas-watch,events,stale,partitions}@production.timer` and `isp-radius-probe.timer` (the probe
would otherwise hit the stopped FreeRADIUS every minute and the old monitoring would send RADIUS-down alerts).
Never touches GenieACS (`acs-*`), `isp-walled-garden`, monitoring, `isp-mongo` or PostgreSQL; `freeradius-staging`
and its `@staging` timers (CHR lab) only with `--include-staging`. Refuses on any host not named `acs-prod` and on a
host that already joined.

Verify: `docker ps --format '{{.Names}}'` shows only `acs-*`, `isp-walled-garden`, monitoring, `isp-mongo`;
`systemctl is-active freeradius` → `inactive`; `systemctl list-timers 'isp-radius-*'` shows no `@production` timer.
Rollback: the commands printed at the end (also in `/etc/isp-standby/retire-stale.<time>.env`), e.g.
`docker update --restart=unless-stopped isp-api && docker start isp-api`, `systemctl enable --now freeradius`,
`systemctl enable --now isp-radius-probe.timer`.

### 2. br-prod — collation migration (before any replica exists)

```bash
sudo bash deploy/ubuntu/standby/collation-migrate.sh            # preflight + plan
sudo bash deploy/ubuntu/standby/collation-migrate.sh --apply    # quiet hour
```

See [Collation migration](#collation-migration) below: silence Alertmanager first. Verify: `sudo -u postgres psql -XtAc "SELECT datname,
datlocprovider, datlocale FROM pg_database WHERE datname LIKE 'radius%'"` → `radius|b|C.UTF-8`, `radius_old|c|`;
`sudo /opt/isp-radius/scripts/probe.sh run` passes; new rows in `radacct` within 5 min;
`systemctl list-timers 'isp-radius-*'` shows the timers scheduled again.
Rollback: `sudo bash deploy/ubuntu/standby/collation-migrate.sh --rollback --apply`.

### 3. acs-prod — keys and packages

`sudo bash deploy/ubuntu/standby/standby-setup.sh init` → prints the `primary-setup.sh` command (adds the PGDG
repository for PostgreSQL 18). Verify: `ls /etc/isp-standby/` shows `wg.key wg.pub age.key`. Rollback: none needed.

### 4. br-prod — primary side (quiet hour)

```bash
sudo bash deploy/ubuntu/standby/primary-setup.sh <standby-wg-key> 154.49.142.251 <standby-age-key>
# NetForChoice still blocks UDP 51820: sudo TUNNEL_MODE=primary-listens bash … (same arguments)
```

install.sh restarts FreeRADIUS for a few seconds; PostgreSQL only reloads. Writes `~/standby-bundle.tar.age` (secrets,
encrypted for the standby's key only) and prints its own WireGuard key and the exact `join` command.
Verify: `sudo wg show isp-wg` (peer configured), `sudo -u postgres psql -XtAc "SELECT slot_name FROM
pg_replication_slots"` → `standby`, `grep 10.98.0.2 /etc/postgresql/18/main/pg_hba.conf`.
Rollback: `systemctl disable --now wg-quick@isp-wg`; `SELECT pg_drop_replication_slot('standby');`; rerun
`install.sh production` with `STANDBY_PEER=`.

### 5. Copy the bundle

`scp` `~/standby-bundle.tar.age` to acs-prod. Delete it from both hosts after step 7.

### 6. acs-prod — remove the old isp-platform data

`clean` deletes `/etc/isp-*`, including `/etc/isp-radius/production.allow` with hand-added RADIUS allow entries (e.g.
`103.170.81.119 owner-test`). Save them first; step 10 puts them back:

```bash
sudo awk '$2 !~ /^db-/ && $1 !~ /^#/ && NF' /etc/isp-radius/production.allow | tee ~/production.allow.keep
```

Then: `sudo CONFIRM=yes bash deploy/ubuntu/standby/standby-setup.sh clean` (final backup in
`/var/backups/isp-standby-clean/`; other Docker projects such as GenieACS are not touched).
Verify: `pg_lsclusters` empty; `docker ps` shows `acs-*` only (plus monitoring if separate).
Rollback: restore from `/var/backups/isp-standby-clean/<time>/` (`pg_dumpall.sql.gz`, `mongo.archive.gz`, `etc.tgz`).

### 7. acs-prod — tunnel, replica, FreeRADIUS

```bash
sudo bash deploy/ubuntu/standby/standby-setup.sh join ~/standby-bundle.tar.age <primary-wg-key>
# same TUNNEL_MODE as step 4, e.g. sudo TUNNEL_MODE=primary-listens bash … join …
```

Third argument: br-prod's public address, default 151.158.118.179. In `standby-listens` mode ufw allows UDP 51820 only
from it; any older `isp-standby wireguard` rule (e.g. for 43.227.186.101) is replaced.
Verify:

```bash
ping -c3 10.98.0.1                                                     # acs-prod → br-prod over the tunnel
sudo bash deploy/ubuntu/standby/standby-setup.sh status                # replica, streaming, lag
# br-prod:
ping -c3 10.98.0.2
sudo -u postgres psql -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication"   # 10.98.0.2 | streaming
```

Rollback: `systemctl stop freeradius postgresql@18-main; systemctl disable --now wg-quick@isp-wg` on acs-prod, then
step 4's rollback on br-prod.

### 8–9. MongoDB

acs-prod: `sudo bash deploy/ubuntu/standby/standby-setup.sh mongo`.
br-prod, quiet hour (isp-mongo is recreated: API and workers reconnect within seconds):
`sudo bash deploy/ubuntu/standby/mongo-join.sh`.
Verify (br-prod): `docker exec isp-mongo sh -c 'mongosh --quiet -u root -p "$(cat /etc/mongo/root_pw)"
--authenticationDatabase admin --eval "rs.status().members.forEach(m => print(m.name, m.stateStr))"'` →
`mongo-a:27017 PRIMARY`, `mongo-b:27017 SECONDARY`; API `/healthz` ok (the script checks it).
Rollback (br-prod): `rs.remove("mongo-b:27017")`; on acs-prod `docker compose -f deploy/ubuntu/app/docker-compose.yml
stop mongo`.

### 10. acs-prod — RADIUS firewall = current routers

After `join` the replica's `nas` table is current. Report first, check that the hand-added entries saved before
step 6 show as `ADD` (or `OK`), then apply:

```bash
sudo bash deploy/ubuntu/standby/radius-ufw.sh --keep-file ~/production.allow.keep            # report; exit 1 = out of sync
sudo bash deploy/ubuntu/standby/radius-ufw.sh --keep-file ~/production.allow.keep --apply
```

`--keep-file` entries are allowed and written back to `/etc/isp-radius/production.allow`, so later
`nas-allow.sh` runs keep them. Without it, a hand entry missing from `production.allow` would be reported as `DEL`.

Before `join` (stale local data), export the list on br-prod and pass it:
`sudo bash deploy/ubuntu/standby/radius-ufw.sh --export > nas.txt` (br-prod), copy, then
`sudo bash deploy/ubuntu/standby/radius-ufw.sh --nas-file nas.txt --keep-file ~/production.allow.keep [--apply]`
(acs-prod).
Only rules on UDP 1812,1813 with an `isp-radius` comment are managed (added first, stale ones removed after); pg,
WireGuard, syslog and hand-made rules are never touched. Hand-added entries in `/etc/isp-radius/production.allow` stay.
Verify: report exits 0 and lists Bharta Nas, Boss Net, City broadband, extrem, The IndiaNet as `OK`.
Rollback: `ufw status numbered`, re-add a removed router with `nas-allow.sh production add <ip> <name>`.

### 11. Standby login test (task 1.10, quiet hour)

Routers need 154.49.142.251 as a second `/radius` entry (same secret, `timeout=1s`) for this; only on the routers
used for the test.

```bash
# br-prod
sudo systemctl stop freeradius
# log in a test PPPoE user on a router that lists acs-prod second; then on acs-prod:
sudo tail -n 5 /var/log/freeradius/radacct/isp-spool/detail    # accounting lands in the spool
# br-prod, within 2 minutes
sudo systemctl start freeradius
```

Pass: the test user logs in and its accounting is in acs-prod's spool.

## Tunnel mode switch (NetForChoice never opens UDP 51820)

```bash
sudo bash deploy/ubuntu/standby/tunnel.sh status                         # either host
# V-Connect forwards inbound UDP 51820 to br-prod, then:
sudo bash deploy/ubuntu/standby/tunnel.sh primary-listens                # br-prod first (listener)
sudo bash deploy/ubuntu/standby/tunnel.sh primary-listens                # then acs-prod
```

Back to the default once NetForChoice opens the port: `tunnel.sh standby-listens` on acs-prod first, then br-prod.
The `isp-standby wireguard` ufw rule moves to the listening side and allows only the other server's public address.
Tunnel addresses, PostgreSQL and MongoDB do not change; replication resumes once the handshake is back
(`ping 10.98.0.2` from br-prod).

## Collation migration

`deploy/ubuntu/standby/collation-migrate.sh` moves `radius` (or `--instance staging`) from the OS (libc) collation
to PostgreSQL's builtin `C.UTF-8` provider, so sorting and text indexes are identical on Ubuntu 26.04 and 24.04. One
time, on the primary, before `primary-setup.sh` (it refuses while a replica or replication slot exists). New databases
created by `install.sh` already use builtin `C.UTF-8` (PostgreSQL 17+).

What `--apply` does: preflight (PostgreSQL ≥ 17, `C.UTF-8` OS locale, free disk ≥ 3 × database + 1 GB, no replica) →
stop the active `isp-radius-{nas-watch,events,stale,partitions}@<instance>.timer` (and `isp-radius-probe.timer` for
production) and wait up to 60 s for their running jobs — they write as the `postgres` superuser, which a connection
limit does not stop; if a job does not finish, the script restarts the timers and stops before any change → stop
FreeRADIUS and `isp-workers`, block new connections → count rows per table → `pg_dump` to
`/var/backups/isp-radius/collation-radius-<time>.pgdump` → `CREATE DATABASE radius_new` (builtin `C.UTF-8`,
`template0`) → `pg_restore` → re-apply owner, grants and per-database settings (`ALTER DATABASE … SET`,
`ALTER ROLE … IN DATABASE … SET` from `pg_db_role_setting`; `pg_dump` carries none of them; the role-wide
`app.pw_key` of `fr_radius` is unaffected) → compare row counts, functions, indexes, constraints, `radius_nas_hash()`
→ `ANALYZE` the new database (planner statistics are not in a dump) → rename `radius` → `radius_old`,
`radius_new` → `radius` (the original connection limit is kept and recorded for rollback) → log in as `fr_radius`
(`radius_pw_key()`) and `app_radius` → start FreeRADIUS, workers and exactly the timers that were running.

Any failure before the rename leaves `radius` untouched and restarts what was stopped. A failed login test renames
back (new copy kept as `radius_failed_<time>`). A second run does nothing (already builtin); it refuses while
`radius_old` exists next to a non-builtin `radius`.

**Behaviour change:** after the migration, `ORDER BY` on text in PostgreSQL is code-point order: all capitals before
lowercase (`Zeta` before `alpha`), and accented letters after `z`. Equality, `LIKE`, unique indexes and logins are
unaffected; only sort order changes. Check any panel list or report that is sorted by SQL on names (usernames, NAS
names); sort case-insensitively in the API (or `ORDER BY lower(name)`) where users expect alphabetical order.

**Alerts during the window:** FreeRADIUS is down for about 1–3 minutes, so `RadiusDown`, `RadiusLoginProbeFailing`
and related alerts can fire. Silence them for the window before `--apply`:

```bash
docker exec isp-alertmanager amtool --alertmanager.url=http://127.0.0.1:9093 silence add \
  alertname=~'Radius.*|AppHealthFailing|OutboxErrors' --duration=20m --comment='collation migration'
docker exec isp-alertmanager amtool --alertmanager.url=http://127.0.0.1:9093 silence query   # note the ID
# afterwards, if done early: … silence expire <ID>
```

```bash
sudo bash deploy/ubuntu/standby/collation-migrate.sh --rollback [--apply]   # put radius_old back with its connection limit (writes since are kept aside)
sudo bash deploy/ubuntu/standby/collation-migrate.sh --drop-old [--apply]   # after 7 days
```

## Check

```bash
# standby
sudo bash deploy/ubuntu/standby/standby-setup.sh status
sudo bash deploy/ubuntu/standby/tunnel.sh status
# primary
sudo -u postgres psql -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication"
sudo -u postgres psql -c "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots"
cat /var/lib/prometheus/node-exporter/isp_standby.prom
```

## Alerts

| Alert | Meaning | Action |
|---|---|---|
| `StandbyPgDisconnected` | No WAL stream for 5 min | Standby: `standby-setup.sh status`, `systemctl status postgresql@18-main wg-quick@isp-wg`; `tunnel.sh status` (handshake age) |
| `StandbyPgLag` | Replay > 60 s behind | Standby disk/CPU; long queries on the replica |
| `StandbySlotWalHigh` | Primary keeps > 5 GB WAL for the standby | Fix the standby soon. At 10 GB the slot is invalidated: re-copy (below) |
| `StandbyMongoUnhealthy` / `StandbyMongoLag` | Member not SECONDARY / > 60 s behind | `docker logs isp-mongo` on both; tunnel |
| `StandbyStatusStale` | Metrics timer stopped | `systemctl status isp-standby-status.timer` |

## Re-copy the PostgreSQL replica

When the slot was invalidated or the replica is broken. On the standby:

```bash
sudo systemctl stop postgresql@18-main
sudo -u postgres bash -c 'mv /var/lib/postgresql/18/main /var/lib/postgresql/18/main.broken'
sudo -u postgres install -d -m 0700 /var/lib/postgresql/18/main
sudo -u postgres pg_basebackup -D /var/lib/postgresql/18/main -X stream -S standby -R -P \
  -d "host=10.98.0.1 user=replicator sslmode=verify-ca sslrootcert=/etc/isp-radius/tls/ca.crt"
sudo systemctl start postgresql@18-main && sudo rm -rf /var/lib/postgresql/18/main.broken
```

If the slot is gone on the primary: `SELECT pg_create_physical_replication_slot('standby');` first.

## Undo

- MongoDB (primary): `rs.remove("mongo-b:27017")`.
- PostgreSQL (primary): `SELECT pg_drop_replication_slot('standby');` then rerun install.sh with `STANDBY_PEER=`.
- Tunnel: `systemctl disable --now wg-quick@isp-wg` on both; `ufw status numbered` and delete the `isp-standby
  wireguard` / `isp-standby pg replication` rules.
- Old acs-prod stack: `retire-stale.sh` rollback commands (only until `clean` ran).
- Collation: `collation-migrate.sh --rollback --apply` (while `radius_old` exists).
