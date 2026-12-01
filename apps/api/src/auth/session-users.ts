import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession, ObjectId } from 'mongodb';
import { PERMISSIONS, effectiveResellerPermissions, isPermission, type Permission } from '@isp/shared';
import type { MongoHandle, ResellerDoc, RoleDoc, TenantDoc, UserDoc } from '@isp/db-mongo';
import { CONFIG, type Config } from '../config.js';
import { MONGO } from '../infra/infra.module.js';

export interface SessionUser {
  user: UserDoc;
  permissions: ReadonlySet<Permission>;
  requireMfa: boolean;
  /** Tenant active and, for a reseller user, its reseller and every reseller above it active. */
  active: boolean;
  /** Reseller users: the top-level reseller of their branch (owner of the reseller plans they may sell). */
  branchRoot?: ObjectId;
}

const MAX_ENTRIES = 10_000;
const ALL: ReadonlySet<Permission> = new Set(PERMISSIONS);

/**
 * Resolves a user to permissions on every authenticated request. A short in-process cache keeps this off MongoDB
 * for hot sessions; changes made through this replica invalidate at once, other replicas within the TTL.
 */
@Injectable()
export class SessionUsers {
  private readonly cache = new Map<string, { at: number; value: Promise<SessionUser | null> }>();
  private readonly ttl: number;

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(CONFIG) config: Config,
  ) {
    this.ttl = config.SESSION_CACHE_TTL_MS;
  }

  load(userId: ObjectId): Promise<SessionUser | null> {
    const key = userId.toHexString();
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttl) return hit.value;
    const value = this.resolve(userId);
    value.catch(() => this.cache.delete(key));
    if (this.cache.size >= MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { at: now, value });
    return value;
  }

  invalidate(userId: ObjectId): void {
    this.cache.delete(userId.toHexString());
  }

  async resolve(userId: ObjectId): Promise<SessionUser | null> {
    const db = this.mongo.db;
    const user = await db.collection<UserDoc>('users').findOne({ _id: userId });
    if (!user) return null;
    if (user.type === 'superadmin') return { user, permissions: ALL, requireMfa: true, active: true };
    if (!user.tenantId) return null;

    const [roles, tenant, branch] = await Promise.all([
      user.roleIds.length
        ? db
            .collection<RoleDoc>('roles')
            .find({ _id: { $in: user.roleIds }, tenantId: { $in: [user.tenantId, null] } })
            .toArray()
        : Promise.resolve([]),
      db.collection<TenantDoc>('tenants').findOne({ _id: user.tenantId }, { projection: { status: 1 } }),
      user.type === 'reseller'
        ? this.branch(user.tenantId, user.resellerId)
        : Promise.resolve({ active: true, canImport: false, root: undefined, allowed: undefined }),
    ]);
    const wantScope = user.type === 'reseller' ? 'reseller' : 'tenant';
    const permissions = new Set<Permission>();
    let requireMfa = false;
    for (const r of roles) {
      if (r.scope !== wantScope) continue;
      requireMfa ||= r.requireMfa;
      for (const p of r.permissions) if (isPermission(p)) permissions.add(p);
    }
    // A reseller sign-in never gets more than its parent allows its reseller (and every parent above that).
    if (branch.allowed) for (const p of permissions) if (!branch.allowed.has(p)) permissions.delete(p);
    // Not role permissions: the ISP switches bulk import (customers and own plans) on per top-level reseller.
    if (branch.canImport && permissions.has('subscribers.write')) {
      permissions.add('imports.run');
      permissions.add('plans.write');
    }
    return {
      user,
      permissions,
      requireMfa,
      active: tenant?.status === 'active' && branch.active,
      ...(branch.root ? { branchRoot: branch.root } : {}),
    };
  }

  /**
   * Whether the reseller and every reseller above it are active; whether the ISP lets it import customers; which
   * reseller permissions the chain allows it.
   */
  private async branch(
    tenantId: ObjectId,
    resellerId: ObjectId | undefined,
  ): Promise<{
    active: boolean;
    canImport: boolean;
    root: ObjectId | undefined;
    allowed: ReadonlySet<Permission> | undefined;
  }> {
    const no = { active: false, canImport: false, root: undefined, allowed: new Set<Permission>() };
    if (!resellerId) return no;
    const resellers = this.mongo.db.collection<ResellerDoc>('resellers');
    const r = await resellers.findOne(
      { _id: resellerId, tenantId },
      { projection: { status: 1, ancestors: 1, level: 1, importEnabled: 1, permissions: 1 } },
    );
    if (r?.status !== 'active') return no;
    const canImport = r.level === 1 && r.importEnabled === true;
    const root = r.ancestors[0] ?? r._id;
    const above = r.ancestors.length
      ? await resellers
          .find({ _id: { $in: r.ancestors }, tenantId }, { projection: { status: 1, permissions: 1 } })
          .toArray()
      : [];
    if (above.some((a) => a.status !== 'active')) return no;
    const allowed = new Set(effectiveResellerPermissions([...above, r]));
    return { active: true, canImport, root, allowed };
  }

  /** Reseller permissions the chain allows `resellerId` (for staff or a parent working inside its panel). */
  async allowedFor(
    tenantId: ObjectId,
    resellerId: ObjectId,
    session?: ClientSession,
  ): Promise<ReadonlySet<Permission>> {
    const r = await this.mongo.db
      .collection<ResellerDoc>('resellers')
      .findOne(
        { _id: resellerId, tenantId },
        { projection: { ancestors: 1, permissions: 1 }, ...(session ? { session } : {}) },
      );
    if (!r) return new Set();
    const above = r.ancestors.length
      ? await this.mongo.db
          .collection<ResellerDoc>('resellers')
          .find(
            { _id: { $in: r.ancestors }, tenantId },
            { projection: { permissions: 1 }, ...(session ? { session } : {}) },
          )
          .toArray()
      : [];
    return new Set(effectiveResellerPermissions([...above, r]));
  }
}
