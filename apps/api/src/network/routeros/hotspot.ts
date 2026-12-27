/**
 * A new Hotspot on a free port: address, pool, DHCP, Hotspot with RADIUS, NAT. One list of parts serves the API run
 * and the paste commands, so both make the same thing. DNS stays closed: a Hotspot answers its own customers on its
 * own (lab, 6.49 and 7) and the router's DNS setting is not touched.
 */
import type { Subnet } from '../ipv4.js';
import type { RouterOsReply } from './client.js';
import { block, serveLines, type GuidedStep } from './guided-v6.js';
import {
  isPanelPool,
  natCovers,
  POOL_COMMENT,
  rangesWithout,
  readNat,
  sameRanges,
  touches,
} from './pools.js';
import { rosString } from './setup-script.js';
import { uplinksOf } from './uplink.js';

type Row = Record<string, string>;
type Run = (words: string[]) => Promise<RouterOsReply>;

/** One row on the router. `key`: the field that says the row is ours. */
interface Part {
  menu: string;
  key: 'name' | 'comment';
  row: Row;
}
export interface HotspotPlan {
  port: string;
  cidr: string;
  /** Pool, DHCP server, Hotspot and Hotspot profile all have this name. */
  name: string;
  mark: string;
  parts: Part[];
}

const POOL = '/ip/pool';
/** Set again by connectServices; another interval is not another Hotspot. */
const LOOSE = 'radius-interim-update';
const yes = (v: string | undefined) => v === 'yes' || v === 'true';
const same = (a: string | undefined, b: string) =>
  a === b || (b === 'yes' && a === 'true') || (b === 'no' && a === 'false');

export const isPart = (r: Row, p: Part) =>
  Object.entries(p.row).every(([k, v]) =>
    k === LOOSE ? true : k === 'ranges' ? sameRanges(r[k] ?? '', v) : same(r[k], v),
  );

/** Everything the checks look at (read-only). A read that fails stops the run: nothing is assumed to be free. */
export async function readHotspotState(run: Run) {
  const rows = async (...words: string[]) => (await run(words)).re;
  return {
    interfaces: await rows('/interface/print', '=.proplist=name,type,slave'),
    bridged: await rows('/interface/bridge/port/print', '=.proplist=interface,bridge'),
    vlans: await rows('/interface/vlan/print', '=.proplist=name,interface'),
    pppoeClients: await rows('/interface/pppoe-client/print', '=.proplist=name,interface'),
    dhcpClients: await rows('/ip/dhcp-client/print', '=.proplist=interface'),
    pppoeServers: await rows('/interface/pppoe-server/server/print', '=.proplist=service-name,interface'),
    pppProfiles: await rows('/ppp/profile/print', '=.proplist=local-address'),
    routes: await rows('/ip/route/print', '?dst-address=0.0.0.0/0'),
    dns: (await rows('/ip/dns/print'))[0] ?? {},
    nat: await readNat(run),
    /** The menus a part goes into, whole. */
    menus: await readMenus(run),
  };
}
type State = Awaited<ReturnType<typeof readHotspotState>>;

const MENUS = [
  '/ip/address',
  POOL,
  '/ip/hotspot/profile',
  '/ip/dhcp-server/network',
  '/ip/dhcp-server',
  '/ip/hotspot',
  '/ip/firewall/nat',
];
export async function readMenus(run: Run): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {};
  for (const m of MENUS) out[m] = (await run([`${m}/print`])).re;
  return out;
}

export function planHotspot(
  port: string,
  s: Subnet,
  pay: { ip: string; port: number },
  state: State,
): HotspotPlan {
  const name = `hs-${port.replace(/[^\w.-]/g, '-')}`.slice(0, 64);
  // Not the setup's "isp-radius" tag: running the setup again replaces every NAT rule that has it.
  const mark = `Bharat Radius hotspot ${port}`;
  const payMark = `${mark}: expired -> pay page`;
  const nat = state.menus['/ip/firewall/nat']!;
  const part = (menu: string, key: Part['key'], row: Row): Part => ({ menu, key, row });
  // Where the default route leaves: the port under a PPPoE or VLAN uplink never matches customer traffic.
  const uplinks = uplinksOf(state.routes);
  const hasNat = natCovers(
    state.nat.rules.filter(
      (r) =>
        r.comment !== mark &&
        !r['out-interface-list'] &&
        (!r['out-interface'] || uplinks.includes(r['out-interface'])),
    ),
    state.nat.lists,
    s.cidr,
  );
  const hasPay = nat.some(
    (r) =>
      r.chain === 'dstnat' &&
      r.action === 'dst-nat' &&
      r['src-address-list'] === 'expired' &&
      !r['src-address'] &&
      !yes(r.disabled),
  );
  return {
    port,
    cidr: s.cidr,
    name,
    mark,
    parts: [
      part('/ip/address', 'comment', { address: `${s.first}/${s.prefix}`, interface: port, comment: mark }),
      part(POOL, 'name', { name, ranges: rangesWithout(s, [s.first]), comment: POOL_COMMENT }),
      part('/ip/hotspot/profile', 'name', {
        name,
        'hotspot-address': s.first,
        'use-radius': 'yes',
        'radius-accounting': 'yes',
        [LOOSE]: '5m',
      }),
      part('/ip/dhcp-server/network', 'comment', {
        address: s.cidr,
        gateway: s.first,
        'dns-server': s.first,
        comment: mark,
      }),
      part('/ip/dhcp-server', 'name', { name, interface: port, 'address-pool': name, disabled: 'no' }),
      part('/ip/hotspot', 'name', { name, interface: port, profile: name, disabled: 'no' }),
      ...(hasNat
        ? []
        : [
            part('/ip/firewall/nat', 'comment', {
              chain: 'srcnat',
              'src-address': s.cidr,
              action: 'masquerade',
              comment: mark,
            }),
          ]),
      // The setup makes this rule for the whole router; one set up before that has none.
      ...(hasPay
        ? []
        : [
            part('/ip/firewall/nat', 'comment', {
              chain: 'dstnat',
              'src-address': s.cidr,
              'src-address-list': 'expired',
              protocol: 'tcp',
              'dst-port': '80',
              action: 'dst-nat',
              'to-addresses': pay.ip,
              'to-ports': String(pay.port),
              comment: payMark,
            }),
          ]),
    ],
  };
}

/** Ports that lead to the internet, down to the physical one, also while such a connection is down. */
function internetPorts(s: State): Set<string> {
  const out = new Set([
    ...uplinksOf(s.routes),
    ...[...s.pppoeClients, ...s.dhcpClients].map((r) => r.interface ?? ''),
  ]);
  // A Set visits what is added on the way: pppoe-out1 -> vlan10 -> ether1.
  for (const name of out)
    for (const r of [...s.pppoeClients, ...s.vlans]) if (r.name === name) out.add(r.interface ?? '');
  return out;
}

/** Why this port or block cannot be used. A part this panel made earlier is no reason. */
export function hotspotProblem(
  plan: HotspotPlan,
  s: State,
): { path: 'port' | 'cidr'; message: string } | null {
  const { port } = plan;
  const bad = (path: 'port' | 'cidr', message: string) => ({ path, message });
  const others = (menu: string) => {
    const mine = plan.parts.filter((p) => p.menu === menu);
    return s.menus[menu]!.filter((r) => !mine.some((p) => isPart(r, p)));
  };
  const on = (rows: Row[]) => rows.find((r) => r.interface === port);

  const iface = s.interfaces.find((r) => r.name === port);
  if (!iface) return bad('port', `The router has no port named ${port}`);
  if (!/^(ether|vlan|bridge|bond|wlan|wifi|cap)/.test(iface.type ?? ''))
    return bad('port', `${port} is not a port customers can connect to (${iface.type ?? 'unknown type'})`);
  if (!uplinksOf(s.routes).length)
    return bad(
      'port',
      'The router has no default route that names its port, so the panel cannot tell which one is the internet port',
    );
  if (internetPorts(s).has(port)) return bad('port', `${port} is an internet port of the router`);
  const bridge = on(s.bridged);
  if (bridge)
    return bad('port', `${port} is part of bridge ${bridge.bridge}: pick the bridge or a free port`);
  if (yes(iface.slave)) return bad('port', `${port} is part of another interface (bridge or bond)`);
  if (on(s.pppoeServers)) return bad('port', `${port} is used by a PPPoE server`);
  const dhcp = on(others('/ip/dhcp-server'));
  if (dhcp) return bad('port', `${port} is used by DHCP server ${dhcp.name}`);
  const hotspot = on(others('/ip/hotspot'));
  if (hotspot) return bad('port', `${port} is used by Hotspot ${hotspot.name}`);
  const address = on(others('/ip/address'));
  if (address) return bad('port', `${port} already has the address ${address.address}`);
  // A name we would use, taken by something else (or by an earlier Hotspot of another block).
  for (const p of plan.parts)
    if (others(p.menu).some((r) => r[p.key] === p.row[p.key]))
      return bad('port', `The router already has "${p.row[p.key]}" (${p.menu}) with other settings`);

  const used = [
    ...others('/ip/address').map((r) => r.address),
    ...others('/ip/dhcp-server/network').map((r) => r.address),
    ...s.pppProfiles.map((r) => r['local-address']),
  ].find((a) => a && touches(a, plan.cidr));
  if (used) return bad('cidr', `Overlaps ${used}, which the router already uses`);
  if (![s.dns.servers, s.dns['dynamic-servers'], s.dns['use-doh-server']].some(Boolean))
    return bad(
      'port',
      'The router has no DNS server (/ip dns servers): Hotspot customers could open no page',
    );
  return null;
}

/** Parts not on the router yet. */
export const missingParts = (plan: HotspotPlan, menus: Record<string, Row[]>) =>
  plan.parts.filter((p) => !menus[p.menu]!.some((r) => isPart(r, p)));

export const addPart = (run: Run, p: Part) =>
  run([`${p.menu}/add`, ...Object.entries(p.row).map(([k, v]) => `=${k}=${v}`)]);
export const isPool = (p: Part) => p.menu === POOL;

/**
 * Removes what came with this run: our rows that were not there before it. Found on the router, not from the
 * answers, so a row whose "done" never arrived goes too. Returns what is left.
 */
export async function undoParts(
  run: Run,
  plan: HotspotPlan,
  before: Record<string, Row[]>,
): Promise<string[]> {
  const left: string[] = [];
  for (const p of [...plan.parts].reverse())
    try {
      const had = new Set(before[p.menu]!.map((r) => r['.id']));
      for (const r of (await run([`${p.menu}/print`])).re)
        if (r[p.key] === p.row[p.key] && !had.has(r['.id']) && (!isPool(p) || isPanelPool(r)))
          await run([`${p.menu}/remove`, `=.id=${r['.id']!}`]);
    } catch {
      left.push(`${p.menu} ${p.row[p.key]}`);
    }
  return left;
}

/** The same Hotspot as commands to paste (v6 and v7). Adds only what is missing; a failed step removes what it added. */
export function renderHotspotStep(radiusIp: string, plan: HotspotPlan): GuidedStep {
  const cli = (menu: string) => menu.slice(1).replaceAll('/', ' ');
  const hotspotOf = (i: string, each: string) =>
    `:foreach x in=[:toarray [/radius get ${i} service]] do={ ${each} }`;
  return {
    key: 'hotspot',
    title: `New Hotspot on ${plan.port}`,
    detail: `Address, pool, DHCP, Hotspot with RADIUS and NAT for ${plan.cidr}. If a step fails, what this paste added is removed.`,
    readOnly: false,
    command: block([
      ':local had [:toarray ""]',
      `:foreach i in=[/radius find] do={ ${hotspotOf('$i', ':if ($x = "hotspot") do={ :set had ($had, $i) }')} }`,
      ...serveLines(radiusIp, 'hotspot'),
      ...plan.parts.map((_, i) => `:local new${i} ""`),
      ':do {',
      ...plan.parts.map((p, i) => {
        const values = Object.entries(p.row).map(([k, v]) => `${k}=${rosString(v)}`);
        return `  :if ([:len [/${cli(p.menu)} find where ${p.key}=${rosString(p.row[p.key]!)}]] = 0) do={ :set new${i} [/${cli(p.menu)} add ${values.join(' ')}] }`;
      }),
      `  :put "isp-radius: Hotspot ${plan.name} is on the router. Press Create Hotspot again in the panel."`,
      '} on-error={',
      ...plan.parts
        .map((p, i) => `  :if ([:len $new${i}] > 0) do={ /${cli(p.menu)} remove $new${i} }`)
        .reverse(),
      '  :foreach i in=[/radius find] do={',
      '    :local rest ""',
      '    :local serves false',
      `    ${hotspotOf('$i', ':if ($x = "hotspot") do={ :set serves true } else={ :set rest "$rest,$x" }')}`,
      '    :if ($serves && [:typeof [:find $had $i]] = "nil") do={ /radius set $i service=[:pick $rest 1 [:len $rest]] }',
      '  }',
      '  :error "isp-radius: FAILED: the router refused a step. What this paste added was removed."',
      '}',
    ]),
  };
}
