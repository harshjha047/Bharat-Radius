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

## Checklist and Re-test

`GET /nas/:id/setup/status` only reads stored results; opening a page never contacts the router. **Re-test**
(`POST /nas/:id/setup/verify`, `nas.write`, audited, once a minute per router):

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
