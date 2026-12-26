import { Body, Controller, Delete, Get, Inject, Injectable, Param, Patch, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ObjectId, type ClientSession, type Filter } from 'mongodb';
import { z } from 'zod';
import {
  ScopedDb,
  staticIpsInPools,
  type IpPoolDoc,
  type MongoHandle,
  type NasDeviceDoc,
  type PlanDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError, conflict, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams, okResponse } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { isPrivate, overlaps, subnet, type Subnet } from './ipv4.js';
import { NasService } from './nas.js';
import { Outbox } from '../sync/outbox.js';
import { advancedAddressing, assertAdvancedAddressing } from '../features.js';
import { RouterLiveService } from './router-live.js';
import { rosString } from './routeros/setup-script.js';

/** Comment on pools the panel created on a router; only those are ever removed there. */
export const POOL_COMMENT = 'isp-radius pool';
const MAX_POOLS = 100;

const poolName = z
  .string()
  .trim()
  .regex(/^[\w.-]{1,64}$/, 'Letters, digits, . _ - (the plans use it as Framed-Pool)');
const poolFields = {
  name: poolName,
  /** "a.b.c.d/nn", or "a.b.c.d" with `netmask`. */
  cidr: z.string().trim().max(18),
  netmask: z.string().trim().max(15).optional(),
  tag: z.enum(['private', 'public']),
  status: z.enum(['active', 'inactive']),
  provisioning: z.boolean(),
  allIps: z.boolean(),
  /** The router's default pool for its tag (plans with an address type take it). */
  default: z.boolean(),
  remark: z.string().trim().max(300),
};
const createBody = z.object({
  ...poolFields,
  tag: poolFields.tag.optional(),
  status: poolFields.status.default('active'),
  provisioning: poolFields.provisioning.default(true),
  allIps: poolFields.allIps.default(false),
  default: poolFields.default.default(false),
  /** fixed: public addresses assigned one per subscriber (public_fixed plans); never pushed to the router. Set once. */
  use: z.enum(['dynamic', 'fixed']).default('dynamic'),
  remark: poolFields.remark.optional(),
});
const updateBody = z
  .object({
    name: poolFields.name.optional(),
    cidr: poolFields.cidr.optional(),
    netmask: poolFields.netmask,
    tag: poolFields.tag.optional(),
    status: poolFields.status.optional(),
    provisioning: poolFields.provisioning.optional(),
    allIps: poolFields.allIps.optional(),
    default: poolFields.default.optional(),
    remark: poolFields.remark.nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to change');

const poolView = z.object({
  id: z.string(),
  name: z.string(),
  cidr: z.string(),
  netmask: z.string(),
  network: z.string(),
  broadcast: z.string(),
  first: z.string(),
  last: z.string(),
  total: z.number(),
  ranges: z.string(),
  allIps: z.boolean(),
  tag: z.enum(['private', 'public']),
  status: z.enum(['active', 'inactive']),
  provisioning: z.boolean(),
  default: z.boolean(),
  use: z.enum(['dynamic', 'fixed']),
  remark: z.string().nullable(),
  /** Live sessions on this router holding an address in the pool (null: RADIUS database not reachable). */
  inUse: z.number().nullable(),
  sync: z
    .object({ state: z.enum(['synced', 'manual', 'failed']), at: z.string(), message: z.string().nullable() })
    .nullable(),
  updatedAt: z.string(),
});
const listView = z.object({
  items: z.array(poolView),
  /** The panel can create pools on this router (MikroTik, API login with write access). */
  canPush: z.boolean(),
  /** Why it cannot, in words (null when it can). */
  pushProblem: z.string().nullable(),
});
const namesView = z.array(
  z.object({ name: z.string(), tag: z.enum(['private', 'public']), routers: z.array(z.string()) }),
);

/** A pool counts as full at this share of its addresses (live sessions, or assigned for fixed pools). */
export const POOL_FULL_SHARE = 0.9;

const checkView = z.object({
  /** The router answered (false: not checked, see problem). */
  checked: z.boolean(),
  problem: z.string().nullable(),
  /** Pools RADIUS may name for logins through this router that the router does not have. */
  missing: z.array(z.object({ name: z.string(), usedBy: z.array(z.string()) })),
});

const staticInPoolsView = z.object({
  items: z.array(
    z.object({
      subscriberId: z.string(),
      customerNo: z.string(),
      username: z.string().nullable(),
      staticIp: z.string(),
      pool: z.string(),
      tag: z.enum(['private', 'public']),
      use: z.enum(['dynamic', 'fixed']),
      router: z.string(),
    }),
  ),
});

const sub = (p: Pick<IpPoolDoc, 'cidr' | 'allIps'>): Subnet => subnet(p.cidr, undefined, p.allIps)!;

const toView = (p: IpPoolDoc, inUse: number | null): z.output<typeof poolView> => {
  const s = sub(p);
  return {
    id: p._id.toHexString(),
    name: p.name,
    cidr: s.cidr,
    netmask: s.netmask,
    network: s.network,
    broadcast: s.broadcast,
    first: s.first,
    last: s.last,
    total: s.total,
    ranges: s.ranges,
    allIps: p.allIps,
    tag: p.tag,
    status: p.status,
    provisioning: p.provisioning,
    default: p.default ?? false,
    use: p.use ?? 'dynamic',
    remark: p.remark ?? null,
    inUse,
    sync: p.sync
      ? { state: p.sync.state, at: p.sync.at.toISOString(), message: p.sync.message ?? null }
      : null,
    updatedAt: p.updatedAt.toISOString(),
  };
};

/** RouterOS commands that create or update the router's pools (manual fallback; no secrets in them). */
export function poolsScript(pools: Pick<IpPoolDoc, 'name' | 'cidr' | 'allIps'>[]): string {
  const lines = pools.map((p) => {
    const name = rosString(p.name);
    const ranges = rosString(sub(p).ranges);
    const comment = rosString(POOL_COMMENT);
    return `:if ([:len [/ip pool find where name=${name}]] = 0) do={ /ip pool add name=${name} ranges=${ranges} comment=${comment} } else={ /ip pool set [find where name=${name}] ranges=${ranges} comment=${comment} }`;
  });
  return [`# Bharat Radius IP pools (${pools.length}). Paste into the router terminal.`, ...lines, ''].join(
    '\n',
  );
}

@Injectable()
export class IpPoolsService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(Outbox) private readonly outbox: Outbox,
  ) {}

  private col() {
    return this.mongo.db.collection<IpPoolDoc>('ip_pools');
  }

  private static subnetOf(cidr: string, netmask: string | undefined, allIps: boolean): Subnet {
    const s = subnet(cidr, netmask, allIps);
    if (!s)
      throw new AppError(400, 'VALIDATION_FAILED', 'Some fields are not valid', {
        issues: [{ in: 'body', path: 'cidr', message: 'IPv4 subnet /16 to /32, e.g. 100.64.0.0/22' }],
      });
    return s;
  }

  /** Why the panel cannot push to this router (null: it can try). */
  private static pushProblem(n: NasDeviceDoc): string | null {
    if ((n.vendor ?? 'mikrotik') !== 'mikrotik')
      return 'Not a MikroTik router: create the pools on it yourself.';
    if (!n.api?.enabled)
      return 'No API login on this router yet: run the one-line setup, then save the pools again.';
    if (!n.api.tls)
      return 'The panel changes a router only over api-ssl, and this one uses the unencrypted api: paste the commands, or turn on api-ssl.';
    if (!n.setup?.options?.managePools)
      return 'The panel does not manage this router’s IP pools. Re-run the setup with “Let the panel manage IP pools”, or paste the commands.';
    return null;
  }

  /**
   * Name unique on the router; no overlap with any pool on the same router; a public pool also overlaps no public
   * pool on another router of the ISP (a public block is routed to one place). Private blocks may repeat across
   * routers (each router NATs its own).
   */
  private async assertFree(
    n: NasDeviceDoc,
    name: string,
    cidr: string,
    tag: IpPoolDoc['tag'],
    except?: ObjectId,
  ) {
    const others = await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id, ...(except ? { _id: { $ne: except } } : {}) })
      .project<Pick<IpPoolDoc, 'name' | 'cidr'>>({ name: 1, cidr: 1 })
      .toArray();
    if (others.length >= MAX_POOLS && !except) throw conflict(`At most ${MAX_POOLS} pools per router`);
    const issue = (path: string, message: string) =>
      new AppError(409, 'CONFLICT', message, { issues: [{ in: 'body', path, message }] });
    if (others.some((o) => o.name.toLowerCase() === name.toLowerCase()))
      throw issue('name', 'This router already has a pool with that name');
    const clash = others.find((o) => overlaps(o.cidr, cidr));
    if (clash) throw issue('cidr', `Overlaps pool ${clash.name} (${clash.cidr})`);
    // Public blocks across routers: an advanced-addressing rule (without it, overlaps are checked per router as before).
    if (tag !== 'public' || !(await advancedAddressing(this.mongo.db, n.tenantId))) return;
    const publicPools = await this.col()
      .find({ tenantId: n.tenantId, nasId: { $ne: n._id }, tag: 'public' })
      .project<Pick<IpPoolDoc, 'name' | 'cidr' | 'nasId'>>({ name: 1, cidr: 1, nasId: 1 })
      .toArray();
    const far = publicPools.find((o) => overlaps(o.cidr, cidr));
    if (far) {
      const router = await this.mongo.db
        .collection<NasDeviceDoc>('nas_devices')
        .findOne({ _id: far.nasId }, { projection: { name: 1 } });
      throw issue(
        'cidr',
        `Overlaps public pool ${far.name} (${far.cidr}) on router ${router?.name ?? 'another router'}`,
      );
    }
  }

  /** A fixed pool with addresses given to subscribers cannot be deleted or resized (release them first). */
  private async assertUnassigned(p: IpPoolDoc) {
    const held = await this.mongo.db
      .collection<SubscriberDoc>('subscribers')
      .countDocuments({ tenantId: p.tenantId, 'network.fixedPoolId': p._id });
    if (held)
      throw conflict(
        `${held} subscriber${held === 1 ? ' holds an address' : 's hold addresses'} from ${p.name}; release ${held === 1 ? 'it' : 'them'} first`,
      );
  }

  private static assertDefaultUsable(
    p: Pick<IpPoolDoc, 'default' | 'status' | 'provisioning' | 'use' | 'tag'>,
  ) {
    const issue = (path: string, message: string) =>
      new AppError(400, 'VALIDATION_FAILED', message, { issues: [{ in: 'body', path, message }] });
    if (p.use === 'fixed' && p.tag !== 'public') throw issue('use', 'Fixed pools hold public addresses only');
    if (p.use === 'fixed' && p.default) throw issue('default', 'A fixed pool cannot be a default pool');
    if (p.default && (p.status !== 'active' || !p.provisioning)) {
      const message = 'A default pool must be active and offered to plans';
      throw new AppError(400, 'VALIDATION_FAILED', message, {
        issues: [{ in: 'body', path: 'default', message }],
      });
    }
  }

  /**
   * Writes the pool; when it is (or was) a default, clears the old default of its tag on the router and queues the
   * router's RADIUS row (it carries the default names), all in one transaction.
   */
  private async save(
    write: (session: ClientSession) => Promise<IpPoolDoc | null>,
    p: Pick<IpPoolDoc, '_id' | 'tenantId' | 'nasId' | 'tag'> & { default?: boolean },
    affectsDefault: boolean,
  ): Promise<IpPoolDoc | null> {
    try {
      return await this.outbox.tx(async (session) => {
        if (p.default)
          await this.col().updateMany(
            { tenantId: p.tenantId, nasId: p.nasId, tag: p.tag, default: true, _id: { $ne: p._id } },
            { $unset: { default: '' } },
            { session },
          );
        const out = await write(session);
        if (affectsDefault) await this.outbox.enqueue(session, p.tenantId, 'nas', p.nasId);
        return out;
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000)
        throw conflict(
          'This router already has a pool with that name, or its default changed at the same time',
        );
      throw e;
    }
  }

  async list(ctx: AuthContext, nasId: ObjectId): Promise<z.output<typeof listView>> {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const pools = await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id })
      .sort({ name: 1 })
      .limit(MAX_POOLS)
      .toArray();
    let use: Map<string, number> | null = null;
    if (n.ip && pools.length)
      use = await this.sessions
        .addressesInUse(
          n.tenantId,
          n.ip,
          pools.map((p) => p.cidr),
        )
        .catch(() => null);
    const assigned = new Map(
      (
        await this.mongo.db
          .collection<SubscriberDoc>('subscribers')
          .aggregate<{ _id: ObjectId; n: number }>([
            { $match: { tenantId: n.tenantId, 'network.fixedNasId': n._id } },
            { $group: { _id: '$network.fixedPoolId', n: { $sum: 1 } } },
          ])
          .toArray()
      ).map((x) => [x._id.toHexString(), x.n]),
    );
    const problem = IpPoolsService.pushProblem(n);
    return {
      items: pools.map((p) =>
        toView(
          p,
          // Fixed pools: addresses assigned to subscribers; dynamic: live sessions holding one.
          p.use === 'fixed' ? (assigned.get(p._id.toHexString()) ?? 0) : use ? (use.get(p.cidr) ?? 0) : null,
        ),
      ),
      canPush: !problem,
      pushProblem: problem,
    };
  }

  async create(ctx: AuthContext, nasId: ObjectId, b: z.output<typeof createBody>) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const s = IpPoolsService.subnetOf(b.cidr, b.netmask, b.allIps);
    const tag = b.tag ?? (isPrivate(s.cidr) ? 'private' : 'public');
    await this.assertFree(n, b.name, s.cidr, tag);
    const now = new Date();
    const actor = ctx.userId.toHexString();
    const doc: IpPoolDoc = {
      _id: new ObjectId(),
      tenantId: n.tenantId,
      nasId: n._id,
      name: b.name,
      cidr: s.cidr,
      allIps: b.allIps,
      tag,
      status: b.status,
      provisioning: b.provisioning,
      ...(b.default ? { default: true } : {}),
      ...(b.use === 'fixed' ? { use: 'fixed' as const } : {}),
      ...(b.remark ? { remark: b.remark } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      updatedBy: actor,
    };
    if (doc.default || doc.use === 'fixed') await assertAdvancedAddressing(this.mongo.db, n.tenantId);
    IpPoolsService.assertDefaultUsable(doc);
    await this.save(
      async (session) => {
        await this.col().insertOne(doc, { session });
        return doc;
      },
      doc,
      !!doc.default,
    );
    noteChange({ after: { nas: n.name, ...doc }, entityId: doc._id });
    const synced = doc.status === 'active' && doc.use !== 'fixed' ? await this.push(n, doc) : doc;
    return toView(synced, null);
  }

  /** The pool and its router, if the caller manages that router (404 otherwise, also across ISPs). */
  private async load(ctx: AuthContext, poolId: ObjectId) {
    const cur = await this.col().findOne({ _id: poolId });
    if (!cur || (ctx.tenantId && !cur.tenantId.equals(ctx.tenantId))) throw notFound('IP pool');
    const n = await this.nas.doc(ctx, cur.nasId, 'manage').catch(() => {
      throw notFound('IP pool');
    });
    return { n, cur };
  }

  async update(ctx: AuthContext, poolId: ObjectId, b: z.output<typeof updateBody>) {
    const { n, cur } = await this.load(ctx, poolId);
    const allIps = b.allIps ?? cur.allIps;
    const s = IpPoolsService.subnetOf(b.cidr ?? cur.cidr, b.cidr ? b.netmask : undefined, allIps);
    const name = b.name ?? cur.name;
    const tag = b.tag ?? cur.tag;
    if (name !== cur.name || s.cidr !== cur.cidr || tag !== cur.tag)
      await this.assertFree(n, name, s.cidr, tag, cur._id);
    const set: Partial<IpPoolDoc> = {
      name,
      cidr: s.cidr,
      allIps,
      updatedAt: new Date(),
      updatedBy: ctx.userId.toHexString(),
    };
    if (b.tag) set.tag = b.tag;
    if (b.status) set.status = b.status;
    if (b.provisioning !== undefined) set.provisioning = b.provisioning;
    const unset: Record<string, ''> = {};
    if (b.remark === null || b.remark === '') unset.remark = '';
    else if (b.remark !== undefined) set.remark = b.remark;
    if (b.default === true) set.default = true;
    else if (b.default === false) unset.default = '';
    const isDefault = b.default ?? cur.default ?? false;
    // Making a pool the default needs the feature; clearing a default never does.
    if (isDefault && !cur.default) await assertAdvancedAddressing(this.mongo.db, cur.tenantId);
    IpPoolsService.assertDefaultUsable({
      default: isDefault,
      status: b.status ?? cur.status,
      provisioning: b.provisioning ?? cur.provisioning,
      tag,
      ...(cur.use ? { use: cur.use } : {}),
    });
    if (cur.use === 'fixed' && (s.cidr !== cur.cidr || allIps !== cur.allIps))
      await this.assertUnassigned(cur);
    const affectsDefault =
      isDefault !== (cur.default ?? false) || (isDefault && (name !== cur.name || tag !== cur.tag));
    const after = await this.save(
      (session) =>
        this.col().findOneAndUpdate(
          { _id: cur._id },
          { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
          { returnDocument: 'after', session },
        ),
      { ...cur, tag, default: isDefault },
      affectsDefault,
    );
    if (!after) throw notFound('IP pool');
    noteChange({ before: cur, after, entityId: cur._id });
    const routerChanged =
      after.name !== cur.name || sub(after).ranges !== sub(cur).ranges || b.status === 'active';
    const synced =
      after.status === 'active' && after.use !== 'fixed' && routerChanged
        ? await this.push(n, after, cur.name)
        : after;
    return toView(synced, null);
  }

  async remove(ctx: AuthContext, poolId: ObjectId) {
    const { n, cur } = await this.load(ctx, poolId);
    if (cur.use === 'fixed') await this.assertUnassigned(cur);
    await this.save(
      async (session) => {
        await this.col().deleteOne({ _id: cur._id }, { session });
        return null;
      },
      { ...cur, default: false },
      !!cur.default,
    );
    noteChange({ before: cur, entityId: cur._id });
    // Only pools this panel created (by comment) are removed on the router; a failure leaves it there.
    if (cur.use !== 'fixed' && !IpPoolsService.pushProblem(n))
      await this.live
        .command(n, ['/ip/pool/print', `?name=${cur.name}`, `?comment=${POOL_COMMENT}`, '=.proplist=.id'])
        .then(async (r) => {
          for (const x of r.re)
            if (x['.id']) await this.live.command(n, ['/ip/pool/remove', `=.id=${x['.id']}`]);
        })
        .catch(() => undefined);
    return { ok: true as const };
  }

  /**
   * Reconnect button (a default changed): users online through this router whose plan takes the router's default
   * pool are disconnected, so their next login gets the current default. Never automatic.
   */
  async reconnect(ctx: AuthContext, nasId: ObjectId) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    await assertAdvancedAddressing(this.mongo.db, n.tenantId);
    await this.outbox.tx((session) =>
      this.outbox.enqueue(session, n.tenantId, 'nas', n._id, { action: 'disconnect', reason: 'network' }),
    );
    noteChange({ after: { nas: n.name, change: 'reconnect users on default pools' }, entityId: n._id });
    return { ok: true as const };
  }

  /** Push every active pool again (after the setup gave the panel write access, or a failure). */
  async syncAll(ctx: AuthContext, nasId: ObjectId) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const pools = await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id, status: 'active', use: { $ne: 'fixed' } })
      .toArray();
    for (const p of pools) await this.push(n, p);
    return this.list(ctx, nasId);
  }

  async script(ctx: AuthContext, nasId: ObjectId) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const pools = await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id, status: 'active', use: { $ne: 'fixed' } })
      .sort({ name: 1 })
      .toArray();
    return poolsScript(pools);
  }

  /**
   * Read-only: do the pools RADIUS may send as Framed-Pool for logins through this router exist on it (its default
   * pools, and pool names of active plans)? Warns only; a missing pool never blocks a login here.
   */
  async check(ctx: AuthContext, nasId: ObjectId): Promise<z.output<typeof checkView>> {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    await assertAdvancedAddressing(this.mongo.db, n.tenantId);
    const need = new Map<string, string[]>();
    const add = (name: string, why: string) => need.set(name, [...(need.get(name) ?? []), why]);
    for (const p of await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id, default: true, status: 'active' })
      .project<Pick<IpPoolDoc, 'name' | 'tag'>>({ name: 1, tag: 1 })
      .toArray())
      add(p.name, `default ${p.tag} pool`);
    for (const p of await this.mongo.db
      .collection<PlanDoc>('plans')
      .find({ tenantId: n.tenantId, status: 'active', ipPool: { $type: 'string' } })
      .project<Pick<PlanDoc, 'name' | 'ipPool'>>({ name: 1, ipPool: 1 })
      .limit(500)
      .toArray())
      add(p.ipPool!, `plan ${p.name}`);
    if (!need.size) return { checked: true, problem: null, missing: [] };
    if ((n.vendor ?? 'mikrotik') !== 'mikrotik')
      return { checked: false, problem: 'Not a MikroTik router: check its pools yourself.', missing: [] };
    if (!n.api?.enabled)
      return {
        checked: false,
        problem: 'No API login on this router yet: run the one-line setup.',
        missing: [],
      };
    let have: Set<string>;
    try {
      const r = await this.live.command(n, ['/ip/pool/print', '=.proplist=name']);
      have = new Set(r.re.map((x) => x.name ?? ''));
    } catch (e) {
      return { checked: false, problem: e instanceof Error ? e.message : 'Router API failed', missing: [] };
    }
    return {
      checked: true,
      problem: null,
      missing: [...need].filter(([name]) => !have.has(name)).map(([name, usedBy]) => ({ name, usedBy })),
    };
  }

  /**
   * Pools at POOL_FULL_SHARE or more of their addresses, across the ISP's routers (insights alert): live sessions
   * for dynamic pools (skipped when the RADIUS database cannot be read), assigned addresses for fixed pools.
   */
  async fullPools(
    tenantId: ObjectId,
  ): Promise<{ pool: string; router: string; used: number; total: number }[]> {
    const pools = await this.col().find({ tenantId, status: 'active' }).limit(5000).toArray();
    if (!pools.length) return [];
    const routers = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .find({ _id: { $in: [...new Set(pools.map((p) => p.nasId))] }, status: { $ne: 'deleted' } })
      .project<Pick<NasDeviceDoc, '_id' | 'name' | 'ip'>>({ name: 1, ip: 1 })
      .toArray();
    const assigned = new Map(
      (
        await this.mongo.db
          .collection<SubscriberDoc>('subscribers')
          .aggregate<{ _id: ObjectId; n: number }>([
            { $match: { tenantId, 'network.fixedPoolId': { $exists: true } } },
            { $group: { _id: '$network.fixedPoolId', n: { $sum: 1 } } },
          ])
          .toArray()
      ).map((x) => [x._id.toHexString(), x.n]),
    );
    const out: { pool: string; router: string; used: number; total: number }[] = [];
    for (const r of routers) {
      const mine = pools.filter((p) => p.nasId.equals(r._id));
      const dynamic = mine.filter((p) => p.use !== 'fixed');
      const live =
        r.ip && dynamic.length
          ? await this.sessions
              .addressesInUse(
                tenantId,
                r.ip,
                dynamic.map((p) => p.cidr),
              )
              .catch(() => null)
          : null;
      for (const p of mine) {
        const used = p.use === 'fixed' ? (assigned.get(p._id.toHexString()) ?? 0) : live?.get(p.cidr);
        const total = sub(p).total;
        if (used !== undefined && total > 0 && used / total >= POOL_FULL_SHARE)
          out.push({ pool: p.name, router: r.name, used, total });
      }
    }
    return out.sort((a, b) => b.used / b.total - a.used / a.total);
  }

  /** Hand-typed static IPs inside the ISP's pools, for the caller's subscribers (read-only report). */
  async staticIps(ctx: AuthContext): Promise<z.output<typeof staticInPoolsView>> {
    if (!ctx.tenantId) return { items: [] };
    await assertAdvancedAddressing(this.mongo.db, ctx.tenantId);
    const subs = await new ScopedDb(this.mongo.db, ctx.scope)
      .collection<SubscriberDoc>('subscribers')
      .find({ status: { $ne: 'deleted' }, 'network.staticIp': { $type: 'string' } })
      .project<Pick<SubscriberDoc, '_id' | 'customerNo' | 'username' | 'network'>>({
        customerNo: 1,
        username: 1,
        network: 1,
      })
      .limit(20_000)
      .toArray();
    const rows = await staticIpsInPools(this.mongo.db, ctx.tenantId, subs);
    return { items: rows.map((r) => ({ ...r, subscriberId: r.subscriberId.toHexString() })) };
  }

  /** Pool names for plans: active, offered pools across the caller's routers. */
  async names(ctx: AuthContext): Promise<z.output<typeof namesView>> {
    if (!ctx.tenantId) return [];
    const routers = await this.nas.list(ctx, { limit: 200 });
    const own = routers.items.filter((r) => r.canManage);
    if (!own.length) return [];
    const byId = new Map(own.map((r) => [r.id, r.name]));
    const pools = await this.col()
      .find({
        tenantId: ctx.tenantId,
        nasId: { $in: own.map((r) => new ObjectId(r.id)) },
        status: 'active',
        provisioning: true,
        use: { $ne: 'fixed' },
      } satisfies Filter<IpPoolDoc>)
      .project<Pick<IpPoolDoc, 'name' | 'tag' | 'nasId'>>({ name: 1, tag: 1, nasId: 1 })
      .toArray();
    const out = new Map<string, z.output<typeof namesView>[number]>();
    for (const p of pools) {
      const e = out.get(p.name) ?? { name: p.name, tag: p.tag, routers: [] };
      e.routers.push(byId.get(p.nasId.toHexString()) ?? '');
      out.set(p.name, e);
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Create or update the pool on the router; records the outcome on the pool. */
  private async push(n: NasDeviceDoc, p: IpPoolDoc, previousName?: string): Promise<IpPoolDoc> {
    const problem = IpPoolsService.pushProblem(n);
    let sync: NonNullable<IpPoolDoc['sync']>;
    if (problem) sync = { state: 'manual', at: new Date(), message: problem };
    else {
      try {
        const ranges = sub(p).ranges;
        const found = await this.live.command(n, [
          '/ip/pool/print',
          `?name=${previousName ?? p.name}`,
          '=.proplist=.id',
        ]);
        const id = found.re[0]?.['.id'];
        await this.live.command(
          n,
          id
            ? [
                '/ip/pool/set',
                `=.id=${id}`,
                `=name=${p.name}`,
                `=ranges=${ranges}`,
                `=comment=${POOL_COMMENT}`,
              ]
            : ['/ip/pool/add', `=name=${p.name}`, `=ranges=${ranges}`, `=comment=${POOL_COMMENT}`],
        );
        sync = { state: 'synced', at: new Date() };
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Router refused the command';
        sync = /permission/i.test(msg)
          ? {
              state: 'manual',
              at: new Date(),
              message:
                'The panel’s API login is read-only on the router. Re-run the setup with “Let the panel manage IP pools”, or paste the commands.',
            }
          : { state: 'failed', at: new Date(), message: msg.slice(0, 300) };
      }
    }
    await this.col().updateOne({ _id: p._id }, { $set: { sync } });
    return { ...p, sync };
  }
}

type Id = { id: ObjectId };

@Controller()
export class IpPoolsController {
  constructor(@Inject(IpPoolsService) private readonly pools: IpPoolsService) {}

  @Get('nas/:id/pools')
  @Endpoint({
    summary: 'IP pools of a router, with live usage and whether the panel can push them',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: listView,
  })
  list(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.pools.list(ctx, p.id);
  }

  @Post('nas/:id/pools')
  @Endpoint({
    summary: 'Add an IP pool to a router (created on the router when the panel may write)',
    tags: ['nas'],
    audit: 'pool.create',
    permission: 'nas.write',
    params: idParams,
    body: createBody,
    response: poolView,
  })
  create(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof createBody>) {
    return this.pools.create(ctx, p.id, b);
  }

  @Patch('ip-pools/:id')
  @Endpoint({
    summary: 'Edit an IP pool (pushed to the router when the panel may write)',
    tags: ['nas'],
    audit: 'pool.update',
    permission: 'nas.write',
    params: idParams,
    body: updateBody,
    response: poolView,
  })
  update(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof updateBody>) {
    return this.pools.update(ctx, p.id, b);
  }

  @Delete('ip-pools/:id')
  @Endpoint({
    summary: 'Delete an IP pool (also removed on the router if the panel created it there)',
    tags: ['nas'],
    audit: 'pool.delete',
    permission: 'nas.write',
    params: idParams,
    response: okResponse,
  })
  remove(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.pools.remove(ctx, p.id);
  }

  @Post('nas/:id/pools/sync')
  @Endpoint({
    summary: 'Push every active IP pool of a router to it again',
    tags: ['nas'],
    audit: 'pool.sync',
    permission: 'nas.write',
    params: idParams,
    response: listView,
  })
  sync(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.pools.syncAll(ctx, p.id);
  }

  @Post('nas/:id/pools/reconnect')
  @Endpoint({
    summary:
      'Disconnect users online through this router whose plan takes its default pool (they reconnect and get the current default)',
    tags: ['nas'],
    audit: 'pool.reconnect',
    permission: 'nas.write',
    params: idParams,
    response: okResponse,
  })
  reconnect(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.pools.reconnect(ctx, p.id);
  }

  @Get('nas/:id/pools/script')
  @Endpoint({
    summary: 'RouterOS commands that create the router’s active IP pools (paste into its terminal)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
  })
  async script(@Ctx() ctx: AuthContext, @Param() p: Id, @Res() reply: FastifyReply) {
    const text = await this.pools.script(ctx, p.id);
    void reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(text);
  }

  @Get('ip-pools/names')
  @Endpoint({
    summary: 'Names of active, offered IP pools on the caller’s routers (plan IP pool picker)',
    tags: ['nas'],
    permission: 'plans.read',
    response: namesView,
  })
  names(@Ctx() ctx: AuthContext) {
    return this.pools.names(ctx);
  }

  @Get('nas/:id/pools/check')
  @Endpoint({
    summary:
      'Read-only: pools RADIUS may name for this router (its defaults, plan pool names) that the router does not have',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: checkView,
  })
  check(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.pools.check(ctx, p.id);
  }

  @Get('ip-pools/static-ips')
  @Endpoint({
    summary:
      'Report: static IPs typed by hand that lie inside one of the ISP’s pools, with the pool and router (read-only)',
    tags: ['nas'],
    permission: 'subscribers.read',
    response: staticInPoolsView,
  })
  staticIps(@Ctx() ctx: AuthContext) {
    return this.pools.staticIps(ctx);
  }
}
