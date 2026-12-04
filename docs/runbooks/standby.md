# Standby server (acs-prod) — live database copy

Plan: project doc `claude/outage-plan-2026-12-04.md`. This runbook covers the live copy only; promotion and failback
come in a later change.

| | Primary (br-prod) | Standby (acs-prod) |
|---|---|---|
| Tunnel | `isp-wg` 10.99.0.1, dials out (keepalive 25 s) | `isp-wg` 10.99.0.2, listens UDP 51820 |
| PostgreSQL 18 | Primary; slot `standby`; `hostssl replication` from 10.99.0.2 | Streaming replica (read-only), `~postgres/.pgpass` |
| FreeRADIUS | Normal | Answers logins from the replica; accounting → `/var/log/freeradius/radacct/isp-spool/detail` |
| MongoDB `rs-isp` | Member `mongo-a:27017` (primary) | Member `mongo-b:27017`: hidden, priority 0, votes 0 |
| App (api, workers, web) | Running | Not running (`app-up.sh` refuses on the standby) |

On the replica: simultaneous-use is not enforced (its `radacct` stops when the primary fails), `stale`, `partitions`
and `events` timers skip, the auth log is not written.

## Setup (once)

Scripts: `deploy/ubuntu/standby/`. Run from the repo checkout (`~/isp-platform`) on each host.

1. **Standby** — keys and packages (adds the PGDG repository for PostgreSQL 18):
   `sudo bash deploy/ubuntu/standby/standby-setup.sh init` → prints the `primary-setup.sh` command.
2. **Primary**, quiet hour (install.sh restarts FreeRADIUS for a few seconds; PostgreSQL only reloads):
   `sudo bash deploy/ubuntu/standby/primary-setup.sh <standby-wg-key> 154.49.142.251 <standby-age-key>`
   Writes `~/standby-bundle.tar.age` (secrets, encrypted for the standby's key only) and prints its own WireGuard key.
3. Copy the bundle to the standby (`scp`). Delete it from both hosts after step 5.
4. **Standby** — remove the old isp-platform data (final backup in `/var/backups/isp-standby-clean/`; other Docker
   projects such as GenieACS are not touched): `sudo CONFIRM=yes bash deploy/ubuntu/standby/standby-setup.sh clean`
5. **Standby** — tunnel, replica, FreeRADIUS:
   `sudo bash deploy/ubuntu/standby/standby-setup.sh join ~/standby-bundle.tar.age <primary-wg-key>`
   (third argument: the address the primary's traffic arrives from; default 43.227.186.101 until 1:1 NAT.)
6. **Standby** — empty MongoDB member: `sudo bash deploy/ubuntu/standby/standby-setup.sh mongo`
7. **Primary**, quiet hour (isp-mongo is recreated: API and workers reconnect within seconds):
   `sudo bash deploy/ubuntu/standby/mongo-join.sh`
8. Routers (later, with promotion): `/radius` entry 1 = 154.49.142.251, same secret, `timeout=1s`.

## Check

```bash
# standby
sudo bash deploy/ubuntu/standby/standby-setup.sh status
# primary
sudo -u postgres psql -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication"
sudo -u postgres psql -c "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots"
cat /var/lib/prometheus/node-exporter/isp_standby.prom
```

## Alerts

| Alert | Meaning | Action |
|---|---|---|
| `StandbyPgDisconnected` | No WAL stream for 5 min | Standby: `standby-setup.sh status`, `systemctl status postgresql@18-main wg-quick@isp-wg`; `wg show` (handshake age) |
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
  -d "host=10.99.0.1 user=replicator sslmode=verify-ca sslrootcert=/etc/isp-radius/tls/ca.crt"
sudo systemctl start postgresql@18-main && sudo rm -rf /var/lib/postgresql/18/main.broken
```

If the slot is gone on the primary: `SELECT pg_create_physical_replication_slot('standby');` first.

## Undo

- MongoDB (primary): `rs.remove("mongo-b:27017")`.
- PostgreSQL (primary): `SELECT pg_drop_replication_slot('standby');` then rerun install.sh with `STANDBY_PEER=`.
- Tunnel: `systemctl disable --now wg-quick@isp-wg` on both.
