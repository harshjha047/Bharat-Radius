# Router setup (one-line install)

Routers → Add router opens the setup straight away; existing routers have **Set up on router** / **Run setup
again** in the row menu and on the router page.

## Flow

1. The panel issues a single-use link (works once, 15 min) and one line for the router terminal:
   `{ /tool fetch url=… check-certificate=yes-without-crl …; <import>; /file remove … }`. The router verifies the
   panel's certificate; the file (it holds the RADIUS secret) is deleted even when the import fails. On RouterOS
   7.13+ a failed import prints RouterOS' reason (`isp-radius: setup FAILED: …`, via `:onerror` compiled with `:parse`
   so older versions still parse the line); v6 cannot show the reason inside `:do`, so it prints a hint to run the
   file import on its own. Validation messages are printed before the script stops. Diagnostics never print the
   secret, passwords or the link token. Routers without the CA in their trust store (RouterOS v6, most v7 builds) refuse the download:
   **Get the file** downloads the same script over the admin's signed-in session; upload it in Winbox and `/import`
   it. Links are refused unless `PUBLIC_BASE_URL` is https in production.
2. Values filled in: secret, RADIUS host and ports (`RADIUS_PUBLIC_HOST` must be IPv4), `srcAddress` (left to routing
   when not on the router), `appIp` (pay page), `coaIps` (`ROUTER_COA_SOURCE_IPS`, default `ROUTER_APP_IP` +
   `ROUTER_API_SOURCE_IPS`), `apiIps`, pay domains, hotspot profiles / DHCP servers, fallback.
3. The script checks every address before its first change. Each section adds its new entries, then removes the
   previous `isp-radius` ones; on an error it removes only the new ones, so the earlier config stays. Failed sections
   are listed in the report and on the checklist. The API user and group are updated in place.
4. API: read-only user `isp-radius-api` (`api,read,test`, address-limited). Encrypted by default: api-ssl gets a
   self-signed `isp-radius-api` certificate if it has none (an operator certificate is kept) and is turned on for the
   panel IPs if off. The plain api is turned on / used only when the admin ticks "Allow the unencrypted api"; an
   existing plain login counts as that choice. "Limit the router API to the panel" (`restrictApiService`, off by
   default) sets api / api-ssl services that are open to every address to the panel IPs (`available-from` / `address`
   covers IPv4 and IPv6); services with an address list keep it and get the panel IPs added. The firewall rules the
   setup adds only accept the panel; nothing is dropped. Winbox and SSH are not touched.
5. PPP AAA is read back right after it is set (`ppp-aaa-mismatch` with the values printed), and a final readback
   before the report checks PPP AAA, this RADIUS entry and CoA (`final-ppp`, `final-radius`, `final-coa`).
6. The report is sent with `check-certificate=yes-without-crl`: a router that does not trust the panel's CA cannot
   report (no insecure callback); the panel then checks the router itself (below). The report carries version,
   services, pools, hotspot / DHCP / PPPoE, uplinks and failed sections; it sets v6/v7 and dashboard ports when none
   are set. Re-runs reuse the managed password, so a missing report never splits router and panel.

## Automatic verification and confirmation (no admin action)

Every link schedules a server-side check of its attempt (claimed atomically by any API instance every 10 s): from
3 minutes after issue, then 2, 5, 10, 15, 15, 20, 20 minutes (8 tries, ~1.5 h, inside the 2 h attempt). This covers
the file upload and routers that cannot report. A valid report replaces it with a quicker check (15 s … 120 s, 5
tries). Each check logs in (script-made login first; never turns a disabled login on, never TLS→plain), takes a
working script-made login into use, reads back on the same session `/radius` (this attempt's ` a=<attemptId>` mark),
`/ppp aaa` and `/radius incoming`, and queues one test CoA.

An attempt is **confirmed** (`setup.completedAt`) only with attempt-specific evidence (its report or its mark) and
the readback matching what RADIUS service needs (our entry for `RADIUS_PUBLIC_HOST`, enabled; `use-radius` and
`accounting` yes; `interim-update` 5 min; CoA accepted). Without an API login, a report with no critical errors
confirms on its own. It **fails** on a critical section in the report (`radius`, `ppp-aaa`, `ppp-aaa-mismatch`, `coa`,
`final-*`) or a readback mismatch (stored as `setup.configCheck`; not retried; Re-test reads again). Before the attempt
ran, the router's config is the previous attempt's result and is not judged. Unreadable menus are never a match.
Every write is guarded by the attempt id and a per-claim id; a new link cancels the old job, clears the old readback,
and old test-CoA results (`coaProbe.attemptId`, `coa_log` before the attempt) no longer count. The workers write a
test-CoA result only for the request it was sent for (`coaProbeRequestedAt`). A previous success never confirms a new
attempt: the router keeps its history (`completedAt` of the earlier attempt) while the new attempt shows `failed`.

Checklist: **configured** = this attempt confirmed (management onboarding); **done** = also RADIUS traffic seen.
"Radius hears the router" shows a passive *waiting* state (no spinner, no polling) until the first customer packet.
The page polls only while a check is active, at most 30 minutes.

## Callback, proxies and the NAS address (CHR-009)

The report stores the TCP peer (`httpPeer`, the reverse proxy when there is one) and the client address (`seenFrom`:
the forwarded address only when the peer is in `TRUST_PROXY`). Neither is used to suggest a NAS address: RADIUS
identifies routers by the source of RADIUS packets. The checklist suggests a different router IP only when Radius logs
`unknown_client` packets from that address. A report that carries `X-Forwarded-For` from a peer outside `TRUST_PROXY`
gets a warning to add the proxy (e.g. the Caddy container network) to `TRUST_PROXY`.

## api-ssl certificate

Ours only: names `isp-radius-{ca,api}-<marker>-<suffix>`, common-names `isp-radius-{ca,api}.<marker>`; the marker is
random per router (kept by the panel), the suffix per attempt. Anything else, including a certificate named like ours
without the marker, is the operator's and is never changed or removed; a non-ours certificate on api-ssl is kept as is.

1. api-ssl uses our certificate and it is usable: kept (fingerprint unchanged). Usable means every property was read:
   private key, fingerprint, `expired` = false (else `expires-after` > 0), key usage `tls-server`, and an issuer that
   is our CA (by name, else by issuer CN) which is itself usable (`key-cert-sign`). Anything unreadable = not usable,
   so a new certificate is made (the old one stays assigned until then).
2. Otherwise: our usable CA (`key-cert-sign`) or a new one (added, signed, waited for up to 30 s); an unusable CA is
   never removed. A new server certificate under a new name, signed by it, waited for, then assigned and read back.
   No renaming.
3. Only then are our older server certificates removed, and only if no service uses them (`/ip service`, hotspot,
   IPsec identities, SSTP, OpenVPN; a menu that cannot be read counts as "in use"). SSTP / OpenVPN syntax differs
   between v6 and v7 (v7 has several OpenVPN servers), so those reads are strings compiled with `:parse` at run time
   for the running major version; a parse or read error counts as "in use" (CHR-007).
4. Any failure leaves api-ssl and its certificate as they were and reports `api-tls-<stage>` (check, ca, ca-sign,
   server, server-sign, assign, service). Never falls back to plain api.

Interrupted runs: an unsigned CA or server certificate is left unused (a server one is cleaned up on the next run; a CA
only by the remove script, when nothing it issued is left). A run stopped after assignment keeps the new certificate.
Validity dates are checked through `expired` / `expires-after` (no early renewal yet).

Pinning: when the (certificate-checked) report says api-ssl uses our certificate, its SHA-256 fingerprint is pinned:
API connections to that port must present it, else `tls` error "fingerprint changed" (re-run the setup if it was
replaced on purpose). No pin without such a report (file uploads on routers that cannot report): encrypted, identity
not verified. The CA is self-signed on the router and its key never leaves it; the panel trusts only the pinned leaf,
not the CA.

## CoA only from the RADIUS server (CHR-018)

RouterOS answers CoA / Disconnect only from addresses it has a `/radius` entry for, checked with that entry's secret.
Lab (7.24.7): an extra entry with `service=""` does authenticate CoA, but during a primary outage the router also sent
it authentication requests (7 requests, 18 resends, 6 timeouts), so a CoA-only entry is not isolation. Supported
topology: **CoA leaves from `RADIUS_PUBLIC_HOST`**, which matches the primary entry the setup already makes (lab: a
Disconnect from the FreeRADIUS host got an authenticated NAK with no extra entry).

- The panel sends routers `coaIps = [RADIUS_PUBLIC_HOST]`; `ROUTER_COA_SOURCE_IPS` is optional and must equal it.
  Anything else: setup links are refused (409) and the checklist says what to change. The script refuses another
  source too (manual use), before any change.
- No CoA-only entries. Re-runs remove those made by the previous version (they carry the `isp-radius` comment;
  add-before-remove). A leftover fails the attempt (`final-coa-leftover` in the script, `coa-only-entry` in the
  readback).
- The workers' CoA (UDP 3799) must leave from that address: run them on the RADIUS host with outbound NAT to it
  (br-prod: 1:1 NAT is live since 6 Dec 2026, so CoA leaves from 151.158.118.179). A
  separate CoA host is not supported.
- `EGRESS_CHECK_URL` (HTTP) is advisory only: UDP may be routed differently.
- Automatic confirmation needs this attempt's test CoA answered with an authenticated reply (ACK or NAK; NAK
  `Unsupported-Extension` is expected for the harmless test). It is sent once the attempt's settings are confirmed;
  a timeout fails the attempt with the single-source guidance. Re-test sends a new one and an automatic check
  finishes the confirmation. The answer proves path and secret, not that an operation worked.

## Firewall rule order (CHR-019)

Repeated `place-before=0` used console numbering that does not follow the adds: the CoA drop rule ended above the
CoA allow rule (lab: drop 3 packets, allow 0). New rules are now added in their final top-down order (CoA allow,
fallback allow, CoA drop, panel API allows; strict expired: DNS, pay, established, reject) and, when the router has
rules, moved one by one above the first non-dynamic rule by its ID. Operator rules keep their order below; old
`isp-radius` rules are removed afterwards; on error the new ones are removed (rollback unchanged). The pay-page NAT
rule is placed the same way: with `place-before=0` a repeat setup could end with an error in `nat`.

## Re-runs and accounting continuity (CHR-020)

Lab (7.24.7, after a setup re-run): a session's record was closed as `NAS-Reboot` (Accounting-On/Off) while the
PPPoE session stayed up and kept sending Interim-Updates, which were then ignored. What sent the Accounting-On/Off is
not proven.

- Re-runs no longer touch working RADIUS settings: an `isp-radius` entry whose address, secret, ports, services,
  timeout, source address, enabled state and (7.15+) `require-message-auth` all match is kept as it is (exactly one per
  role; the fallback only behind a kept primary). Otherwise the add-before-remove path runs as before. `/ppp aaa` and
  `/radius incoming` are written only when they differ (the readback still runs). The attempt mark is also on the CoA
  firewall rule, which the panel reads as evidence when the RADIUS entries kept an older mark.
- RADIUS database (`radius_acct`, `100_functions.sql`): an Interim-Update reopens a `NAS-Reboot`-closed record only
  when it proves the same continuous session: generated after the close (not delayed), started before it, start
  time within 60 s of the record's, session time and counters not lower, closed less than a day ago (usage roll-up
  still has its counters, so nothing is counted twice), and no newer session of the user on that router since the
  close. An explicit Stop is never reopened. Upgrade: re-run `radius/scripts/install.sh` (it re-applies
  `100_functions.sql`; no schema change). Wrongly closed records recover on their next Interim-Update.

## RouterOS 6.49 PPP AAA reset (CHR-012)

On clean RouterOS 6.49.22 / 6.49.23 CHRs, `/ppp aaa` returned to `use-radius=no interim-update=0s` after the import,
also with the application stopped. The cause is unknown (not attributed to RouterOS or to the script). The script
reads PPP AAA back right after setting it and again before the report; the panel reads it over the API before
confirming. A reverted value is a failed attempt (with the command to set it by hand), never a confirmed one. If it
reverts after confirmation, nothing re-checks it on its own: Re-test does. Release implication: v6 routers are not
supported for unattended onboarding until this is explained; v6 needs a manual PPP AAA check after setup.

## /ip service lookups (CHR-016)

RouterOS v7 lists live API connections (e.g. the panel's live graphs) as dynamic `/ip service` entries with the
service's name, so `find name="api-ssl"` returns several ids there. The scripts look services up through one function:
v7 `find where name=… dynamic=no`, v6 (no dynamic entries; that filter matches nothing) the name alone, and get or set
only when exactly one entry matched. Missing or ambiguous: api-ssl / plain api / allow-list sections fail with their
stage, the firewall section skips that service's allow rule (CoA rules still go in), the report leaves its fields
out, and `api-service` is reported. Certificate dependency checks skip the dynamic entries on v7. Live connections are
never disconnected.

## API connection security text (CHR-017)

Each successful API connection records what it verified in `apiHealth` (`tls`, `pinned`: the certificate matched the
fingerprint pinned from the setup's verified report, `port`). The setup checklist and the Live graphs card both
describe that record (`connectionSecurity`), never the configuration; records from before this was tracked say the
check was not recorded. A result older than the current setup attempt is shown as "Before the current setup
attempt" (checking while the attempt's verification runs, else a warning to Re-test); setup checks always write a
fresh result.

## Leftover setup files

The one-liner and the file import both run `/import` inside `:do … on-error` and then `/file remove`. A power cut or
reboot during the import can still leave the file (it holds the secret):
`/file remove [find where name~"isp-radius-setup"]`.

## Known RouterOS warning (deferred, CHR-004)

RouterOS 7.24 warns that `/ip service … address` is deprecated (renamed `available-from`). v6 only knows `address`,
so the script keeps it; the warning is harmless until RouterOS removes the old name.

## Checklist and Re-test

`GET /nas/:id/setup/status` only reads stored results; opening a page never contacts the router. **Re-test**
(`POST /nas/:id/setup/verify`, `nas.write`, audited, once a minute per router) is troubleshooting only; it runs the
same check as the automatic one:

- tests the API with the saved login (or the script-made one, for file / no-report runs) and saves a different
  working port only if nobody changed the router meanwhile; it never turns a login on and never goes from TLS to
  plain;
- queues a test CoA in the workers (same path and source address as real CoA): a Disconnect-Request for a session
  that does not exist. ACK/NAK = authenticated reply (path, firewall, secret), not a completed disconnect. Real CoA
  results (`coa_log`) are shown alongside.

States: attempt (issued / downloaded / ran / reported / confirmed / failed / expired after 2 h), link (unused /
used / expired), and the router's own state are separate. A new link never makes a set-up router "Needs setup".

## Manual configuration (configured by hand)

Automatic setup and manual configuration are separate, first-class methods. Use **Verify manual configuration** on the
router's Setup card when the router was configured by hand (e.g. the one-line install failed because the router has no
trusted CA certificates and cannot verify the panel's HTTPS certificate).

- Needs the router API login saved on the router page. The check uses that login and its saved transport: api-ssl, or
  plain api only when the admin saved it as plain (shown as "api, unencrypted", never as secure). Custom ports work.
- Read-only: `/radius print` (without the secret column), `/ppp aaa print`, `/radius incoming print`,
  `/system resource print`. Nothing on the router is changed; no isp-radius comments, setup marks or report are needed.
- Passes only when: an enabled RADIUS entry for `RADIUS_PUBLIC_HOST` with this server's auth/acct ports; its service
  includes a customer service (ppp, hotspot, dhcp); where it serves PPP, `use-radius=yes accounting=yes` and
  `interim-update` no longer than the ISP's interim interval; RADIUS incoming accepted on the router's CoA port; and
  an authenticated reply (ACK or NAK) to a test CoA for a session that does not exist (no customer is affected).
- Shown separately: configuration method (automatic / manual / none), manual verification status, the automatic
  attempt status, and operational health. "Manually configured — Operational" appears only when every check passed and
  the router is ready for customers ([Operational means ready](#operational-means-ready)).
  A manually configured router is never shown as having passed automatic onboarding.
- Starting a manual verification supersedes any older automatic attempt: its automatic verification stops and can no
  longer write a result (a delayed job is ignored). **Cancel setup attempt** stops an obsolete attempt's link and checks;
  its history (issued, downloaded, report, audit log) is kept. A new setup link starts a fresh automatic attempt.
- Shares Re-test's one-check-per-minute limit. Audited as `nas.manual_verify`, `nas.manual_verify_result` and
  `nas.setup_cancel`.

## RouterOS v6: guided setup (commands, no download)

RouterOS 6.49 has no trusted CA certificates, so the one-line install's verified download fails there (the check is
never turned off). Routers saved as **RouterOS v6** open the Setup dialog on **Guided commands**; routers with no
version saved can switch to it; v7 keeps the one-line install (`POST /nas/:id/setup/guided` refuses v7 with 409).

- `POST /nas/:id/setup/guided` (`nas.write`, audited `nas.setup_guided`, tenant- and reseller-scoped like every router
  route: a reseller sets up only routers it manages) returns ten blocks to paste one at a time (plus one each for
  named Hotspot profiles and DHCP servers): read-only preflight (version, DNS, ping RADIUS, current settings), RADIUS
  server, PPP AAA, CoA listener, CoA firewall (accept from `RADIUS_PUBLIC_HOST`, drop others), pay page
  for expired customers (the one-line setup's section: payment sites and the NAT rule, above the operator's), API group (write
  only over api-ssl; read-only with the unencrypted api), API user `isp-radius-api` (password generated
  per router, limited to `ROUTER_API_SOURCE_IPS`), API service (api-ssl with a self-signed certificate when it has
  none, an existing certificate kept; plain api only with the admin's explicit consent), read-only readback. Values
  come from the tenant and router (RADIUS host and ports, secret, router IP, CoA port, ISP interim interval); nothing
  is hard-coded.
- Idempotent: each block is safe to paste again. RADIUS: an `isp-radius` entry for this server is updated, an
  operator's own entry for it is left alone (Verify checks it). CoA firewall rules are re-added only when they differ;
  new rules go above the operator's rules before the old `isp-radius` CoA rules are removed. Address lists on API
  services are extended, never replaced; an open service is limited only with "Limit the router API to the panel".
  Writing blocks stop on anything but RouterOS 6.
- The generated login is stored encrypted (`guidedSetup`); generating again keeps the same password. **Verify manual
  configuration** uses it while no API login is saved, and saves it as the router's API login once it logs in
  (`guidedSetup.adoptedAt`); a saved login is never replaced. Configuration, API, Radius traffic and CoA are shown
  separately; the router shows "Manually configured — Operational" only after the test CoA gets an authenticated reply.
  Guided setup never creates or changes an automatic setup attempt.
- Limits: no report from the router, so the api-ssl certificate is not pinned (encrypted, identity not verified);
  strict expired and fallback RADIUS entries are not part of guided setup (use the file upload); CHR-012 still applies,
  so check `/ppp aaa print` before Verify.

## Hotspots and DHCP servers

After **Add router** the panel lists the Hotspots and DHCP servers it finds on the router (`GET /nas/:id/services`,
read-only). Each needs its own tick; nothing is switched without one (`POST /nas/:id/services`, `nas.write`, audited
`nas.services`). RADIUS is a setting of the Hotspot profile, so Hotspots that share a profile are one tick.

- **api-ssl, and the panel's login may write:** the panel adds `hotspot` / `dhcp` to the service of its RADIUS entry,
  then sets the profile (`use-radius`, accounting every 5 minutes) or the DHCP server (`use-radius=yes`), and reads them
  back. An operator's own RADIUS entry for this server is never changed: the panel says what to add to it.
- **Unencrypted api, or a read-only login:** nothing is written. The same ticks give commands to paste (v6 and v7), the
  setup script's own sections. Without a RADIUS entry that serves them, a block stops before it switches anything.
- The guided v6 commands have the same two steps for the profiles and DHCP servers named before generating them.
- A connected DHCP server gives leases only to MACs registered as Static IP customers. Do not tick the DHCP server that
  Hotspot or office devices use.
- What the panel connected is kept (`radiusServices`), so a later one-line setup does not drop it.
- The setup script also keeps `hotspot` / `dhcp` that its RADIUS entry for this server already serves (pasted commands,
  or a run that stopped half-way). It switches only the profiles and DHCP servers named in it.

**Write access only over api-ssl.** Every setup (one-click, one-line, guided) gives the panel's user the write policy when api-ssl is
on and the unencrypted api is not allowed, so running a setup again over api-ssl keeps it. Otherwise it is read-only,
and the panel refuses to send any change over the unencrypted api (IP pools included: paste the commands). RouterOS
merges a group's policies, so read-only is set as `api,read,test,!write`. A login made read-only by an earlier setup
gets write access when the setup is run again over api-ssl.

### New Hotspot

Router page → **New Hotspot**: a port and a private address block (`POST /nas/:id/hotspot`, `nas.write`, audit
`nas.hotspot`). The router takes the first address of the block; everything is named `hs-<port>`:

- made: address, pool, DHCP server and network, Hotspot and its profile (RADIUS, accounting every 5 minutes), `hotspot`
  on the panel's RADIUS entry, and NAT for the block. A NAT rule that already covers the block is used, unless
  it is for an interface list or for a port that is not an internet port. When the router
  has no pay-page rule (set up by one-click or guided setup before those made one), the block gets its own: expired
  customers reach the pay page.
- refused, before anything is written: an internet port (any default route or PPPoE / DHCP client, down to the physical
  port), a bridged port, a port with a PPPoE server, DHCP server, Hotspot or address, a router without a default route or
  DNS server, and a block that is public, in use on the router, in another pool, or holds a customer's static IP.
- **api-ssl, and the panel's login may write:** made and read back. If a step fails, only what this run made is removed.
  Pressing the button again goes on from what is there, and changes nothing when everything is.
- **unencrypted api, or a read-only login:** the same as commands to paste, which undo themselves the same way. Press the
  button again afterwards: the panel reads the router and finishes.
- the pool shows as live under **IP pools**, but plans cannot use it. The Hotspot is remembered as connected, so a
  Hotspot-only router becomes Operational.
- DNS is not opened (`/ip dns allow-remote-requests` is not touched): a Hotspot answers its own customers only.

## IP pools

**Routers → the router → IP pools** lists the panel's pools and the pools already on the router. The panel changes or
removes only pools with its own comment (`isp-radius pool`).

- **Live** means read back: a new pool is created over api-ssl (or by the pasted **Router commands**) and is given to
  customers only after the panel has read it from the router with the same addresses. Saving on a router the panel
  cannot change opens those commands: paste them, then press **Check the router** there. A renamed pool keeps its old
  name in RADIUS until the new one is read back. Pools saved before this check, and pools of routers that are not
  MikroTik (the panel cannot read them), count as live.
- The router's own addresses (interfaces and PPP profile local addresses) are left out of the ranges.
  Fixed pools learn them at **Check the router** and at every hourly check, so a pool saved while the router was
  offline does not give them to a customer after that.
- A customer's static IP can never be an address a router of the ISP uses itself, as far as the panel knows: its RADIUS,
  API and gateway address, and the ones read on the router inside its pools. The form and the Excel import refuse it.
- Refused: a name or range already on the router, a block that covers customers' static IPs, a private block marked
  Public, and renaming or deleting a pool that an active plan names.
- Also refused: deleting a pool, or changing its block, while a Hotspot or DHCP server on the router hands it out (the
  message names it: remove it on the router first). A pool made by **New Hotspot** is also never renamed, and stays as it
  is while the router cannot be read.
- Warnings only: a private pool no source NAT rule covers, and a plan that names a pool no router has.
- With advanced IP addressing on, the first pool of a kind (private, public) becomes the router's default.

## Operational means ready

A router that is set up shows **Not ready** with the reason, instead of Operational or Active, unless the last look at
it (`ready`) found all of this:

- our RADIUS entry is the first enabled one for every connected service (PPPoE, Hotspot, DHCP);
- every connected service reads back: the RADIUS entry, PPP AAA and CoA as in Verify, each connected Hotspot profile
  (`use-radius`, accounting, a Hotspot that is on) and each connected DHCP server (`use-radius=yes`);
- PPPoE, where the RADIUS entry serves `ppp`: a PPPoE server that is on, and a local address in the profile of every
  such server. A router with a Hotspot or DHCP server connected to us needs none if it never had one; so a Hotspot-only
  router becomes Operational once its Hotspot is ticked. With nothing connected, PPPoE is needed.

The panel looks at every verification and then every hour, read-only, over the saved API login. A service that was
connected and is gone stays reported until it is back, or until an admin presses **Verify**: from then on only what is
connected at that moment is expected. So after switching a service off on purpose, press Verify. The automatic verify
after a one-click setup is not an admin's Verify: it expects every ticked service that is still on the router, also one
an admin's Verify had accepted as off.

A router that does not answer is tried again after 5 minutes and leaves Operational at the third time in a row; it is
then tried every 15 minutes until it answers. With its API login turned off it is not ready. Changes are audited as
`nas.ready_check`.

**Another server first.** The panel never moves it on its own. **Put our server first** (with a confirmation,
`POST /nas/:id/radius-first`, `nas.write`, audited `nas.radius_first`) moves our entry above the others over api-ssl
and reads it back; a router the panel may only read gets the command to paste. Nothing else on the router changes.

## One-click setup (API push)

`POST /nas/:id/setup/push` (nas.write, audited `nas.setup_push`). The engineer allows the panel on the router and makes
an API user (group with `api,read,write,policy`), then enters name, IP, user name and password (port optional). The
panel logs in once with that login, which lives in the request only: it is never stored, logged, audited or returned.

- **Transport.** TLS on the given port (8729 when blank) first. Plain on the same port (8728 when blank) only when no
  TLS session came up there (closed, refused, handshake failure or timeout before the login) and TLS is not required.
  A wrong password or slow login over TLS never retries plain. TLS is required when the ISP turned on "require
  encrypted" (`requireEncryptedRouterApi`), when TLS ever worked on the router (`apiTlsSince`, set on the first
  encrypted login and never cleared), when the saved login uses TLS, or when a setup certificate is pinned. The
  status and the audit entry record the RouterOS version, the transport, that TLS was tried and the error kind it
  ended with, and that plain was then used.
- **Unencrypted warning.** When plain was used, the engineer's admin password and the router data crossed the network
  unencrypted. The panel shows a red "Unencrypted API" badge (router page and router list) with the advice below; turn
  on api-ssl with a certificate. A router where TLS worked once is never set up over plain again.
- **Delete the temporary admin user.** The panel never keeps the engineer's login and works only with its own
  address-limited `isp-radius-api` user, so once the router shows Operational, delete (or disable) the API user the
  engineer made for the setup. Do it at once when the push used the unencrypted api.
- **What it changes.** The guided-setup changes as API commands (same on v6 and v7): RADIUS entry
  (`isp-radius primary a=<push id>`), PPP AAA, CoA listener, CoA firewall rules, the pay page for expired customers
  (the one-line setup's rule, above the operator's NAT rules, and address list `isp-pay-allow`), group and user
  `isp-radius-api` (address-limited to `ROUTER_API_SOURCE_IPS`). API services and API firewall rules are not touched. An operator's own
  RADIUS entry for this server is left as it is. Each write looks its target up first, so resubmitting is safe.
- **Stops before any write** on RouterOS older than 6.43 or not v6/v7, a user whose rights cannot be read or lack
  `api,read,write,policy`, the engineer logging in as `isp-radius-api`, and an `isp-radius-api` user or group without
  the `isp-radius` comment.
- **Then.** The panel's own user must log in from this server before it replaces the saved login; Verify runs at once
  (readback and test CoA) and a second readback ~60 s later over the panel's user (mark: the RADIUS entry's
  `a=<push id>`). Operational = configured, verified, confirmed and
  [ready for customers](#operational-means-ready).
- **Limits** (`ROUTER_PUSH_PER_HOUR`, default 20 per ISP per hour; `ROUTER_PUSH_LOGIN_FAILS`, default 5 failed logins
  per ISP and router IP per 15 minutes); one push per router at a time; 45 s for the whole push.
  `ROUTER_API_SOURCE_IPS` must be set (the push refuses otherwise).
- **RouterOS login throttle.** RouterOS 7 (seen on 7.25.3 in the lab) refuses even the right password, on SSH and the
  API alike, after many logins from one address in a few seconds (about 26 in under 10 s), and accepts it again after a
  short pause. A push makes 3 logins: the engineer's, the panel user's check (which also does Verify's reads), and the
  second readback a minute later. If "refused user" appears right after a lot of Winbox / SSH / API activity and the
  password, rights and Allowed Address are right, wait a minute and submit again (the message says so); each such
  refusal counts toward the failed-login limit.
- **HA standby panel.** The router accepts the panel's user only from `ROUTER_API_SOURCE_IPS`, and only the addresses
  the engineer allowed on the router's API service ("Available From", IP → Services → api-ssl / api) and firewall get
  through. List the HA standby panel's outbound address in `ROUTER_API_SOURCE_IPS`, and have the engineer add it to
  the router's API allowed list (Available From) and firewall next to the active panel's address, or the standby
  cannot reach routers after a failover.

## API connection timeouts and errors

Each transport has three bounded phases, no retries: TCP connect 3 s (no answer: `offline`, firewall / address), TLS
handshake 5 s and login 5 s (the router answered: `timeout`, never a firewall drop; the message names the phase).
A refused login lists every cause RouterOS answers the same way ("invalid user name or password"): user name and
password, the group's api and read policies, and the user's Allowed Address with this server's
`ROUTER_API_SOURCE_IPS`; no single cause is claimed. Applies to the setup-made and hand-made logins alike.

## Router API destinations

The panel never connects router APIs to loopback, link-local (incl. 169.254.169.254), multicast, NAT64 prefixes, its
own subnets or `ROUTER_API_BLOCKED_CIDRS`. Every IPv4-mapped spelling (`::ffff:127.0.0.1`, `::ffff:7f00:1`,
`0:0:0:0:0:ffff:…`) is checked as its IPv4 address; deprecated IPv4-compatible `::a.b.c.d` is refused. Names are resolved once and every address must pass; the connection uses that IP.
Private addresses: allowed in the tenant's **Settings → Router networks**; with no list, only for the ISP's own
routers (existing deployments). Applies to Save and connect, live graphs, ping and Re-test.

## Scripts

`mikrotik/setup.rsc` and `remove.rsc` are rendered from `apps/api/src/network/routeros/setup-script.ts`; a unit test
fails when they differ. Edit the template, `pnpm --filter @isp/api build`, then regenerate:

```
node -e "import('./apps/api/dist/network/routeros/setup-script.js').then(m=>{const f=require('fs');f.writeFileSync('mikrotik/setup.rsc',m.renderSetupScript(m.MANUAL_DEFAULTS));f.writeFileSync('mikrotik/remove.rsc',m.renderRemoveScript())})"
```

Any template change needs the CHR lab (`docs/runbooks/mikrotik-lab.md`) on v6.49 and v7 before release.

`EGRESS_CHECK_URL` (off unless set): compares this server's outbound IP with `ROUTER_API_SOURCE_IPS` and the CoA
sources, cached, in the background.
