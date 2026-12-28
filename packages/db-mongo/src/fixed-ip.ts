import type { ClientSession, Db, ObjectId } from 'mongodb';
import type { IpPoolDoc, NasDeviceDoc, PlanDoc, SubscriberDoc } from './types.js';

/**
 * How a plan gives addresses: its address type, or its pool name (legacy; '' = the router's own pool). A subscriber
 * moved between plans of different kinds needs a new address, which MikroTik cannot change by CoA: disconnect.
 */
export const addressKind = (p: Pick<PlanDoc, 'addressType' | 'ipPool'>) =>
  p.addressType ?? `pool:${p.ipPool ?? ''}`;

const ipToInt = (s: string) => s.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const intToIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/** Usable host range of a normalised "a.b.c.d/nn" (all addresses for allIps, /31 and /32), as in the panel. */
function hosts(cidr: string, allIps: boolean): [number, number] {
  const [ip, p] = cidr.split('/');
  const prefix = Number(p);
  const size = 2 ** (32 - prefix);
  const network = ipToInt(ip!) - (ipToInt(ip!) % size);
  const all = allIps || prefix >= 31;
  return all ? [network, network + size - 1] : [network + 1, network + size - 2];
}

/** The pool name the router is known to have ('' = none yet): the only one RADIUS may send. */
export const liveNameOf = (p: Pick<IpPoolDoc, 'name' | 'liveName'>) => p.liveName ?? p.name;

export type AddressRouter = Pick<NasDeviceDoc, '_id' | 'name' | 'resellerId' | 'ancestors'>;

/** Addresses the panel knows the ISP's routers use themselves (never a customer's), with the router. */
export async function routerAddresses(
  db: Db,
  tenantId: ObjectId,
  session?: ClientSession,
): Promise<Map<string, AddressRouter>> {
  const s = session ? { session } : {};
  const routers = await db
    .collection<NasDeviceDoc>('nas_devices')
    .find(
      { tenantId, status: { $ne: 'deleted' } },
      { ...s, projection: { name: 1, resellerId: 1, ancestors: 1, ip: 1, gatewayIp: 1, 'api.host': 1 } },
    )
    .toArray();
  const pools = await db
    .collection<IpPoolDoc>('ip_pools')
    .find({ tenantId, 'ownIps.0': { $exists: true } }, { ...s, projection: { nasId: 1, ownIps: 1 } })
    .toArray();
  const out = new Map<string, AddressRouter>();
  for (const n of routers)
    for (const ip of [
      n.ip,
      n.gatewayIp,
      n.api?.host,
      ...pools.filter((p) => p.nasId.equals(n._id)).flatMap((p) => p.ownIps ?? []),
    ])
      if (ip) out.set(ip, n);
  return out;
}

/** The router's active fixed public pools, in name order. */
export function fixedPools(db: Db, tenantId: ObjectId, nasId: ObjectId, session?: ClientSession) {
  return db
    .collection<IpPoolDoc>('ip_pools')
    .find({ tenantId, nasId, use: 'fixed', tag: 'public', status: 'active' }, session ? { session } : {})
    .sort({ name: 1 })
    .toArray();
}

/** Free addresses of the router's fixed pools, in order (skips every static IP given in the ISP and every router's). */
export async function* fixedIpCandidates(
  db: Db,
  tenantId: ObjectId,
  nasId: ObjectId,
  session?: ClientSession,
): AsyncGenerator<{ ip: string; pool: IpPoolDoc }> {
  const pools = await fixedPools(db, tenantId, nasId, session);
  if (!pools.length) return;
  const taken = new Set(
    (await db
      .collection<SubscriberDoc>('subscribers')
      .distinct(
        'network.staticIp',
        { tenantId, 'network.staticIp': { $type: 'string' } },
        session ? { session } : {},
      )) as string[],
  );
  for (const ip of (await routerAddresses(db, tenantId, session)).keys()) taken.add(ip);
  for (const pool of pools) {
    const [first, last] = hosts(pool.cidr, pool.allIps);
    for (let a = first; a <= last; a++) {
      const ip = intToIp(a);
      if (!taken.has(ip) && !pool.ownIps?.includes(ip)) yield { ip, pool };
    }
  }
}

export async function firstFreeFixedIp(db: Db, tenantId: ObjectId, nasId: ObjectId, session?: ClientSession) {
  for await (const c of fixedIpCandidates(db, tenantId, nasId, session)) return c;
  return null;
}

/** Whether an address lies in the pool's usable range. */
export const inPool = (pool: Pick<IpPoolDoc, 'cidr' | 'allIps'>, ip: string) => {
  const [first, last] = hosts(pool.cidr, pool.allIps);
  const a = ipToInt(ip);
  return a >= first && a <= last;
};

/** Subscriber fields for a fixed address from this pool (unique per ISP by the network.staticIp index). */
export const fixedIpFields = (ip: string, pool: Pick<IpPoolDoc, '_id' | 'nasId'>) => ({
  'network.staticIp': ip,
  'network.fixedPoolId': pool._id,
  'network.fixedNasId': pool.nasId,
});

export interface StaticIpInPool {
  subscriberId: ObjectId;
  customerNo: string;
  username: string | null;
  staticIp: string;
  pool: string;
  tag: IpPoolDoc['tag'];
  use: 'dynamic' | 'fixed';
  router: string;
}

/**
 * Read-only report: static IPs that lie inside a block one of the ISP's routers hands out (not a fixed pool: a free
 * address there may be picked by hand), whole subnet included, with the pool and its router. `subs`: the subscribers
 * to check (caller's scope).
 */
export async function staticIpsInPools(
  db: Db,
  tenantId: ObjectId,
  subs: Pick<SubscriberDoc, '_id' | 'customerNo' | 'username' | 'network'>[],
): Promise<StaticIpInPool[]> {
  const pools = await db
    .collection<IpPoolDoc>('ip_pools')
    .find({ tenantId, use: { $ne: 'fixed' } })
    .toArray();
  if (!pools.length) return [];
  const routers = new Map(
    (
      await db
        .collection<{ _id: ObjectId; name: string }>('nas_devices')
        .find({ _id: { $in: [...new Set(pools.map((p) => p.nasId))] } }, { projection: { name: 1 } })
        .toArray()
    ).map((r) => [r._id.toHexString(), r.name]),
  );
  const out: StaticIpInPool[] = [];
  for (const s of subs) {
    const ip = s.network.staticIp;
    if (!ip || s.network.fixedPoolId) continue;
    for (const p of pools)
      if (inPool({ cidr: p.cidr, allIps: true }, ip))
        out.push({
          subscriberId: s._id,
          customerNo: s.customerNo,
          username: s.username ?? null,
          staticIp: ip,
          pool: p.name,
          tag: p.tag,
          use: p.use ?? 'dynamic',
          router: routers.get(p.nasId.toHexString()) ?? '',
        });
  }
  return out;
}
