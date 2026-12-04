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

/** "::ffff:127.0.0.1" → "127.0.0.1". */
const plain = (ip: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? ip;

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
