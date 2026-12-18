import type { ObjectId } from 'mongodb';
import type { Permission } from '@isp/shared';
import type { IntegrationScope, Scope, UserType } from '@isp/db-mongo';

/** A call from one of the ISP's own apps (server key), optionally on behalf of one of that app's users. */
export interface IntegrationCaller {
  clientId: ObjectId;
  client: string;
  scopes: ReadonlySet<IntegrationScope>;
  actor?: { id: string; name: string };
  /** Money the key may move per hour (paise): its own cap or the default. */
  moneyCapPaise: number;
}

export interface AuthContext {
  userId: ObjectId;
  tenantId: ObjectId | null;
  type: UserType;
  name: string;
  resellerId?: ObjectId;
  /** Portal sessions only: the signed-in customer. Every portal query filters on it. */
  subscriberId?: ObjectId;
  permissions: ReadonlySet<Permission>;
  familyId: string;
  mfa: 'ok' | 'enroll';
  scope: Scope;
  /** Staff or a parent reseller working inside a child reseller's panel (X-View-As). userId stays the real user. */
  viewAs?: { resellerId: ObjectId; code: string; name: string; byName: string };
  integration?: IntegrationCaller;
}

/** Who did it, as the audit and personal-data logs record it. An app user is `<client id>:<their id>`. */
export function actorOf(c: AuthContext): { id: string; type: string; name: string } {
  const i = c.integration;
  if (!i) return { id: c.userId.toHexString(), type: c.type, name: c.name };
  return {
    id: i.actor ? `${i.clientId.toHexString()}:${i.actor.id}` : i.clientId.toHexString(),
    type: 'integration',
    name: c.name,
  };
}

export function scopeFor(
  u: { tenantId: ObjectId | null; type: UserType; resellerId?: ObjectId },
  rootId?: ObjectId,
): Scope {
  if (u.type === 'superadmin') return { kind: 'platform' };
  if (!u.tenantId) throw new Error('non-superadmin user without tenant');
  if (u.type === 'reseller') {
    if (!u.resellerId) throw new Error('reseller user without resellerId');
    return { kind: 'branch', tenantId: u.tenantId, resellerId: u.resellerId, ...(rootId ? { rootId } : {}) };
  }
  return { kind: 'tenant', tenantId: u.tenantId };
}
