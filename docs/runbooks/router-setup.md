# Router setup (one-line install)

Routers → Add router opens the setup straight away; existing routers have **Set up on router** / **Run setup
again** in the row menu and on the router page.

1. The panel issues a single-use link (15 min) and shows one line to paste into the router terminal:
   `/tool fetch url=… dst-path=isp-radius-setup.rsc; /import …; /file remove …`.
2. The script is `mikrotik/setup.rsc` with every value filled in: secret, RADIUS host and ports
   (`RADIUS_PUBLIC_HOST`, instance ports), `srcAddress` (the registered IP, left to routing when it is not an
   address on the router), `appIp` (`ROUTER_APP_IP`, default `RADIUS_PUBLIC_HOST`), pay port, `apiIps`
   (`ROUTER_API_SOURCE_IPS`), pay domains (panel hosts + gateways), chosen hotspot profiles / DHCP servers, fallback.
3. It creates the read-only user `isp-radius-api` (group policies `api,read,test`, address-limited to `apiIps`),
   turns on a **disabled** api service for `apiIps` only (an enabled one is never changed beyond adding the IPs), and
   POSTs a report: RouterOS version, board, api/api-ssl state, pools, hotspot profiles, DHCP servers, PPPoE and uplink
   interfaces.
4. The report promotes the API login, sets RouterOS v6/v7, picks dashboard ports (busiest uplink + PPPoE) when none
   are set, and closes the link. The router page then shows the checklist: script ran · Radius hears the router
   (`nas_health` / `radpostauth`, wrong secret and wrong source address from `radius_events`) · API reachable (all
   transports probed, the working one saved) · CoA.

Routers that cannot fetch over HTTPS: **Get the file** downloads the same script; upload it and `/import` it. The
report link stays valid for 2 hours after issue.

Undo: **Remove from router** shows `mikrotik/remove.rsc` (also removes the API user).

`mikrotik/setup.rsc` and `remove.rsc` are rendered from `apps/api/src/network/routeros/setup-script.ts`; a unit test
fails when they differ. Edit the template, `pnpm --filter @isp/api build`, then regenerate:

```
node -e "import('./apps/api/dist/network/routeros/setup-script.js').then(m=>{const f=require('fs');f.writeFileSync('mikrotik/setup.rsc',m.renderSetupScript(m.MANUAL_DEFAULTS));f.writeFileSync('mikrotik/remove.rsc',m.renderRemoveScript())})"
```

Test a template change on the CHR lab (`docs/runbooks/mikrotik-lab.md`) before release: RouterOS rejects the whole
import on one syntax error.

## API login (live graphs)

Save and connect tries the saved port first, then 8728 (api) and 8729 (api-ssl), plain and TLS on a custom port, and
saves the one that logs in. When none does it names the step: service off / wrong port, allow-list
(Available From), firewall drop, or login/policy. The last result is kept as `apiHealth` and shown on the router list.

`EGRESS_CHECK_URL` (production default `https://api.ipify.org`, empty = off): at start and hourly the panel compares
its outbound IP with `ROUTER_API_SOURCE_IPS`; a mismatch is logged and shown on the Routers page.
