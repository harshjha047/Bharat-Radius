import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/** Where the panel may open router API connections (F7): never infrastructure, private networks only when approved. */

type Family = 'ipv4' | 'ipv6';
const fam = (ip: string): Family => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');

const ALWAYS: [string, number, Family][] = [
  ['0.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
  // NAT64 prefixes embed an IPv4 address the gateway connects to: treated like the IPv4 policy cannot see.
  ['64:ff9b::', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
];
const LOOPBACK: [string, number, Family][] = [
  ['127.0.0.0', 8, 'ipv4'],
  ['::1', 128, 'ipv6'],
];
const PRIVATE: [string, number, Family][] = [
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['fc00::', 7, 'ipv6'],
];

/** "10.0.0.0/8" → [net, prefix, family]; null when malformed. */
export function parseCidr(s: string): [string, number, Family] | null {
  const m = /^([^/\s]+)\/(\d{1,3})$/.exec(s.trim());
  if (!m || !isIP(m[1]!)) return null;
  const f = fam(m[1]!);
  const prefix = Number(m[2]);
  if (prefix > (f === 'ipv4' ? 32 : 128)) return null;
  try {
    new BlockList().addSubnet(m[1]!, prefix, f);
  } catch {
    return null;
  }
  return [m[1]!, prefix, f];
}

const list = (entries: [string, number, Family][]) => {
  const b = new BlockList();
  for (const [net, prefix, f] of entries) b.addSubnet(net, prefix, f);
  return b;
};

/** This server's own networks (container / host subnets): reaching them would expose internal services. */
function ownSubnets(): [string, number, Family][] {
  const out: [string, number, Family][] = [];
  for (const addrs of Object.values(networkInterfaces()))
    for (const a of addrs ?? []) {
      if (a.internal || !a.cidr) continue;
      const c = parseCidr(a.cidr);
      // An IPv6 global /64 of the host is fine to block too; skip only link-local (already blocked).
      if (c) out.push(c);
    }
  return out;
}

/** IPv6 text → its 8 groups; null when it is not IPv6. Accepts "::" and an embedded dotted quad. */
function groups6(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let s = ip.replace(/%.*$/, '');
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const all = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t];
  return all.length === 8 ? all.map((g) => parseInt(g, 16)) : null;
}

/**
 * One spelling per address before any check: every IPv4-mapped form ("::ffff:127.0.0.1", "::ffff:7f00:1",
 * "0:0:0:0:0:ffff:…") → "127.0.0.1"; deprecated IPv4-compatible "::a.b.c.d" (other than :: and ::1) → "0.0.0.0"
 * (blocked). Nothing becomes more reachable: only the IPv4 rules now see the IPv4 address (CHR round 3 recheck).
 */
function plain(ip: string): string {
  const g = groups6(ip);
  if (!g || g.slice(0, 5).some((x) => x !== 0)) return ip;
  const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  if (g[5] === 0xffff) return v4;
  if (g[5] === 0 && (g[6] !== 0 || g[7]! > 1)) return '0.0.0.0';
  return ip;
}

export class DestinationError extends Error {}

export interface DestinationRule {
  /** Approved private networks for this tenant (CIDR). */
  networks: readonly string[];
  /** Legacy: tenant has no approved list and the router is the ISP's own (not a reseller's). */
  allowAllPrivate: boolean;
}

export class DestinationPolicy {
  private readonly blocked: BlockList;
  private readonly priv = list(PRIVATE);

  constructor(
    extraBlocked: readonly string[] = [],
    opts: { allowLoopback?: boolean; own?: [string, number, Family][] } = {},
  ) {
    const extra = extraBlocked.map((c) => {
      const p = parseCidr(c);
      if (!p) throw new Error(`ROUTER_API_BLOCKED_CIDRS: "${c}" is not a CIDR`);
      return p;
    });
    this.blocked = list([
      ...ALWAYS,
      ...(opts.allowLoopback ? [] : LOOPBACK),
      ...(opts.own ?? ownSubnets()).filter(([net]) => !(opts.allowLoopback && /^127\.|^::1$/.test(net))),
      ...extra,
    ]);
  }

  classify(ip: string): 'blocked' | 'private' | 'public' {
    const a = plain(ip);
    const f = fam(a);
    if (this.blocked.check(a, f)) return 'blocked';
    return this.priv.check(a, f) ? 'private' : 'public';
  }

  private allowed(ip: string, rule: DestinationRule): boolean {
    const c = this.classify(ip);
    if (c === 'blocked') return false;
    if (c === 'public') return true;
    if (rule.allowAllPrivate) return true;
    const a = plain(ip);
    return rule.networks.some((n) => {
      const p = parseCidr(n);
      return !!p && p[2] === fam(a) && list([p]).check(a, p[2]);
    });
  }

  /**
   * The address to connect to. Every address a name resolves to must be allowed (no mixed answers), and the caller
   * connects to the returned IP, so a later DNS answer cannot swap in another destination.
   */
  async resolve(host: string, rule: DestinationRule): Promise<string> {
    const addrs = isIP(host)
      ? [host]
      : await lookup(host, { all: true, verbatim: true }).then(
          (r) => r.map((x) => x.address),
          () => {
            throw new DestinationError(`${host} does not resolve`);
          },
        );
    if (!addrs.length) throw new DestinationError(`${host} does not resolve`);
    const bad = addrs.find((a) => !this.allowed(a, rule));
    if (bad) {
      const c = this.classify(bad);
      throw new DestinationError(
        c === 'blocked'
          ? `The panel does not connect to ${bad}: it is a reserved or internal address`
          : `${bad} is a private address outside this ISP's approved router networks (Settings → Router networks)`,
      );
    }
    return plain(addrs.find((a) => fam(plain(a)) === 'ipv4') ?? addrs[0]!);
  }
}
