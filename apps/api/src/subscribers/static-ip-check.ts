import type { Db, ObjectId } from 'mongodb';
import type { IpPoolDoc, NasDeviceDoc } from '@isp/db-mongo';
import { advancedAddressing } from '../features.js';
import { overlaps } from '../network/ipv4.js';

/**
 * The check of a static IP typed by hand (form, and every row of the Excel import): refused inside a public or fixed
 * pool of the ISP (public blocks are handed out or assigned by the panel); inside a private pool it is allowed with
 * a warning (private blocks repeat behind each router's NAT). Reads the pools once, for any number of addresses.
 */
export async function staticIpCheck(
  db: Db,
  tenantId: ObjectId,
): Promise<(ip: string) => { refuse?: string; warn?: string }> {
  // Without advanced addressing a static IP is free text, as before pools had kinds.
  if (!(await advancedAddressing(db, tenantId))) return () => ({});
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
    const router = routers.get(soft.nasId.toHexString()) ?? '?';
    return {
      warn: `${ip} is inside private pool ${soft.name} on router ${router}: that router may also hand it out`,
    };
  };
}
