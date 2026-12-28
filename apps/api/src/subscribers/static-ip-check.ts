import type { Db, ObjectId } from 'mongodb';
import {
  inPool,
  routerAddresses,
  type AddressRouter,
  type IpPoolDoc,
  type NasDeviceDoc,
} from '@isp/db-mongo';
import type { AuthContext } from '../auth/context.js';
import { advancedAddressing } from '../features.js';
import { overlaps } from '../network/ipv4.js';
import type { SessionsService } from '../sessions/sessions.js';

/** Staff: every router of the ISP. A reseller: those added in its branch. */
const manages = ({ scope }: AuthContext, n: AddressRouter) =>
  scope.kind !== 'branch' || [n.resellerId, ...(n.ancestors ?? [])].some((r) => r?.equals(scope.resellerId));

/**
 * The check of a static IP (form, and every row of the Excel import): refused when a router of the ISP uses the address
 * itself, and inside a public pool a router hands out. Inside a fixed pool it is allowed when no live session of someone
 * else uses it (the unique index refuses one given to a customer), except on a Public fixed plan, whose address comes
 * from the Fixed IP card. Inside a private pool it is allowed with a warning (private blocks repeat behind each router's
 * NAT). Reads the routers, pools and sessions once, for all of `ips`.
 */
export async function staticIpCheck(
  db: Db,
  sessions: Pick<SessionsService, 'liveAddresses'>,
  ctx: AuthContext,
  tenantId: ObjectId,
  ips: string[],
): Promise<
  (
    ip: string,
    who?: { username?: string | undefined; fixedPlan?: boolean },
  ) => { refuse?: string; warn?: string }
> {
  const used = await routerAddresses(db, tenantId);
  const own = (ip: string) => {
    const n = used.get(ip);
    if (!n) return null;
    return { refuse: `${manages(ctx, n) ? `Router ${n.name}` : 'A router of your ISP'} uses ${ip} itself` };
  };
  // Without advanced addressing any other static IP is free text, as before pools had kinds.
  if (!(await advancedAddressing(db, tenantId))) return (ip) => own(ip) ?? {};
  const pools = await db.collection<IpPoolDoc>('ip_pools').find({ tenantId }).toArray();
  const routers = new Map(
    (
      await db
        .collection<NasDeviceDoc>('nas_devices')
        .find({ tenantId })
        .project<AddressRouter>({ name: 1, resellerId: 1, ancestors: 1 })
        .toArray()
    ).map((n) => [n._id.toHexString(), n]),
  );
  const has = (ip: string) => (p: IpPoolDoc) => overlaps(p.cidr, `${ip}/32`);
  const fixed = pools.filter((p) => p.use === 'fixed');
  const live = await sessions.liveAddresses(
    tenantId,
    ips.filter((ip) => fixed.some(has(ip))),
  );
  return (ip, who = {}) => {
    const router = own(ip);
    if (router) return router;
    const hits = pools.filter(has(ip));
    const pub = hits.find((p) => p.use !== 'fixed' && p.tag === 'public');
    if (pub) return { refuse: `In public pool ${pub.name}, which the router hands out to others` };
    const hit = hits[0];
    if (!hit) return {};
    const n = routers.get(hit.nasId.toHexString());
    if (hit.use === 'fixed') {
      if (who.fixedPlan)
        return { refuse: `In fixed pool ${hit.name}: assign it from the subscriber's Fixed IP card` };
      if (!n || !manages(ctx, n)) return { refuse: `${ip} belongs to a router you do not manage` };
      if (!inPool(hit, ip)) return { refuse: `${ip} is not an address for a customer in pool ${hit.name}` };
      const mine = who.username?.toLowerCase();
      if (live.some((x) => x.ip === ip && x.username.toLowerCase() !== mine))
        return { refuse: `An online customer is using ${ip}` };
      return {};
    }
    return {
      warn: `${ip} is inside private pool ${hit.name} on router ${n?.name ?? '?'}: that router may also hand it out`,
    };
  };
}
