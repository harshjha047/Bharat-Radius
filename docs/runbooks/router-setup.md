# Router setup (one-line install)

Routers → Add router opens the setup straight away; existing routers have **Set up on router** / **Run setup
again** in the row menu and on the router page.

## Flow

1. The panel issues a single-use link (works once, 15 min) and one line for the router terminal:
   `/tool fetch url=… check-certificate=yes-without-crl …; :do { /import … } on-error={…}; /file remove …`.
   The router verifies the panel's certificate; the file (it holds the RADIUS secret) is deleted even when the
   import fails. Routers without the CA in their trust store (RouterOS v6, most v7 builds) refuse the download:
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
   existing plain login counts as that choice. TLS is not identity-checked (self-signed): documented risk.
5. The report (version, services, pools, hotspot / DHCP / PPPoE, uplinks, failed sections) takes the managed login
   into use, sets v6/v7 and dashboard ports when none are set. Re-runs reuse the managed password, so a missing
   report never splits router and panel.

## Automatic verification (no admin action)

On a valid report the panel records it as the attempt's proof of running and schedules a check (claimed atomically by
any API instance every 10 s, also started at once): it logs in with the script-made login, reads this attempt's mark
from `/radius` (comments carry ` a=<attemptId>`), takes the login into use only after it worked (never turning a
disabled login on, never TLS→plain), and queues one test CoA in the workers. Transient failures retry after 15 s,
30 s, 60 s, 120 s; 5 tries at most, then `failed` with the reason. A download without a report gets the same check
from 3 minutes later (60 s … 10 min backoff); finding the attempt's mark on the router proves it ran, but the router is
not marked set up (no report: other sections unconfirmed). Every write is guarded by the attempt id and a per-claim id:
a new link cancels the old attempt's job, and a stale or reclaimed job cannot overwrite newer results. A previously
working login proves nothing about a new attempt; only its report or its mark does.

## api-ssl certificate

Ours only: names `isp-radius-{ca,api}-<marker>-<suffix>`, common-names `isp-radius-{ca,api}.<marker>`; the marker is
random per router (kept by the panel), the suffix per attempt. Anything else, including a certificate named like ours
without the marker, is the operator's and is never changed or removed; a non-ours certificate on api-ssl is kept as is.

1. api-ssl uses our certificate and it is usable (private key, fingerprint, not expired, `tls-server`): kept
   (fingerprint unchanged).
2. Otherwise: our usable CA (`key-cert-sign`) or a new one (added, signed, waited for up to 30 s); an unusable CA is
   never removed. A new server certificate under a new name, signed by it, waited for, then assigned and read back.
   No renaming.
3. Only then are our older server certificates removed, and only if no service uses them (`/ip service`, hotspot,
   IPsec identities, SSTP, OpenVPN; a menu that cannot be read counts as "in use").
4. Any failure leaves api-ssl and its certificate as they were and reports `api-tls-<stage>` (check, ca, ca-sign,
   server, server-sign, assign, service). Never falls back to plain api.

Interrupted runs: an unsigned CA or server certificate is left unused (a server one is cleaned up on the next run; a CA
only by the remove script, when nothing it issued is left). A run stopped after assignment keeps the new certificate.
Validity dates are checked only through `expired` (no early renewal yet). TLS does not verify the router's identity
(no pinning): documented limitation.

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

States: attempt (active / reported / expired after 2 h), link (unused / used / expired), and the router's own
state are separate. A new link never makes a set-up router "Needs setup".

## Router API destinations

The panel never connects router APIs to loopback, link-local (incl. 169.254.169.254), multicast, its own subnets or
`ROUTER_API_BLOCKED_CIDRS`. Names are resolved once and every address must pass; the connection uses that IP.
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
