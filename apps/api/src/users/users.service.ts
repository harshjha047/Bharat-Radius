import { Inject, Injectable } from '@nestjs/common';
import { ObjectId, type ClientSession, type Filter } from 'mongodb';
import { FieldCrypto, RESELLER_PERMISSIONS, isPermission, type Permission } from '@isp/shared';
import { ScopedDb, type MongoHandle, type ResellerDoc, type RoleDoc, type UserDoc } from '@isp/db-mongo';
import { AuthService, passwordCopyAad } from '../auth/auth.service.js';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { hashPassword } from '../auth/passwords.js';
import { SessionUsers } from '../auth/session-users.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { pageOf } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { toRoleView, toUserView } from './views.js';

export interface UserListQuery {
  q?: string | undefined;
  status?: UserDoc['status'] | undefined;
  resellerId?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

export interface CreateUserInput {
  tenantId?: ObjectId | undefined;
  name: string;
  email?: string | undefined;
  phone?: string | undefined;
  password: string;
  roleIds: ObjectId[];
  /** A reseller sign-in (reseller roles only). */
  resellerId?: ObjectId | undefined;
}

export interface UpdateUserInput {
  name?: string | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  roleIds?: ObjectId[] | undefined;
  status?: 'active' | 'disabled' | undefined;
}

export interface RoleInput {
  name: string;
  scope: 'tenant' | 'reseller';
  permissions: Permission[];
  requireMfa: boolean;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tempAad = (id: ObjectId) => `users.tempPassword:${id.toHexString()}`;

/** Where a duplicate email/phone is reported in the request body. */
export interface ContactPaths {
  email: string;
  phone: string;
}
const PLAIN_PATHS: ContactPaths = { email: 'email', phone: 'phone' };

@Injectable()
export class UsersService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SessionUsers) private readonly sessions: SessionUsers,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
  ) {}

  private db(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope);
  }

  private col() {
    return this.mongo.db.collection<UserDoc>('users');
  }

  /**
   * Resellers whose sign-ins a reseller user may see and manage: its own and every reseller below it (users carry
   * no ancestors, so the branch is resolved here). null = not a reseller user (tenant or platform scope).
   */
  private async branchIds(ctx: AuthContext, session?: ClientSession): Promise<ObjectId[] | null> {
    if (ctx.scope.kind !== 'branch') return null;
    const self = ctx.scope.resellerId;
    return this.mongo.db
      .collection<ResellerDoc>('resellers')
      .find(
        {
          tenantId: ctx.scope.tenantId,
          status: { $ne: 'deleted' },
          $or: [{ _id: self }, { ancestors: self }],
        },
        { projection: { _id: 1 }, ...(session ? { session } : {}) },
      )
      .map((r) => r._id)
      .toArray();
  }

  /** The users a request may touch, as a filter on the raw collection. */
  private async where(ctx: AuthContext): Promise<Filter<UserDoc>> {
    const s = ctx.scope;
    if (s.kind === 'platform') return {};
    if (s.kind === 'tenant') return { tenantId: s.tenantId };
    return { tenantId: s.tenantId, resellerId: { $in: (await this.branchIds(ctx)) ?? [] } };
  }

  /**
   * Email and phone are unique per ISP across every sign-in. Says exactly who already has one (the bare
   * duplicate-key error left people looking for an account they could not see), and frees contacts still held
   * by sign-ins of deleted resellers.
   */
  async assertContactFree(
    ctx: AuthContext,
    tenantId: ObjectId,
    c: { email?: string | null | undefined; phone?: string | null | undefined },
    opts: { except?: ObjectId; paths?: ContactPaths; session?: ClientSession } = {},
  ): Promise<void> {
    const or: Filter<UserDoc>[] = [];
    if (c.email) or.push({ email: c.email });
    if (c.phone) or.push({ phone: c.phone });
    if (!or.length) return;
    const { session } = opts;
    const holders = await this.col()
      .find(
        { tenantId, $or: or, ...(opts.except ? { _id: { $ne: opts.except } } : {}) },
        {
          projection: { _id: 1, type: 1, name: 1, email: 1, phone: 1, status: 1, resellerId: 1 },
          ...(session ? { session } : {}),
        },
      )
      .toArray();
    if (!holders.length) return;
    const rIds = holders.flatMap((h) => (h.resellerId ? [h.resellerId] : []));
    const resellers = rIds.length
      ? await this.mongo.db
          .collection<ResellerDoc>('resellers')
          .find(
            { _id: { $in: rIds } },
            { projection: { _id: 1, code: 1, name: 1, status: 1 }, ...(session ? { session } : {}) },
          )
          .toArray()
      : [];
    const byId = new Map(resellers.map((r) => [r._id.toHexString(), r]));
    const visible = await this.branchIds(ctx, session);
    const paths = opts.paths ?? PLAIN_PATHS;
    const issues: { path: string; message: string }[] = [];
    for (const h of holders) {
      const r = h.resellerId ? byId.get(h.resellerId.toHexString()) : undefined;
      if (h.resellerId && (!r || r.status === 'deleted')) {
        await this.releaseContact(h, session);
        continue;
      }
      const who = r
        ? !visible || visible.some((v) => v.equals(r._id))
          ? `the sign-in "${h.name}" of ${r.name} (${r.code})`
          : "another reseller's sign-in"
        : 'an ISP staff sign-in';
      const state = h.status === 'disabled' ? ' (disabled)' : '';
      for (const f of ['email', 'phone'] as const) {
        if (c[f] && h[f] === c[f])
          issues.push({
            path: paths[f],
            message: `This ${f === 'email' ? 'email' : 'mobile'} is already used by ${who}${state}`,
          });
      }
    }
    if (issues.length)
      throw new AppError(
        409,
        'CONFLICT',
        `${issues[0]!.message}. Use another one or change that sign-in first.`,
        {
          issues,
        },
      );
  }

  /** A deleted reseller's sign-in gives up its email/phone (kept on record) so they can be used again. */
  async releaseContact(u: Pick<UserDoc, '_id' | 'email' | 'phone'>, session?: ClientSession) {
    if (!u.email && !u.phone) return;
    await this.col().updateOne(
      { _id: u._id },
      {
        $set: {
          status: 'disabled',
          releasedContact: {
            ...(u.email ? { email: u.email } : {}),
            ...(u.phone ? { phone: u.phone } : {}),
            at: new Date(),
          },
          updatedAt: new Date(),
        },
        $unset: {
          email: '',
          phone: '',
          tempPassword: '',
          tempPasswordSetAt: '',
          passwordCopy: '',
          passwordCopySetAt: '',
        },
        $inc: { tokenVersion: 1 },
      },
      session ? { session } : {},
    );
    this.sessions.invalidate(u._id);
  }

  /** Prevents privilege escalation: an actor may only grant permissions it holds itself. */
  private assertCanGrant(ctx: AuthContext, permissions: Iterable<string>): void {
    if (ctx.type === 'superadmin') return;
    for (const p of permissions) {
      if (!isPermission(p) || !ctx.permissions.has(p)) throw forbidden(`You cannot grant a role with "${p}"`);
    }
  }

  /**
   * What the roles would actually give: for a reseller sign-in, only what its reseller is allowed (a role never
   * adds more), so a parent with fewer rights can still give a child's owner the standard reseller roles.
   */
  private async granted(
    roles: RoleDoc[],
    tenantId: ObjectId,
    resellerId: ObjectId | undefined,
    session?: ClientSession,
  ): Promise<string[]> {
    const ps = roles.flatMap((r) => r.permissions);
    if (!resellerId) return ps;
    const allowed = await this.sessions.allowedFor(tenantId, resellerId, session);
    return ps.filter((p) => !isPermission(p) || allowed.has(p));
  }

  private async loadRoles(
    ctx: AuthContext,
    ids: ObjectId[],
    tenantId: ObjectId,
    scope: 'tenant' | 'reseller' = 'tenant',
  ): Promise<RoleDoc[]> {
    if (!ids.length) return [];
    const roles = await this.db(ctx)
      .collection<RoleDoc>('roles')
      .find({ _id: { $in: ids }, tenantId: { $in: [tenantId, null] } })
      .toArray();
    if (roles.length !== new Set(ids.map(String)).size)
      throw new AppError(400, 'VALIDATION_FAILED', 'Unknown role');
    if (roles.some((r) => r.scope !== scope)) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        scope === 'tenant'
          ? 'Reseller roles can only be given to reseller users'
          : 'A reseller sign-in can only have reseller roles',
      );
    }
    return roles;
  }

  async list(ctx: AuthContext, q: UserListQuery) {
    const filter: Filter<UserDoc> = { type: { $in: ['staff', 'reseller', 'superadmin'] } };
    if (q.status) filter.status = q.status;
    if (q.resellerId) filter.resellerId = new ObjectId(q.resellerId);
    else if (ctx.scope.kind === 'branch') filter.resellerId = ctx.scope.resellerId;
    else filter.type = { $in: ['staff', 'superadmin'] };
    if (q.cursor) filter._id = { $lt: new ObjectId(q.cursor) };
    if (q.q) {
      const re = new RegExp(`^${escapeRegex(q.q.trim())}`, 'i');
      filter.$or = [{ name: re }, { email: re }, { phone: re }];
    }
    const docs = await this.col()
      .find({ $and: [await this.where(ctx), filter] }, { sort: { _id: -1 }, limit: q.limit + 1 })
      .toArray();
    return pageOf(docs, q.limit, toUserView);
  }

  async get(ctx: AuthContext, id: ObjectId) {
    const u = await this.col().findOne({
      $and: [await this.where(ctx), { _id: id, type: { $ne: 'customer' } }],
    });
    if (!u) throw notFound('User');
    return u;
  }

  async create(ctx: AuthContext, input: CreateUserInput) {
    const tenantId = ctx.type === 'superadmin' ? input.tenantId : ctx.tenantId;
    if (!tenantId) throw new AppError(400, 'VALIDATION_FAILED', 'tenantId is required');
    const self = ctx.scope.kind === 'branch' ? ctx.scope.resellerId : null;
    const resellerId = input.resellerId ?? self ?? undefined;
    if (resellerId) {
      const r = await this.db(ctx)
        .collection<ResellerDoc>('resellers')
        .findOne({ _id: resellerId, status: { $ne: 'deleted' } });
      if (!r || !r.tenantId.equals(tenantId)) throw notFound('Reseller');
    }
    const doc = await this.newUserDoc(ctx, tenantId, resellerId, input);
    // Tenant and reseller were checked above (the reseller lookup is scoped to the caller's branch).
    await this.col().insertOne(doc);
    noteChange({ after: toUserView(doc), entityId: doc._id });
    return toUserView(doc);
  }

  /**
   * Owner sign-in for a reseller created in the same transaction. The caller (ResellersService) has already
   * checked that the reseller may be created; roles default to the system "Reseller Owner" role.
   */
  async createResellerOwner(
    ctx: AuthContext,
    reseller: Pick<ResellerDoc, '_id' | 'tenantId'>,
    input: Omit<CreateUserInput, 'tenantId' | 'resellerId' | 'roleIds'> & {
      roleIds?: ObjectId[] | undefined;
    },
    session: ClientSession,
  ) {
    if (ctx.type !== 'superadmin' && !ctx.permissions.has('users.write'))
      throw forbidden('You cannot add sign-ins');
    const roleIds = input.roleIds?.length ? input.roleIds : [await this.resellerOwnerRole(session)];
    const doc = await this.newUserDoc(ctx, reseller.tenantId, reseller._id, { ...input, roleIds }, session, {
      email: 'owner.email',
      phone: 'owner.phone',
    });
    // The reseller is new (not yet in the caller's scope); tenant and reseller ids are set explicitly above.
    await this.mongo.db.collection<UserDoc>('users').insertOne(doc, { session });
    return toUserView(doc);
  }

  private async resellerOwnerRole(session: ClientSession): Promise<ObjectId> {
    const r = await this.mongo.db
      .collection<RoleDoc>('roles')
      .findOne(
        { tenantId: null, name: 'Reseller Owner', scope: 'reseller' },
        { projection: { _id: 1 }, ...(session ? { session } : {}) },
      );
    if (!r) throw new AppError(400, 'VALIDATION_FAILED', 'Give the sign-in a reseller role');
    return r._id;
  }

  /** Validates contact details and roles (no privilege escalation) and builds the user document. */
  private async newUserDoc(
    ctx: AuthContext,
    tenantId: ObjectId,
    resellerId: ObjectId | undefined,
    input: Omit<CreateUserInput, 'tenantId' | 'resellerId'>,
    session?: ClientSession,
    paths?: ContactPaths,
  ): Promise<UserDoc> {
    if (!input.email && !input.phone)
      throw new AppError(400, 'VALIDATION_FAILED', 'Give an email or a phone number');
    const roles = await this.loadRoles(ctx, input.roleIds, tenantId, resellerId ? 'reseller' : 'tenant');
    if (resellerId && !roles.length)
      throw new AppError(400, 'VALIDATION_FAILED', 'Give the sign-in a reseller role');
    this.assertCanGrant(ctx, await this.granted(roles, tenantId, resellerId, session));
    await this.assertContactFree(ctx, tenantId, input, {
      ...(paths ? { paths } : {}),
      ...(session ? { session } : {}),
    });
    const now = new Date();
    const actor = ctx.userId.toHexString();
    const _id = new ObjectId();
    return {
      _id,
      tenantId,
      type: resellerId ? 'reseller' : 'staff',
      ...(resellerId ? { resellerId } : {}),
      name: input.name,
      ...(input.email ? { email: input.email } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      passwordHash: await hashPassword(input.password),
      ...(resellerId ? this.temp(_id, input.password, now) : {}),
      roleIds: roles.map((r) => r._id),
      status: 'active',
      failedLogins: 0,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      updatedBy: actor,
    };
  }

  async update(ctx: AuthContext, id: ObjectId, input: UpdateUserInput) {
    const target = await this.get(ctx, id);
    const self = target._id.equals(ctx.userId);
    if (self && (input.roleIds || input.status))
      throw forbidden('You cannot change your own roles or status');
    await this.assertNotMorePowerful(ctx, target);

    const set: Partial<UserDoc> = { updatedAt: new Date(), updatedBy: ctx.userId.toHexString() };
    const unset: Record<string, ''> = {};
    if (input.name !== undefined) set.name = input.name;
    for (const f of ['email', 'phone'] as const) {
      if (input[f] === null) unset[f] = '';
      else if (input[f] !== undefined) set[f] = input[f];
    }
    if (input.email === null && input.phone === null) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Keep an email or a phone number');
    }
    await this.assertContactFree(ctx, target.tenantId!, input, { except: id });
    if (input.roleIds) {
      const roles = await this.loadRoles(
        ctx,
        input.roleIds,
        target.tenantId!,
        target.type === 'reseller' ? 'reseller' : 'tenant',
      );
      this.assertCanGrant(
        ctx,
        await this.granted(
          roles,
          target.tenantId!,
          target.type === 'reseller' ? target.resellerId : undefined,
        ),
      );
      set.roleIds = roles.map((r) => r._id);
    }
    if (input.status) set.status = input.status;

    const updated = await this.col().findOneAndUpdate(
      { _id: id },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { returnDocument: 'after' },
    );
    if (!updated) throw notFound('User');
    noteChange({ before: target, after: updated, entityId: id });
    if (input.status === 'disabled' || input.roleIds) await this.auth.revokeAll(id, 'admin');
    this.sessions.invalidate(id);
    return toUserView(updated);
  }

  /** Staff cannot manage an account that holds permissions they lack (e.g. support resetting an admin). */
  private async assertNotMorePowerful(ctx: AuthContext, target: UserDoc): Promise<void> {
    if (ctx.type === 'superadmin') return;
    if (target.type === 'superadmin') throw notFound('User');
    const su = await this.sessions.resolve(target._id);
    this.assertCanGrant(ctx, su?.permissions ?? []);
  }

  async unlock(ctx: AuthContext, id: ObjectId) {
    const target = await this.get(ctx, id);
    await this.assertNotMorePowerful(ctx, target);
    await this.col().updateOne(
      { _id: id },
      { $set: { failedLogins: 0, updatedAt: new Date() }, $unset: { lockedUntil: '' } },
    );
    return toUserView(await this.get(ctx, id));
  }

  async resetPassword(ctx: AuthContext, id: ObjectId, password: string) {
    const target = await this.get(ctx, id);
    if (target._id.equals(ctx.userId)) throw forbidden('Use "change password" for your own account');
    await this.assertNotMorePowerful(ctx, target);
    const now = new Date();
    await this.col().updateOne(
      { _id: id },
      {
        $set: {
          passwordHash: await hashPassword(password),
          passwordChangedAt: now,
          updatedAt: now,
          ...(target.type === 'reseller' ? this.temp(id, password, now) : {}),
        },
        $unset:
          target.type === 'reseller'
            ? { passwordCopy: '', passwordCopySetAt: '' }
            : { tempPassword: '', tempPasswordSetAt: '', passwordCopy: '', passwordCopySetAt: '' },
      },
    );
    await this.auth.revokeAll(id, 'admin');
    return toUserView(await this.get(ctx, id));
  }

  private temp(
    id: ObjectId,
    password: string,
    at: Date,
  ): Pick<UserDoc, 'tempPassword' | 'tempPasswordSetAt'> {
    return { tempPassword: this.crypto.encrypt(password, tempAad(id)), tempPasswordSetAt: at };
  }

  /**
   * The current password of a reseller sign-in, for its own reseller and every parent above it: the one a parent
   * set (temp), or the one the user chose (own). null only for passwords chosen before copies were kept.
   */
  async tempPassword(ctx: AuthContext, id: ObjectId) {
    const target = await this.get(ctx, id);
    if (target.type !== 'reseller') throw notFound('User');
    await this.assertNotMorePowerful(ctx, target);
    if (target.tempPassword)
      return {
        password: this.crypto.decrypt(target.tempPassword, tempAad(id)),
        setAt: target.tempPasswordSetAt?.toISOString() ?? null,
        source: 'temp' as const,
      };
    if (target.passwordCopy)
      return {
        password: this.crypto.decrypt(target.passwordCopy, passwordCopyAad(id)),
        setAt: target.passwordCopySetAt?.toISOString() ?? null,
        source: 'own' as const,
      };
    return { password: null, setAt: null, source: null };
  }

  async reset2fa(ctx: AuthContext, id: ObjectId) {
    const target = await this.get(ctx, id);
    if (target._id.equals(ctx.userId))
      throw forbidden('Ask another administrator to reset your two-factor sign-in');
    await this.assertNotMorePowerful(ctx, target);
    await this.col().updateOne({ _id: id }, { $unset: { totp: '' }, $set: { updatedAt: new Date() } });
    await this.auth.revokeAll(id, 'admin');
    return toUserView(await this.get(ctx, id));
  }

  async listRoles(ctx: AuthContext) {
    const roles = await this.db(ctx)
      .collection<RoleDoc>('roles')
      .find({}, { sort: { builtIn: -1, name: 1 } })
      .toArray();
    return roles.map(toRoleView);
  }

  async getRole(ctx: AuthContext, id: ObjectId) {
    const r = await this.db(ctx).collection<RoleDoc>('roles').findOne({ _id: id });
    if (!r) throw notFound('Role');
    return r;
  }

  private checkRoleInput(ctx: AuthContext, input: RoleInput) {
    if (input.scope === 'reseller') {
      const bad = input.permissions.find((p) => !RESELLER_PERMISSIONS.includes(p));
      if (bad) throw new AppError(400, 'VALIDATION_FAILED', `"${bad}" cannot be given to reseller roles`);
    }
    this.assertCanGrant(ctx, input.permissions);
  }

  async createRole(ctx: AuthContext, input: RoleInput & { tenantId?: ObjectId | undefined }) {
    const tenantId = ctx.type === 'superadmin' ? input.tenantId : ctx.tenantId;
    if (!tenantId) throw new AppError(400, 'VALIDATION_FAILED', 'tenantId is required');
    this.checkRoleInput(ctx, input);
    const now = new Date();
    const doc: RoleDoc = {
      _id: new ObjectId(),
      tenantId,
      name: input.name,
      scope: input.scope,
      permissions: [...new Set(input.permissions)],
      requireMfa: input.requireMfa,
      builtIn: false,
      createdAt: now,
      updatedAt: now,
    };
    await this.db(ctx).collection<RoleDoc>('roles').insertOne(doc);
    return toRoleView(doc);
  }

  async updateRole(
    ctx: AuthContext,
    id: ObjectId,
    input: { [K in keyof RoleInput]?: RoleInput[K] | undefined },
  ) {
    const role = await this.getRole(ctx, id);
    if (role.builtIn) throw forbidden('Built-in roles cannot be changed');
    this.assertCanGrant(ctx, role.permissions);
    const merged: RoleInput = {
      name: input.name ?? role.name,
      scope: role.scope,
      permissions: input.permissions ?? (role.permissions as Permission[]),
      requireMfa: input.requireMfa ?? role.requireMfa,
    };
    this.checkRoleInput(ctx, merged);
    const updated = await this.db(ctx)
      .collection<RoleDoc>('roles')
      .findOneAndUpdate(
        { _id: id, builtIn: false },
        {
          $set: {
            name: merged.name,
            permissions: [...new Set(merged.permissions)],
            requireMfa: merged.requireMfa,
            updatedAt: new Date(),
          },
        },
        { returnDocument: 'after' },
      );
    if (!updated) throw notFound('Role');
    noteChange({ before: role, after: updated, entityId: id });
    const holders = await this.db(ctx)
      .collection<UserDoc>('users')
      .find({ roleIds: id }, { projection: { _id: 1 } })
      .toArray();
    for (const h of holders) this.sessions.invalidate(h._id);
    return toRoleView(updated);
  }

  async deleteRole(ctx: AuthContext, id: ObjectId) {
    const role = await this.getRole(ctx, id);
    if (role.builtIn) throw forbidden('Built-in roles cannot be deleted');
    const inUse = await this.db(ctx)
      .collection<UserDoc>('users')
      .countDocuments({ roleIds: id }, { limit: 1 });
    if (inUse) throw conflict('Role is still assigned to users');
    await this.db(ctx).collection<RoleDoc>('roles').deleteOne({ _id: id, builtIn: false });
    noteChange({ before: role, after: null, entityId: id });
  }
}
