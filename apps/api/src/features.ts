import type { Db, ObjectId } from 'mongodb';
import type { TenantDoc } from '@isp/db-mongo';
import { AppError } from './errors.js';

/**
 * Per-ISP features the platform owner turns on (CLI `tenant-feature`). advancedAddressing: plan address types,
 * router default pools, fixed pools and IPs, the static-IPs-in-pools report and the hotspot address switch.
 * Off (the default): hidden in the panel and refused here; data saved earlier keeps working in RADIUS.
 */
export async function advancedAddressing(db: Db, tenantId: ObjectId | null | undefined): Promise<boolean> {
  if (!tenantId) return false;
  const t = await db
    .collection<TenantDoc>('tenants')
    .findOne({ _id: tenantId }, { projection: { features: 1 } });
  return t?.features?.advancedAddressing === true;
}

export async function assertAdvancedAddressing(db: Db, tenantId: ObjectId | null | undefined): Promise<void> {
  if (!(await advancedAddressing(db, tenantId)))
    throw new AppError(
      403,
      'FEATURE_OFF',
      'Advanced IP addressing is not turned on for this ISP. Ask the platform owner to turn it on.',
    );
}
