/**
 * RouterOS v6 guided setup: short blocks the admin pastes into the router terminal one at a time. Nothing is
 * downloaded, so routers without a trusted CA (every v6) need no certificate check. Values come from the same tenant
 * and router settings as the one-line install (setup-script.ts); names and tags match it ("isp-radius").
 *
 * Every block is idempotent (safe to paste again) and touches only entries tagged isp-radius, the panel's API group
 * and user, and the settings it names. An operator's own RADIUS entry for this server is left as it is (the
 * verification checks it). Read-only blocks (preflight, readback) change nothing.
 */
import {
  API_USER,
  DHCP_SECTION,
  HOTSPOT_SECTION,
  PAY_SECTION,
  READ_POLICY,
  rosList,
  rosString,
  WRITE_POLICY,
} from './setup-script.js';
import type { ServicePick } from './services.js';

export interface GuidedParams extends Partial<ServicePick> {
  radiusIp: string;
  radiusSecret: string;
  authPort: number;
  acctPort: number;
  /** The router's registered IP: RADIUS source address only when it is an address on the router. */
  srcAddress: string;
  /** The ISP's accounting interval (seconds). */
  interimSeconds: number;
  /** The router's CoA port as saved in the panel. */
  coaPort: number;
  /** Where CoA comes from (the RADIUS server, CHR-018). */
  coaIps: string[];
  /** Old RADIUS during migration ("" = none): its CoA stays allowed. */
  fallbackIp: string;
  /** A name the router resolves in the DNS preflight (the panel's host). */
  dnsName: string;
  /** Addresses the panel connects to the router API from. */
  apiIps: string[];
  apiPassword: string;
  /** Unencrypted api: only with the admin's explicit consent, and the panel's login is read-only. Otherwise api-ssl. */
  plainApi: boolean;
  /** Limit an api service that is open to every address to the panel's IPs (admin opt-in). */
  restrictApiService: boolean;
  /** Name (and common name) of the self-signed api-ssl certificate made when api-ssl has none. */
  certName: string;
  /** The pay page, and what expired customers may reach besides it. */
  appIp: string;
  payPort: number;
  payDomains: string[];
}

export interface GuidedStep {
  key:
    | 'preflight'
    | 'radius'
    | 'ppp-aaa'
    | 'coa-listener'
    | 'coa-firewall'
    | 'pay-page'
    | 'hotspot'
    | 'dhcp'
    | 'api-group'
    | 'api-user'
    | 'api-service'
    | 'readback';
  title: string;
  detail: string;
  /** true: reads only, changes nothing on the router. */
  readOnly: boolean;
  command: string;
}

export const GUIDED_GROUP = 'isp-radius-api';

/** Writing blocks stop on anything but v6 (v7 uses the one-line install; its menus differ, CHR-016). */
const V6_ONLY =
  ':if ([:pick [/system resource get version] 0 1] != "6") do={ :error "isp-radius: these commands are for RouterOS v6; use the one-line install on v7" }';

export const block = (lines: string[]) => `{\n${lines.join('\n')}\n}`;

/** RouterOS time from seconds: 300 → 5m. */
const rosTime = (s: number) => (s % 60 === 0 ? `${s / 60}m` : `${s}s`);

/** Moves the new rules in `$new` (in order) above the first other configured rule, keeping their order (CHR-019). */
const MOVE_TO_TOP = [
  ':local anchor ""',
  ':foreach f in=[/ip firewall filter find where dynamic=no] do={ :if ($anchor = "" && [:typeof [:find $new $f]] = "nil") do={ :set anchor $f } }',
  ':if ($anchor != "") do={ :foreach r in=$new do={ /ip firewall filter move numbers=$r destination=$anchor } }',
];

/** Our RADIUS entry also serves `key` after these lines; without a usable entry the block stops there. */
export const serveLines = (radiusIp: string, key: 'hotspot' | 'dhcp') => [
  ':local served false',
  `:foreach i in=[/radius find where address=[:toip ${rosString(radiusIp)}] !disabled] do={`,
  `  :local all "${key}"`,
  '  :local has false',
  `  :foreach x in=[:toarray [/radius get $i service]] do={ :if ($x = "${key}") do={ :set has true }; :set all "$all,$x" }`,
  '  :if (!$has && [:typeof [:find [:tostr [/radius get $i comment]] "isp-radius"]] != "nil") do={ /radius set $i service=$all; :set has true }',
  '  :if ($has) do={ :set served true }',
  '}',
  `:if (!$served) do={ :error "isp-radius: no RADIUS entry for ${radiusIp} serves ${key}: do the RADIUS server step first, or add ${key} to the service of your own entry. Nothing was switched." }`,
];

/**
 * Paste commands that connect the picked Hotspot profiles / DHCP servers to RADIUS: v6 and v7, the setup script's own
 * sections. Our RADIUS entry serves them first; without a usable entry the block stops before it switches anything.
 */
export function renderServiceSteps(radiusIp: string, pick: ServicePick): GuidedStep[] {
  const steps = (key: 'hotspot' | 'dhcp', title: string, detail: string, names: string, section: string) => ({
    key,
    title,
    detail,
    readOnly: false,
    command: block([
      ':local errors ""',
      names,
      ...serveLines(radiusIp, key),
      section,
      ':if ($errors != "") do={ :put "isp-radius: FAILED: $errors check the names and paste this again" }',
    ]),
  });
  return [
    ...(pick.hotspotProfiles.length
      ? [
          steps(
            'hotspot',
            'Hotspot logins through RADIUS',
            `Hotspot profiles ${pick.hotspotProfiles.join(', ')}: customers log in through RADIUS, with accounting every 5 minutes. Every Hotspot on these profiles is connected; other profiles are not changed.`,
            `:local hotspotProfiles ${rosList(pick.hotspotProfiles)}`,
            HOTSPOT_SECTION,
          ),
        ]
      : []),
    ...(pick.dhcpServers.length
      ? [
          steps(
            'dhcp',
            'DHCP servers for Static IP customers',
            `DHCP servers ${pick.dhcpServers.join(', ')} give leases only to MACs registered as Static IP customers from now on. Other DHCP servers are not changed.`,
            `:local dhcpServers ${rosList(pick.dhcpServers)}`,
            DHCP_SECTION,
          ),
        ]
      : []),
  ];
}

/** Moves our RADIUS entry before the first other one, by ID (never by list number). Nothing else changes. */
export const renderPutFirst = (radiusIp: string) =>
  block([
    `:local ours [/radius find where address=[:toip ${rosString(radiusIp)}] !disabled]`,
    `:if ([:len $ours] = 0) do={ :error "isp-radius: no RADIUS entry for ${radiusIp} on this router" }`,
    ':local first ""',
    ':foreach i in=[/radius find] do={ :if ([:len $first] = 0 && [:typeof [:find $ours $i]] = "nil") do={ :set first $i } }',
    ':if ([:len $first] > 0) do={ :foreach i in=$ours do={ /radius move numbers=$i destination=$first } }',
    ':put "isp-radius: our RADIUS server is first"',
  ]);

export function renderGuidedV6(p: GuidedParams): GuidedStep[] {
  const ip = rosString(p.radiusIp);
  const svc = p.plainApi ? 'api' : 'api-ssl';
  const coaAllow = [...new Set([...p.coaIps, ...(p.fallbackIp ? [p.fallbackIp] : [])])];
  const panel = p.apiIps.map((x) => `${x}/32`);
  // Write access only over api-ssl.
  const write = !p.plainApi;
  const policy = write ? WRITE_POLICY : READ_POLICY;

  return [
    {
      key: 'preflight',
      title: 'Check the router (read-only)',
      detail:
        'Shows the RouterOS version, whether DNS works, whether the RADIUS server answers ping, and the RADIUS, PPP AAA, CoA and API settings the next steps change. Changes nothing.',
      readOnly: true,
      command: block([
        ':put ("RouterOS " . [/system resource get version] . " on " . [/system identity get name])',
        ':if ([:pick [/system resource get version] 0 1] != "6") do={ :put "isp-radius: this is not RouterOS v6: use the one-line install instead" }',
        `:do { :put ("DNS ok: " . ${rosString(p.dnsName)} . " = " . [:resolve ${rosString(p.dnsName)}]) } on-error={ :put ("DNS FAILED: cannot resolve " . ${rosString(p.dnsName)} . " (set /ip dns servers)") }`,
        `:put ("ping RADIUS " . ${ip} . ": " . [/ping ${p.radiusIp} count=3] . "/3 replies (ICMP may be filtered; RADIUS itself is UDP ${p.authPort}/${p.acctPort})")`,
        `:put ("RADIUS entries for " . ${ip} . ": " . [:len [/radius find where address=${p.radiusIp}]])`,
        ':put ("PPP AAA use-radius=" . [/ppp aaa get use-radius] . " accounting=" . [/ppp aaa get accounting] . " interim-update=" . [/ppp aaa get interim-update])',
        ':put ("RADIUS incoming (CoA) accept=" . [/radius incoming get accept] . " port=" . [/radius incoming get port])',
        ':foreach s in={"api";"api-ssl"} do={ :foreach i in=[/ip service find where name=$s] do={ :put ($s . " port=" . [/ip service get $i port] . " disabled=" . [/ip service get $i disabled] . " address=" . [:tostr [/ip service get $i address]]) } }',
      ]),
    },
    {
      key: 'radius',
      title: 'RADIUS server',
      detail: `Adds this server (${p.radiusIp}, ports ${p.authPort}/${p.acctPort}, for PPP) or updates the entry an earlier run made. A RADIUS entry for ${p.radiusIp} that you made yourself is left as it is: the verification checks it.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        // an IP value, as /radius stores it (a string would never match in find, and re-runs would add duplicates)
        `:local ip [:toip ${ip}]`,
        `:local src ${rosString(p.srcAddress)}`,
        ':local onRouter false',
        ':foreach a in=[/ip address find] do={ :local x [/ip address get $a address]; :if ([:pick $x 0 [:find $x "/"]] = $src) do={ :set onRouter true } }',
        ':local others 0',
        ':foreach i in=[/radius find where address=$ip] do={ :if ([:typeof [:find [:tostr [/radius get $i comment]] "isp-radius"]] = "nil") do={ :set others ($others + 1) } }',
        ':if ($others > 0) do={',
        '  :put "isp-radius: a RADIUS entry for $ip that is not ours exists: left as it is (Verify checks its ports and service; fix it there, or remove it and paste this again)"',
        '} else={',
        '  :local mine [/radius find where address=$ip comment~"isp-radius"]',
        `  :if ([:len $mine] = 0) do={ :set mine [/radius add address=$ip secret=${rosString(p.radiusSecret)} service=ppp authentication-port=${p.authPort} accounting-port=${p.acctPort} timeout=1s comment="isp-radius primary"] } else={ /radius set $mine secret=${rosString(p.radiusSecret)} authentication-port=${p.authPort} accounting-port=${p.acctPort} timeout=1s disabled=no }`,
        '  :if ($onRouter) do={ /radius set $mine src-address=$src }',
        '  :foreach i in=$mine do={ :if ([:typeof [:find [:tostr [/radius get $i service]] "ppp"]] = "nil") do={ :put "isp-radius: this entry is not used for PPP: add ppp to its service" } }',
        '  :put "isp-radius: RADIUS server $ip ready"',
        '}',
      ]),
    },
    {
      key: 'ppp-aaa',
      title: 'PPP AAA and accounting',
      detail: `PPP logins use RADIUS, with accounting every ${rosTime(p.interimSeconds)}. On RouterOS 6.49.22 / 6.49.23 these values have been seen to revert after a setup script (CHR-012, cause unknown): check /ppp aaa print again before you press Verify.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        `/ppp aaa set use-radius=yes accounting=yes interim-update=${rosTime(p.interimSeconds)}`,
        ':put ("PPP AAA use-radius=" . [/ppp aaa get use-radius] . " accounting=" . [/ppp aaa get accounting] . " interim-update=" . [/ppp aaa get interim-update])',
      ]),
    },
    {
      key: 'coa-listener',
      title: 'CoA listener',
      detail: `The router accepts CoA / Disconnect (speed changes, kicks) on UDP ${p.coaPort}, the CoA port saved for this router.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        `/radius incoming set accept=yes port=${p.coaPort}`,
        ':put ("RADIUS incoming accept=" . [/radius incoming get accept] . " port=" . [/radius incoming get port])',
      ]),
    },
    {
      key: 'coa-firewall',
      title: 'CoA only from the RADIUS server',
      detail: `Firewall: CoA on UDP ${p.coaPort} is accepted from ${coaAllow.join(', ')} and dropped from everyone else. The rules go above your own rules; your rules are not changed. Unchanged rules are kept as they are.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        `:local coaPort "${p.coaPort}"`,
        `:local allow ${rosList(coaAllow)}`,
        ':local old [/ip firewall filter find where comment~"isp-radius: CoA"]',
        ':local same ([:len $old] = ([:len $allow] + 1))',
        ':foreach a in=$allow do={ :if ([:len [/ip firewall filter find where comment~"isp-radius: CoA" chain=input protocol="udp" dst-port=$coaPort src-address=$a action=accept !disabled]] != 1) do={ :set same false } }',
        ':if ([:len [/ip firewall filter find where comment~"isp-radius: CoA" chain=input protocol="udp" dst-port=$coaPort action=drop !disabled]] != 1) do={ :set same false }',
        ':if ($same) do={ :put "isp-radius: CoA firewall rules unchanged" } else={',
        '  :local new [:toarray ""]',
        '  :foreach a in=$allow do={ :set new ($new, [/ip firewall filter add chain=input protocol=udp dst-port=$coaPort src-address=$a action=accept comment="isp-radius: CoA from RADIUS"]) }',
        '  :set new ($new, [/ip firewall filter add chain=input protocol=udp dst-port=$coaPort action=drop comment="isp-radius: CoA from others"])',
        ...MOVE_TO_TOP.map((l) => `  ${l}`),
        '  # the earlier isp-radius CoA rules go only after the new ones are in place',
        '  /ip firewall filter remove $old',
        '  :put "isp-radius: CoA firewall rules set"',
        '}',
      ]),
    },
    {
      key: 'pay-page',
      title: 'Pay page for expired customers',
      detail: `Web traffic (port 80) of customers in address list "expired" goes to the pay page ${p.appIp}:${p.payPort}; they still reach the payment sites (address list isp-pay-allow). The rule goes above your own NAT rules; your rules are not changed.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        ':local errors ""',
        ':local tag "isp-radius"',
        `:local payDomains ${rosList(p.payDomains)}`,
        `:local appIp ${rosString(p.appIp)}`,
        `:local payPort ${p.payPort}`,
        PAY_SECTION,
        ':if ($errors != "") do={ :put "isp-radius: FAILED: $errors paste this step again" } else={ :put "isp-radius: expired customers go to the pay page" }',
      ]),
    },
    ...renderServiceSteps(p.radiusIp, {
      hotspotProfiles: p.hotspotProfiles ?? [],
      dhcpServers: p.dhcpServers ?? [],
    }),
    {
      key: 'api-group',
      title: write ? 'API group for the panel' : 'Read-only API group for the panel',
      detail: write
        ? `Group ${GUIDED_GROUP} with policies ${policy}: write is for the IP pools, Hotspots and DHCP servers you set in the panel, over api-ssl only.`
        : `Group ${GUIDED_GROUP} with policies api, read and test only (read-only).`,
      readOnly: false,
      command: block([
        V6_ONLY,
        `:local g "${GUIDED_GROUP}"`,
        `:if ([:len [/user group find where name=$g]] = 0) do={ /user group add name=$g policy=${policy} comment=isp-radius } else={ /user group set [find where name=$g] policy=${policy} }`,
        ':put ("isp-radius: group $g policy=" . [:tostr [/user group get [find where name=$g] policy]])',
      ]),
    },
    {
      key: 'api-user',
      title: 'API user for the panel',
      detail: p.apiIps.length
        ? `User ${API_USER} in group ${GUIDED_GROUP}, with a password generated for this router, that can log in only from the panel’s IPs (${panel.join(', ')}).`
        : `User ${API_USER} in group ${GUIDED_GROUP}, with a password generated for this router. Not limited by address: ROUTER_API_SOURCE_IPS is not set on this server.`,
      readOnly: false,
      command: block([
        V6_ONLY,
        `:local u "${API_USER}"`,
        `:local pw ${rosString(p.apiPassword)}`,
        `:if ([:len [/user find where name=$u]] = 0) do={ /user add name=$u group=${GUIDED_GROUP} password=$pw comment=isp-radius } else={ /user set [find where name=$u] group=${GUIDED_GROUP} password=$pw }`,
        ...(p.apiIps.length
          ? [`:local from ${rosList(panel)}`, '/user set [find where name=$u] address=$from']
          : []),
        ':put "isp-radius: user $u ready"',
      ]),
    },
    {
      key: 'api-service',
      title: p.plainApi ? 'API service (unencrypted api, your choice)' : 'API service (api-ssl, encrypted)',
      detail: [
        p.plainApi
          ? 'The plain api service: you allowed the unencrypted api, so the password and data are readable on the network path.'
          : `The api-ssl service. If it has no certificate, a self-signed one (${p.certName}) is made and assigned; a certificate it already has is kept.`,
        'A service that is off is turned on for the panel’s IPs only. A service with an address list gets the panel’s IPs added.',
        p.restrictApiService
          ? 'A service open to every address is limited to the panel’s IPs (your choice).'
          : 'A service open to every address stays open (the API user itself only accepts the panel’s IPs).',
        'The firewall accepts the panel’s IPs on its port, above your own rules.',
      ].join(' '),
      readOnly: false,
      command: block([
        V6_ONLY,
        `:local svcName "${svc}"`,
        `:local ips ${rosList(panel)}`,
        `:local restrict ${p.restrictApiService}`,
        ':local s [/ip service find where name=$svcName]',
        ...(p.plainApi
          ? []
          : [
              ':local cur [:tostr [/ip service get $s certificate]]',
              ':if ($cur = "" || $cur = "none") do={',
              `  :local cn ${rosString(p.certName)}`,
              '  :local fp do={ :local f ""; :do { :set f [:tostr [/certificate get [find where name=$1] fingerprint]] } on-error={}; :return $f }',
              '  :if ([:len [/certificate find where name=$cn]] = 0) do={ /certificate add name=$cn common-name=$cn key-usage=digital-signature,key-encipherment,tls-server,key-cert-sign days-valid=3650 }',
              '  # signed also when an earlier paste stopped before signing finished (an unsigned one has no fingerprint)',
              '  :if ([:len [$fp $cn]] = 0) do={ :do { /certificate set [find where name=$cn] key-usage=digital-signature,key-encipherment,tls-server,key-cert-sign } on-error={}; :do { /certificate sign $cn } on-error={} }',
              '  :local t 0',
              '  :while ($t < 30 && [:len [$fp $cn]] = 0) do={ :delay 1s; :set t ($t + 1) }',
              '  :if ([:len [$fp $cn]] = 0) do={ :error "isp-radius: certificate $cn is not signed yet: paste this step again in a minute" }',
              '  /ip service set $s certificate=$cn',
              '  :put "isp-radius: api-ssl certificate $cn assigned"',
              '} else={ :put "isp-radius: api-ssl keeps its certificate $cur" }',
            ]),
        ...(panel.length
          ? [
              ':local addr [/ip service get $s address]',
              ':if ([:typeof $addr] = "str") do={ :set addr [:toarray $addr] }',
              // an operator's address list is extended, never replaced (also on a service that was off)
              ':if ([:len $addr] > 0) do={',
              '  :foreach a in=$ips do={ :if ([:typeof [:find $addr $a]] = "nil") do={ :set addr ($addr, $a) } }',
              '  /ip service set $s address=$addr',
              '}',
              ':if ([/ip service get $s disabled]) do={',
              '  :if ([:len $addr] = 0) do={ /ip service set $s address=$ips }',
              '  /ip service set $s disabled=no',
              '  :put "isp-radius: $svcName turned on for the panel"',
              '} else={',
              '  :if ([:len $addr] = 0) do={',
              '    :if ($restrict) do={ /ip service set $s address=$ips; :put "isp-radius: $svcName limited to the panel (your choice)" } else={ :put "isp-radius: $svcName stays open to every address" }',
              '  }',
              '}',
              // add-before-remove, like the CoA rules: idempotent whatever find matches on addresses
              ':local svcPort [:tostr [/ip service get $s port]]',
              ':local old [/ip firewall filter find where comment~"isp-radius: $svcName from panel"]',
              ':local new [:toarray ""]',
              `:foreach a in=${rosList(p.apiIps)} do={ :set new ($new, [/ip firewall filter add chain=input protocol=tcp dst-port=$svcPort src-address=$a action=accept comment="isp-radius: $svcName from panel"]) }`,
              ...MOVE_TO_TOP,
              '/ip firewall filter remove $old',
            ]
          : [
              ':if ([/ip service get $s disabled]) do={ /ip service set $s disabled=no; :put "isp-radius: $svcName turned on" }',
            ]),
        ':put ("isp-radius: " . $svcName . " port " . [/ip service get $s port] . " disabled=" . [/ip service get $s disabled])',
      ]),
    },
    {
      key: 'readback',
      title: 'Read back (read-only), then Verify in the panel',
      detail:
        'Prints what the router now has (no secrets). Then press Verify configuration in the panel: it logs in with the new API user, reads the same settings and sends a harmless test CoA. Changes nothing.',
      readOnly: true,
      command: block([
        `:foreach i in=[/radius find where address=${p.radiusIp}] do={ :put ("RADIUS " . [/radius get $i address] . " service=" . [:tostr [/radius get $i service]] . " ports=" . [/radius get $i authentication-port] . "/" . [/radius get $i accounting-port] . " disabled=" . [/radius get $i disabled] . " comment=" . [:tostr [/radius get $i comment]]) }`,
        ':put ("PPP AAA use-radius=" . [/ppp aaa get use-radius] . " accounting=" . [/ppp aaa get accounting] . " interim-update=" . [/ppp aaa get interim-update])',
        ':put ("RADIUS incoming accept=" . [/radius incoming get accept] . " port=" . [/radius incoming get port])',
        ':foreach i in=[/ip firewall filter find where comment~"isp-radius"] do={ :put ("firewall: " . [/ip firewall filter get $i comment] . " from " . [:tostr [/ip firewall filter get $i src-address]] . " port " . [:tostr [/ip firewall filter get $i dst-port]] . " " . [/ip firewall filter get $i action] . " disabled=" . [/ip firewall filter get $i disabled]) }',
        `:foreach i in=[/user find where name="${API_USER}"] do={ :put ("API user ${API_USER} group=" . [/user get $i group] . " address=" . [:tostr [/user get $i address]]) }`,
        `:foreach i in=[/ip service find where name="${svc}"] do={ :put ("${svc} port=" . [/ip service get $i port] . " disabled=" . [/ip service get $i disabled] . " address=" . [:tostr [/ip service get $i address]]) }`,
      ]),
    },
  ];
}
