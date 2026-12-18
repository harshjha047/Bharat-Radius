import type { Db, ObjectId } from 'mongodb';
import type { ResellerDoc } from '@isp/db-mongo';
import { RESELLER_PERMISSIONS, type Permission } from '@isp/shared';
import { notFound } from '../errors.js';
import type { AuthContext } from './context.js';
import type { SessionUsers } from './session-users.js';

const RESELLER_SET = new Set<Permission>(RESELLER_PERMISSIONS);

/**
 * Work inside one reseller's branch (panel X-View-As, and the reseller app API's X-Reseller-Id). Rights = the
 * caller's rights ∩ reseller permissions ∩ what the reseller's chain allows it (never more than either); scope =
 * that branch. A branch caller may only open a reseller below it. 404 for an unknown or deleted reseller.
 */
export async function branchContext(
  db: Db,
  sessions: SessionUsers,
  ctx: AuthContext,
  id: ObjectId,
): Promise<{ ctx: AuthContext; reseller: Pick<ResellerDoc, '_id' | 'code' | 'name' | 'ancestors'> }> {
  const s = ctx.scope;
  if (s.kind === 'platform') throw notFound('Reseller');
  const r = await db
    .collection<ResellerDoc>('resellers')
    .findOne(
      { _id: id, tenantId: s.tenantId, status: { $ne: 'deleted' } },
      { projection: { code: 1, name: 1, ancestors: 1 } },
    );
  if (!r) throw notFound('Reseller');
  if (s.kind === 'branch' && !r.ancestors.some((a) => a.equals(s.resellerId))) throw notFound('Reseller');
  const allowed = await sessions.allowedFor(s.tenantId, r._id);
  return {
    reseller: r,
    ctx: {
      ...ctx,
      type: 'reseller',
      name: `${ctx.name} (as ${r.code})`,
      resellerId: r._id,
      permissions: new Set([...ctx.permissions].filter((p) => RESELLER_SET.has(p) && allowed.has(p))),
      scope: { kind: 'branch', tenantId: s.tenantId, resellerId: r._id, rootId: r.ancestors[0] ?? r._id },
      viewAs: { resellerId: r._id, code: r.code, name: r.name, byName: ctx.name },
    },
  };
}
