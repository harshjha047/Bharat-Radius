// Mirror of apps/api/src/network/ipv4.ts for the live IP pool preview; the server recomputes and validates.
export interface Subnet {
  /** Normalised network/prefix, e.g. 100.64.0.0/22 (host bits cleared). */
  cidr: string;
  prefix: number;
  netmask: string;
  network: string;
  broadcast: string;
  first: string;
  last: string;
  total: number;
  /** RouterOS /ip pool ranges value. */
  ranges: string;
}

export function parseIp(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim());
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x, i) => x > 255 || (m[i + 1]!.length > 1 && m[i + 1]!.startsWith('0')))) return null;
  return ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;
}

export const toIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

const maskOf = (prefix: number) => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);

/** Prefix length of a dotted netmask; null if the mask is not contiguous. */
export function prefixOf(netmask: string): number | null {
  const m = parseIp(netmask);
  if (m === null) return null;
  const p = 32 - Math.log2((~m >>> 0) + 1);
  return Number.isInteger(p) && maskOf(p) === m ? p : null;
}

export const MIN_PREFIX = 16;

/**
 * "a.b.c.d/nn", or "a.b.c.d" with a dotted netmask. allIps: hand out the network and broadcast addresses too
 * (routed public blocks). Null when the input is not a valid IPv4 subnet of /16 to /32.
 */
export function subnet(input: string, netmask?: string, allIps = false): Subnet | null {
  const [ipPart, prefixPart, extra] = input.trim().split('/');
  if (extra !== undefined || !ipPart) return null;
  const ip = parseIp(ipPart);
  if (ip === null) return null;
  let prefix: number | null;
  if (prefixPart !== undefined) prefix = /^\d{1,2}$/.test(prefixPart) ? Number(prefixPart) : null;
  else if (netmask) prefix = prefixOf(netmask);
  else prefix = 32;
  if (prefix === null || prefix < MIN_PREFIX || prefix > 32) return null;
  const mask = maskOf(prefix);
  const network = (ip & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const size = 2 ** (32 - prefix);
  const all = allIps || prefix >= 31;
  const first = all ? network : network + 1;
  const last = all ? broadcast : broadcast - 1;
  return {
    cidr: `${toIp(network)}/${prefix}`,
    prefix,
    netmask: toIp(mask),
    network: toIp(network),
    broadcast: toIp(broadcast),
    first: toIp(first),
    last: toIp(last),
    total: all ? size : size - 2,
    ranges: first === last ? toIp(first) : `${toIp(first)}-${toIp(last)}`,
  };
}

/** Do two normalised subnets share any address? */
export function overlaps(a: string, b: string): boolean {
  const x = subnet(a, undefined, true);
  const y = subnet(b, undefined, true);
  if (!x || !y) return false;
  return parseIp(x.network)! <= parseIp(y.broadcast)! && parseIp(y.network)! <= parseIp(x.broadcast)!;
}

/** RFC 1918 and CGNAT (100.64/10) count as private. */
export function isPrivate(cidr: string): boolean {
  const n = parseIp(cidr.split('/')[0]!);
  if (n === null) return false;
  const inNet = (net: string, p: number) => (n & maskOf(p)) >>> 0 === parseIp(net);
  return (
    inNet('10.0.0.0', 8) || inNet('172.16.0.0', 12) || inNet('192.168.0.0', 16) || inNet('100.64.0.0', 10)
  );
}
