import type { Db, ObjectId } from 'mongodb';
import { routerAddresses, type AddressRouter, type IpPoolDoc, type NasDeviceDoc } from '@isp/db-mongo';
import type { AuthContext } from '../auth/context.js';
import { advancedAddressing } from '../features.js';
import { overlaps } from '../network/ipv4.js';

/** Staff: every router of the ISP. A reseller: those added in its branch. */
const manages = ({ scope }: AuthContext, n: AddressRouter) =>
  scope.kind !== 'branch' || [n.resellerId, ...(n.ancestors ?? [])].some((r) => r?.equals(scope.resellerId));

/**
 * The check of a static IP typed by hand (form, and every row of the Excel import): refused when a router of the ISP
 * uses the address itself, and inside a public or fixed pool of the ISP (public blocks are handed out or assigned by
 * the panel); inside a private pool it is allowed with a warning (private blocks repeat behind each router's NAT).
 * Reads the routers and pools once, for any number of addresses.
 */
export async function staticIpCheck(
  db: Db,
  ctx: AuthContext,
  tenantId: ObjectId,
): Promise<(ip: string) => { refuse?: string; warn?: string }> {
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
        .project<Pick<NasDeviceDoc, '_id' | 'name'>>({ name: 1 })
        .toArray()
    ).map((n) => [n._id.toHexString(), n.name]),
  );
  return (ip) => {
    const router = own(ip);
    if (router) return router;
    const hits = pools.filter((p) => overlaps(p.cidr, `${ip}/32`));
    const hard = hits.find((p) => p.use === 'fixed' || p.tag === 'public');
    if (hard)
      return {
        refuse:
          hard.use === 'fixed'
            ? `In fixed pool ${hard.name}: assign it from the subscriber's Fixed IP card`
            : `In public pool ${hard.name}, which the router hands out to others`,
      };
    const soft = hits[0];
    if (!soft) return {};
    const name = routers.get(soft.nasId.toHexString()) ?? '?';
    return {
      warn: `${ip} is inside private pool ${soft.name} on router ${name}: that router may also hand it out`,
    };
  };
}
