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
| `nat/<router-ip>/` | NAT translations from routers (`ISPNAT` lines): who used which public IP:port, when |
| `routers/<router-ip>/` | Router syslog: PPPoE logins/logouts, router logins, errors |
| `radius/<program>/` | FreeRADIUS production and staging |
| `app/<container>/` | API, workers, web, MongoDB, walled garden (Docker journald driver) |
| `host/auth/`, `host/system/` | SSH/sudo logins; everything else on the server |

Times are this server's receive time (NTP), never the router's clock. Files are named by day.

**Daily seal** (`isp-logs-maint.timer`, 00:20): each finished day file is gzip-compressed, made read-only, and its SHA-256 written to `MANIFEST/<date>.sha256`. Each manifest starts with the hash of the previous one, so editing or deleting any sealed file or manifest is detectable. Manifests also go into the encrypted nightly backup. Files older than 3 years (1,096 days) are deleted; nothing newer is ever deleted, even when the disk fills (you get `LogArchiveDiskLow` instead).

```bash
sudo /opt/isp-logs/logs-maint.sh verify      # "archive verified" or what changed
sudo du -sh /var/log/isp-archive/*           # size per kind
```

**Disk:** NAT logs are one line (~250 bytes, ~25 compressed) per new customer connection. Rough guide: 1,000 customers ≈ 100–150 MB/day compressed ≈ 110–160 GB for 3 years, more than this VPS has free. Watch `isp_logarchive_free_bytes` in Grafana; add a disk or a bucket (O-18, Indian region) before it runs low.

## Setup (once, on the VPS)

```bash
cd ~/isp-platform && git pull
sudo bash deploy/ubuntu/logs/logs-setup.sh          # rsyslog + journald forwarding + timers; prints OK
sudo bash deploy/ubuntu/app/app-up.sh               # containers switch to the journald log driver; API gets the NAT archive
sudo bash deploy/ubuntu/monitoring/mon-up.sh        # new alerts
ls /var/log/isp-archive/app/                        # isp-api, isp-workers, … appear within a minute
```

## Adding a router (at its cutover)

1. Provider firewall: inbound **UDP 514** from the router open (once per server): br-prod (production) at V-Connect;
   acs-prod (standby) at NetForChoice only once it also collects logs (HA Part 5).
2. Allow the router: `sudo /opt/isp-logs/logs-allow.sh add <router public IP> <pop-name>` (list / remove the same way).
3. On the router: edit the top of `mikrotik/logging.rsc` (`syslogIp` = your server's address, required: without it the import stops and changes nothing; `srcAddress`, `natLog`), upload, `/import file-name=logging.rsc`.
   It sends PPP, account, system, warning/error logs, and with `natLog true` turns on `log=yes log-prefix=ISPNAT` on the router's existing srcnat masquerade/src-nat rules. Rollback: `/import remove.rsc`.
4. Check within a minute: `sudo ls -l /var/log/isp-archive/routers/<router-ip>/ /var/log/isp-archive/nat/<router-ip>/`
   or Panel → **Compliance logs** → *NAT logs by router*.

Customers with their own public IP need no NAT log (set `natLog false`); the RADIUS session already says who had the IP.

NAT logging costs router CPU on busy POPs: enable it on one router first and watch its CPU for a day.

## Answering "who used IP X at time T"

Panel → **Sessions → Who had an IP**: IP, date/time (IST, seconds allowed), optional port, search window.
- *Sessions that had this IP*: customers whose own IP it was (RADIUS).
- *NAT logs*: customers behind NAT who went out as that public IP (needs permission **Search NAT logs**, ISP Admin by default). With the port, usually exactly one customer. Every search is recorded in the audit log (who searched what).

Requests usually give the public IP, port and time from the website's log. NAT lines record when a connection *started*: if nothing matches, widen the window.

## Downloading logs for a request (Compliance logs page)

Panel → **Administration → Compliance logs** (permission **Compliance log downloads**, `compliance.export`; ISP Admin
by default, never resellers). Every search and download is in the audit log (`compliance.logs_preview`,
`compliance.logs_export`) with the filters used.

- **Session logs**: up to 31 days per file; filters User Id, framed IP, MAC, router, reseller/LCO (whole branch).
  Columns: User Id, Customer Name, PHONE, MACID, Framed IP, NAS IP, Session Time (min), Total Volume (MB), start, end,
  Reseller (level 1), LCO (the customer's own reseller below level 1), Address, Area, City. A session appears on
  every IST day it was connected.
- **NAT logs**: up to 7 days per file; filters NAT (public) IP/port, source IP/port, destination IP/port, protocol,
  router. Columns: Date & Time (IST, `+05:30`), Protocol, Src, Dst, NAT.
- One sheet per IST day, named `DD-MM-YYYY`, newest first. At most 200,000 sessions / 300,000 NAT lines per file:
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
| ClockNotSynced | Server clock not NTP-synced (timestamps would be wrong) |
| LogOffloadStuck | A sealed file is still not in the bucket after 2 days (bucket key, network, bucket full). Nothing is lost: it stays on this server. `journalctl -u isp-logs-maint` says why |

## Not covered yet

DPDP notice/consent screen, customer data export and erasure requests, grievance contact, and the written breach procedure (CERT-In 6 h, DPDP Board + customers): planned with production prep (WP 4.10).
