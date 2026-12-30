# Compliance logs: archive, NAT logs, IP lookup (WP 4.6)

Not legal advice: retention below is the owner's choice (11 Nov 2026) pending the lawyer (O-11).

| Rule | Asks for | We keep |
|---|---|---|
| DoT licence (internet access) | Subscriber log-in/log-out details, ≥ 2 years | RADIUS sessions (`radacct`): never deleted; login attempts (`radpostauth`): 1,100 days |
| DPDP Rules 2025, r. 6 (in force 13 May 2027) | Processing logs + personal data ≥ 1 year; access control, monitoring | Archive 3 years; audit log (changes) indefinitely; access log (who viewed a customer) 1,100 days |
| CERT-In directions 2022 | Logs of all ICT systems 180 days, in India; NTP-synced clocks | Archive 3 years: last 60 days on the VPS (India); every finished day also compressed in Backblaze B2, not encrypted (outside India; owner's decision 18 Nov 2026; ask O-11); `ClockNotSynced` alert |

## What is archived

`/var/log/isp-archive/` on the VPS (root:isp-archive, 0750; nobody else can read it):

| Folder | Source |
|---|---|
| `nat/<router-ip>/` | `<day>.flow.log`: connection records (`ISPFLOW` lines, from the router's Traffic Flow / IPFIX): start, end, customer, public and destination address, bytes. `<day>.log`: older NAT log (`ISPNAT` lines), start only |
| `routers/<router-ip>/` | Router syslog: PPPoE logins/logouts, router logins, errors |
| `radius/<program>/` | FreeRADIUS production and staging |
| `app/<container>/` | API, workers, web, MongoDB, walled garden (Docker journald driver) |
| `host/auth/`, `host/system/` | SSH/sudo logins; everything else on the server |

Files are named by the day they were written. Syslog lines carry this server's receive time (NTP). Connection records
carry the router's own start and end time, so every router needs a working NTP client (`RouterClockOff`).

**Connection records** (`isp-flow.service`, UDP 4739): the router reports each direction separately and long connections
in pieces; the collector joins them to **one line per connection** and writes it when the connection is over:

- 3 minutes without traffic = over (RouterOS' own UDP limit). A TCP connection that goes on after a longer silence
  gets another line.
- A connection that uses exactly the same addresses and ports as one that ended less than 3 minutes before is joined to it.
- A connection of more than 3 minutes may still be running, because the router reports only every 30 minutes: it is
  written up to 35 minutes after its last report, and shows as *Still open* until then.
- A connection longer than 24 hours gets a line every 24 hours.
- The router first reports a connection 15 s after its last packet, or after 30 minutes while it runs: before that nobody
  can find it here.
- From then until it is written it is in memory and, every minute, in `nat/<router-ip>/.open`, so the panel finds it. A
  restart continues from there. After a crash up to one minute of records can be missing.
- Disk full: nothing is cut or dropped, records wait in memory (`FlowWriteFailed`) and are written when there is space.
- Only routers in `/etc/isp-logs/routers.allow` are accepted. IPv6 is not recorded.

**Daily seal** (`isp-logs-maint.timer`, 00:20): each finished day file is gzip-compressed, made read-only, and its SHA-256 written to `MANIFEST/<date>.sha256`. Each manifest starts with the hash of the previous one, so editing or deleting any sealed file or manifest is detectable. Manifests also go into the encrypted nightly backup. Files older than 3 years (1,096 days) are deleted; nothing newer is ever deleted, even when the disk fills (you get `LogArchiveDiskLow` instead).

```bash
sudo /opt/isp-logs/logs-maint.sh verify      # "archive verified" or what changed
sudo du -sh /var/log/isp-archive/*           # size per kind
```

**Disk:** one line per customer connection (NAT log ~250 bytes, connection record ~170; ~25–45 compressed). Rough guide: 1,000 customers ≈ 100–150 MB/day compressed ≈ 110–160 GB for 3 years, more than this VPS has free. Watch `isp_logarchive_free_bytes` in Grafana; add a disk or a bucket (O-18, Indian region) before it runs low.

## Setup (once, on the VPS)

```bash
cd ~/isp-platform && git pull
sudo bash deploy/ubuntu/logs/logs-setup.sh          # rsyslog + journald forwarding + timers + connection records; prints OK
sudo bash deploy/ubuntu/app/app-up.sh               # containers switch to the journald log driver; API gets the NAT archive
sudo bash deploy/ubuntu/monitoring/mon-up.sh        # new alerts
ls /var/log/isp-archive/app/                        # isp-api, isp-workers, … appear within a minute
```

## Adding a router (at its cutover)

1. Provider firewall: inbound **UDP 514** (logs) and **UDP 4739** (connection records) from the router open (once per server): br-prod (production) at V-Connect;
   acs-prod (standby) at NetForChoice only once it also collects logs (HA Part 5).
2. Allow the router: `sudo /opt/isp-logs/logs-allow.sh add <router public IP> <pop-name>` (list / remove the same way).
3. On the router: edit the top of `mikrotik/logging.rsc` (`syslogIp` = your server's address, required: without it the import stops and changes nothing; `srcAddress`), upload, `/import file-name=logging.rsc`.
   It sends PPP, account, system, warning/error logs. Rollback: `/import remove.rsc`.
4. Connection records: edit the top of `mikrotik/traffic-flow.rsc` (`serverIp`, required; `srcAddress`), upload,
   `/import file-name=traffic-flow.rsc`. First router: follow *Pilot* below. Undo: `/import traffic-flow-remove.rsc`.
5. Check after about 5 minutes: `sudo ls -l /var/log/isp-archive/routers/<router-ip>/ /var/log/isp-archive/nat/<router-ip>/`
   or Panel → **Compliance logs** → *NAT logs by router*.

NAT logging (`natLog` in `logging.rsc`) is **off by default**: it has no end time and costs more router CPU. Importing
`logging.rsc` again with `natLog false` turns it off on a router that has it: start connection records there first.
Old NAT lines stay readable and searchable.

### Pilot: connection records on one live router

Take a small router, in quiet hours. Before: `/system resource print` (CPU), `/system ntp client print` (synchronized),
`/ip traffic-flow print` and `/ip traffic-flow target print` (write down what is there), and
`/export file=before-flow`. On a CRS/CCR with `l3-hw-offloading=yes`, traffic routed by the switch chip is not
seen by the CPU and cannot be recorded: choose another router.

1. Server: `logs-setup.sh`, `app-up.sh` and `mon-up.sh` (see *Setup*), UDP 4739 open, `logs-allow.sh add <router> <name>`.
2. Router: `/import file-name=traffic-flow.rsc`. Leave NAT logging as it is for now; both can run together.
3. After 5 minutes, on the server:

   ```bash
   systemctl status isp-flow --no-pager
   cat /var/lib/prometheus/node-exporter/isp_flow.prom      # last record, lost records, clock, connections in memory
   sudo tail -3 /var/log/isp-archive/nat/<router-ip>/$(date +%F).flow.log
   ```
4. Open a web page from a test customer. After 4 minutes find it on **Compliance logs → NAT logs** by public IP, port and
   time: it must show that customer.

**Watch** for 24 hours, closely in the evening peak: router CPU and memory (`/system resource print`), customers online
and complaints, `isp_flow_lost_records_total` (must not grow), `isp_flow_clock_offset_seconds` (between -2 and 2), server
memory (`systemctl status isp-flow`) and free disk. Next day: `sudo /opt/isp-logs/logs-maint.sh verify` and yesterday's
`.flow.log.gz` exists.

**Stop and undo** when: router CPU stays over 80 %, or 15 points above before, for 10 minutes; customers drop or slow
down; the router restarts; lost records keep growing; the search shows a wrong customer; or free disk goes under 15 %.

**Undo**, on the router: `/import file-name=traffic-flow-remove.rsc` (at once, no customer is disconnected), then compare
`/export` with `before-flow`. Records written so far stay and stay searchable. To end `FlowRecordsSilent` for this
router, 40 minutes later (everything is written by then), on the server:

```bash
sudo systemctl stop isp-flow.socket isp-flow.service
sudo mv /var/log/isp-archive/nat/<router-ip>/.open /root/    # the collector forgets this router
sudo systemctl start isp-flow.socket isp-flow.service
```

If no router uses it any more, instead: `sudo systemctl disable --now isp-flow.socket isp-flow.service`, then
`sudo mv /var/lib/prometheus/node-exporter/isp_flow.prom /root/` (`logs-setup.sh` brings both back).

When a week was fine: turn NAT logging off there (`logging.rsc` with `natLog false`), then the next router.

## Answering "who used IP X at time T"

Panel → **Sessions → Who had an IP**: IP, date/time (IST, seconds allowed), optional port, search window.
- *Sessions that had this IP*: customers whose own IP it was (RADIUS).
- *NAT logs*: customers who went out as that public IP, behind NAT or not (needs permission **Search NAT logs**, ISP Admin by default). With the port, usually exactly one customer. Every search is recorded in the audit log (who searched what).

Requests usually give the public IP, port and time from the website's log. A connection record matches any moment between its start and end. Old NAT lines record only when a connection *started*: if nothing matches, widen the window.

## Downloading logs for a request (Compliance logs page)

Panel → **Administration → Compliance logs** (permission **Compliance log downloads**, `compliance.export`; ISP Admin
by default, never resellers). Every search and download is in the audit log (`compliance.logs_preview`,
`compliance.logs_export`) with the filters used.

- **Session logs**: up to 31 days per file; filters User Id, framed IP, MAC, router, reseller/LCO (whole branch).
  Columns: User Id, Customer Name, PHONE, MACID, Framed IP, NAS IP, Session Time (min), Total Volume (MB), start, end,
  Reseller (level 1), LCO (the customer's own reseller below level 1), Address, Area, City. A session appears on
  every IST day it was connected.
- **NAT logs**: up to 7 days per file, or exact times (IST, to the second): every connection that was up at some moment
  between them. Filters NAT (public) IP/port, source IP/port, destination IP/port, protocol, router.
  Columns, DoT's order first: start, end, source IP, source port, translated IP, translated port, destination IP,
  destination port; then router, username, customer number, name, phone, address, email. A connection that started
  before the range is on the first day's sheet.
- **Who it was** comes from the login session that had the customer-side address on that router when the connection
  started, and from who had that username then. No such session = *Not found*, never a guess (for example the router's
  own traffic, or customers without a RADIUS login). Old NAT lines name the PPPoE user themselves; their end is empty.
- One sheet per IST day, named `DD-MM-YYYY`, newest first. At most 200,000 sessions / 100,000 connections per file:
  narrow the dates or add a filter (usually the IP from the request).
- **NAT logs by router** (bottom of the page): every router with its *Last NAT log received*, or *Never*.
- Days with no NAT file on the server are listed on the page: older than 60 days are off-site, so fetch them first
  (below) and search again.

## Off-site copy, every night

With `LOG_REMOTE` set in `/etc/isp-logs/offload.env`, the nightly run (00:20) does this after the seal:

1. **Copy.** Every sealed file that is not in the bucket yet is uploaded, whatever its age, as it is (gzip -9; not
   encrypted, owner's decision 18 Nov 2026; `LOG_ENCRYPT=yes` age-encrypts to the backup key instead). The bucket's
   SHA-1 must match; then the file is listed in `MANIFEST/OFFSITE.list` (in the nightly backup).
2. **Free the disk.** A file older than `KEEP_LOCAL_DAYS` (60) is deleted here only when the bucket confirms, at that
   moment, that it has the same copy, and the file here still matches its manifest.

Anything that fails stays here and is tried again the next night. `LogOffloadStuck` fires when a sealed file is still
not in the bucket after 2 days. After updating from the older version (copy only after 60 days), install it and make
the first, large copy at once instead of waiting for the night:

```bash
sudo bash deploy/ubuntu/logs/logs-setup.sh
sudo /opt/isp-logs/logs-maint.sh offload     # "offload: N file(s) copied off-site, …"; safe to run again
```

The panel's IP lookup sees the last 60 days. For an older request, bring the days back, then search as usual:

```bash
sudo /opt/isp-logs/logs-maint.sh fetch 2026-07-01 2026-07-03     # encrypted days also need AGE_IDENTITY=<private key>
```

Fetched days stay 60 days, then go again (no second upload). Bucket setup: `docs/runbooks/backups.md` → Backblaze B2.
Bucket access = these logs (customer IPs and connections): keep the bucket private and its key on the server only.

### Moving to another bucket

Nothing is deleted before the last step. `OLD` and `NEW` are rclone remotes with the folder, as in `LOG_REMOTE`; add the
new one with `rclone config` first. Start after the nightly run and finish the same day.

```bash
OLD=<old remote>:<bucket>/<folder>  NEW=<new remote>:<bucket>/<folder>
# 1. Copy everything (safe to repeat; it continues where it stopped)
sudo rclone copy --checksum "$OLD" "$NEW"
# 2. Compare by checksum: must say "0 differences found", nothing about "hashes could not be checked", and exit 0.
#    If not, repeat 1 and 2.
sudo rclone check "$OLD" "$NEW"; echo "exit $?"
# 3. Switch (the old value stays in offload.env.old), then let it copy what is still missing
sudo cp -p /etc/isp-logs/offload.env /etc/isp-logs/offload.env.old
sudo sed -i "s|^LOG_REMOTE=.*|LOG_REMOTE=$NEW|" /etc/isp-logs/offload.env
sudo /opt/isp-logs/logs-maint.sh offload
# 4. Test a fetch: pick a day from this list that is older than 60 days, and find one of its lines in the panel
sudo grep -o '^nat/[^ ]*' /var/log/isp-archive/MANIFEST/OFFSITE.list | sort -t/ -k3 | head -5
sudo /opt/isp-logs/logs-maint.sh fetch <YYYY-MM-DD>      # must end with "archive verified"
# 5. Compare once more, same result as 2: every file of the old bucket is in the new one
sudo rclone check --one-way "$OLD" "$NEW"; echo "exit $?"
```

Only when 2, 4 and 5 are good, and the next nightly run was fine too, remove the old copies in the old provider's
console. To go back before that, restore `offload.env.old`.

## Lab test (before any real router)

```bash
sudo bash deploy/ubuntu/lab/chr-lab.sh up               # if not running
sudo bash deploy/ubuntu/lab/chr-lab.sh dial test.lab
sudo bash deploy/ubuntu/lab/chr-lab.sh logs-on          # applies the repo's logging.rsc to the CHR
sudo bash deploy/ubuntu/lab/chr-lab.sh nat-test         # prints the archived NAT line
```

Then in the panel: Sessions → Who had an IP → IP `10.99.0.2`, the port from the `NAT (…->10.99.0.2:PORT)` part, time now → the test customer.

## Who viewed a customer

Subscriber → **Viewed by** (permission `audit.view`): every opening of the record, sessions, usage, login log, router actions and password reveals, by whom, from which IP. Kept 1,100 days (`access_logs`, TTL).

## Alerts

| Alert | Meaning |
|---|---|
| LogArchiveDiskLow (critical) | < 15 % free on the archive disk |
| LogArchiveSealStale | Daily seal did not run for 26 h |
| RouterLogsSilent | A router that sent syslog before has been silent for 3 h |
| NatLogsSilent | A router that sent NAT logs before has sent none for 24 h (see *NAT logs by router* on the Compliance logs page). Router taken out, or NAT logging turned off on purpose: `sudo touch -d @0 /var/log/isp-archive/nat/<router-ip>/.last` ends the alert, and a new line starts it again. No log is touched |
| FlowRecordsSilent | A router that sent connection records before has sent none for 15 min: router or link down, UDP 4739 closed, or Traffic Flow turned off |
| FlowRecordsLost | The numbers in a router's packets have gaps: records were lost on the way (link full, server overloaded). They cannot be recovered; note the time. Repeating: check the link, and the server's CPU |
| RouterClockOff | A router's clock is over 2 s off for 10 min: set `/system ntp client` there. Records of that time carry the wrong time |
| FlowWriteFailed (critical) | Connection records cannot be written, usually a full disk. They wait in memory: free space soon |
| ClockNotSynced | Server clock not NTP-synced (timestamps would be wrong) |
| LogOffloadStuck | A sealed file is still not in the bucket after 2 days (bucket key, network, bucket full). Nothing is lost: it stays on this server. `journalctl -u isp-logs-maint` says why |

## Not covered yet

DPDP notice/consent screen, customer data export and erasure requests, grievance contact, and the written breach procedure (CERT-In 6 h, DPDP Board + customers): planned with production prep (WP 4.10).
