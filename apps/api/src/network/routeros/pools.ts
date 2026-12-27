/** /ip pool on a router: what is there, what the panel may touch, and whether a pool reaches the internet. */
import { parseIp, subnet, toIp, type Subnet } from '../ipv4.js';
import type { RouterOsReply } from './client.js';

type Row = Record<string, string>;
type Run = (words: string[]) => Promise<RouterOsReply>;

/** Comment on pools the panel created on a router; only those are ever changed or removed there. */
export const POOL_COMMENT = 'isp-radius pool';
export const isPanelPool = (r: Row) => r.comment === POOL_COMMENT;

export const readPools = async (run: Run) =>
  (await run(['/ip/pool/print', '=.proplist=.id,name,ranges,comment'])).re;

/** The Hotspots and DHCP servers that hand out one of these pools, in words. `unread`: a menu did not answer. */
export async function readPoolUsers(run: Run, names: string[]): Promise<{ by: string[]; unread?: unknown }> {
  const out: { by: string[]; unread?: unknown } = { by: [] };
  for (const [menu, what] of [
    ['/ip/dhcp-server', 'DHCP server'],
    ['/ip/hotspot', 'Hotspot'],
    ['/ip/hotspot/user/profile', 'Hotspot user profile'],
  ])
    try {
      for (const r of (await run([`${menu}/print`, '=.proplist=name,address-pool'])).re)
        if (names.includes(r['address-pool'] ?? '')) out.by.push(`${what} ${r.name}`);
    } catch (e) {
      out.unread = e;
    }
  return out;
}

/** Addresses the router uses itself: on its interfaces, and as the local address of its PPP profiles. */
export const readOwnIps = async (run: Run) =>
  ownIps(
    (await run(['/ip/address/print', '=.proplist=address'])).re,
    (await run(['/ppp/profile/print', '=.proplist=local-address'])).re,
  );
export function ownIps(addresses: Row[], pppProfiles: Row[]): string[] {
  const all = [...addresses.map((r) => r.address), ...pppProfiles.map((r) => r['local-address'])];
  return [...new Set(all.map((x) => (x ?? '').split('/')[0]!))].filter((x) => parseIp(x) !== null);
}

/** "a-b,c,d/nn" as sorted [first, last] pairs, neighbours joined. Anything else (IPv6) is left out. */
function spans(ranges: string): [number, number][] {
  const all = ranges.split(/[,;]/).flatMap((part): [number, number][] => {
    const s = part.includes('/') ? cidrSpan(part) : null;
    if (s) return [s];
    const [a, b = a] = part.split('-').map((x) => parseIp(x));
    return a != null && b != null && a <= b ? [[a, b]] : [];
  });
  const out: [number, number][] = [];
  for (const [a, b] of all.sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Every address of a prefix of any length (subnet() takes /16 to /32 only). */
function cidrSpan(cidr: string): [number, number] | null {
  const [ip, p] = cidr.trim().split('/');
  const n = parseIp(ip ?? '');
  if (n === null || !/^\d{1,2}$/.test(p ?? '') || Number(p) > 32) return null;
  const size = 2 ** (32 - Number(p));
  const first = n - (n % size);
  return [first, first + size - 1];
}

const text = (s: [number, number][]) =>
  s.map(([a, b]) => (a === b ? toIp(a) : `${toIp(a)}-${toIp(b)}`)).join(',');

/** Do two addresses, prefixes (any length) or ranges share an address? */
export const touches = (a: string, b: string) =>
  spans(a).some(([x, y]) => spans(b).some(([p, q]) => x <= q && p <= y));

export const sameRanges = (a: string, b: string) => text(spans(a)) === text(spans(b));

/** RouterOS ranges of a block without the router's own addresses ('' = nothing left). */
export function rangesWithout(s: Subnet, own: string[]): string {
  const out: [number, number][] = [];
  let from = parseIp(s.first)!;
  const last = parseIp(s.last)!;
  for (const ip of own.map((x) => parseIp(x)!).sort((a, b) => a - b)) {
    if (ip < from || ip > last) continue;
    if (ip > from) out.push([from, ip - 1]);
    from = ip + 1;
  }
  if (from <= last) out.push([from, last]);
  return text(out);
}

/** Why a pool cannot go on the router next to the ones there. `names`: the pool's own name(s), new and old. */
export function poolConflict(
  rows: Row[],
  names: string[],
  s: Subnet,
): { path: 'name' | 'cidr'; message: string } | null {
  const others = rows.filter((r) => !(isPanelPool(r) && names.includes(r.name ?? '')));
  const same = others.find((r) => r.name?.toLowerCase() === names[0]!.toLowerCase());
  if (same)
    return {
      path: 'name',
      message: `The router already has a pool named ${same.name} that the panel did not create. It is left as it is: pick another name`,
    };
  const [[a, b]] = spans(`${s.first}-${s.last}`) as [[number, number]];
  const hit = others.find((r) => spans(r.ranges ?? '').some(([x, y]) => x <= b && a <= y));
  return hit
    ? { path: 'cidr', message: `Overlaps pool ${hit.name} (${hit.ranges}), which is already on the router` }
    : null;
}

/** NAT and address lists, for natCovers. */
export async function readNat(run: Run): Promise<{ rules: Row[]; lists: Row[] }> {
  const rules = (
    await run([
      '/ip/firewall/nat/print',
      '?chain=srcnat',
      '=.proplist=chain,action,disabled,out-interface,out-interface-list,src-address,src-address-list,dst-address,dst-address-list,protocol,comment',
    ])
  ).re;
  const lists: Row[] = [];
  for (const list of new Set(rules.map((r) => r['src-address-list']).filter((x) => x && !x.startsWith('!'))))
    lists.push(
      ...(await run(['/ip/firewall/address-list/print', `?list=${list}`, '=.proplist=list,address,disabled']))
        .re,
    );
  return { rules, lists };
}

const on = (r: Row) => r.disabled !== 'true' && r.disabled !== 'yes';
const positive = (v: string | undefined) => !!v && !v.startsWith('!');

/** Whether a source NAT rule takes the whole pool to the internet. Rules for some traffic only do not count. */
export function natCovers(rules: Row[], lists: Row[], cidr: string): boolean {
  const s = subnet(cidr, undefined, true)!;
  const [[a, b]] = spans(`${s.first}-${s.last}`) as [[number, number]];
  const inside = (ranges: string) => spans(ranges).some(([x, y]) => x <= a && b <= y);
  const touches = (ranges: string) => spans(ranges).some(([x, y]) => x <= b && a <= y);
  return rules.some((r) => {
    if (r.chain !== 'srcnat' || !on(r)) return false;
    if (!['masquerade', 'src-nat', 'netmap', 'same'].includes(r.action ?? '')) return false;
    if (r.protocol || positive(r['dst-address']) || positive(r['dst-address-list'])) return false;
    const src = r['src-address'];
    if (src && (src.startsWith('!') ? touches(src.slice(1)) : !inside(src))) return false;
    const list = r['src-address-list'];
    return (
      !positive(list) ||
      inside(
        lists
          .filter((l) => l.list === list && on(l))
          .map((l) => (/[-/]/.test(l.address ?? '') ? l.address : `${l.address}/32`))
          .join(','),
      )
    );
  });
}
