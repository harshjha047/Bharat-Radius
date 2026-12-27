import { setTimeout as sleep } from 'node:timers/promises';
import { Body, Controller, Delete, Get, Inject, Injectable, Param, Patch, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ObjectId, type ClientSession, type Filter } from 'mongodb';
import { z } from 'zod';
import {
  inPool,
  liveNameOf,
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
import { isPrivate, overlaps, parseIp, subnet, type Subnet } from './ipv4.js';
import { NasService } from './nas.js';
import { Outbox } from '../sync/outbox.js';
import { advancedAddressing, assertAdvancedAddressing } from '../features.js';
import { RouterLiveService } from './router-live.js';
import {
  isPanelPool,
  natCovers,
  poolConflict,
  POOL_COMMENT,
  rangesWithout,
  readNat,
  readOwnIps,
  readPoolUsers,
  readPools,
  sameRanges,
} from './routeros/pools.js';
import { rosString } from './routeros/setup-script.js';

const READ_ONLY =
  'The panel’s login on this router is read-only: paste the commands, or run the setup again over api-ssl.';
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
  /** Left out: the router's first pool of its tag becomes the default. */
  default: poolFields.default.optional(),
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
  /** Read back from the router (customers may get it). Always true where the panel cannot read pools (not MikroTik). */
  live: z.boolean(),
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
  /** Every pool on the router now; panel: the panel created it (the others are never changed). */
  onRouter: z.array(z.object({ name: z.string(), ranges: z.string(), panel: z.boolean() })),
  /** The panel's private pools no source NAT rule on the router covers. */
  noNat: z.array(z.string()),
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

type Block = Pick<IpPoolDoc, 'cidr' | 'allIps' | 'ownIps'>;
const sub = (p: Block): Subnet => subnet(p.cidr, undefined, p.allIps)!;
/** What the router hands out: the block without the router's own addresses. */
const rangesOf = (p: Block) => rangesWithout(sub(p), p.ownIps ?? []);
const sizeOf = (p: Block) => sub(p).total - (p.ownIps?.length ?? 0);
const isMikrotik = (n: NasDeviceDoc) => (n.vendor ?? 'mikrotik') === 'mikrotik';
const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'Router API failed');
const refused = (status: 400 | 409, path: string, message: string) =>
  new AppError(status, status === 400 ? 'VALIDATION_FAILED' : 'CONFLICT', message, {
    issues: [{ in: 'body', path, message }],
  });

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
    total: sizeOf(p),
    ranges: rangesOf(p),
    allIps: p.allIps,
    tag: p.tag,
    status: p.status,
    provisioning: p.provisioning,
    default: p.default ?? false,
    live: liveNameOf(p) === p.name,
    use: p.use ?? 'dynamic',
    remark: p.remark ?? null,
    inUse,
    sync: p.sync
      ? { state: p.sync.state, at: p.sync.at.toISOString(), message: p.sync.message ?? null }
      : null,
    updatedAt: p.updatedAt.toISOString(),
  };
};

/** RouterOS commands that create or update the router's pools; a pool the panel did not make is left as it is. */
export function poolsScript(pools: (Block & Pick<IpPoolDoc, 'name' | 'liveName'>)[]): string {
  const comment = rosString(POOL_COMMENT);
  const lines = pools.map((p) => {
    const name = rosString(p.name);
    const values = `name=${name} ranges=${rosString(rangesOf(p))} comment=${comment}`;
    const ours = (n: string) => `[/ip pool find where name=${n} comment=${comment}]`;
    // Renamed in the panel: the router still has the old name.
    const old = liveNameOf(p);
    const find =
      old && old !== p.name
        ? `:local p ${ours(rosString(old))}; :if ([:len $p] = 0) do={ :set p ${ours(name)} }`
        : `:local p ${ours(name)}`;
    return `{ ${find}; :if ([:len $p] > 0) do={ /ip pool set $p ${values} } else={ :if ([:len [/ip pool find where name=${name}]] = 0) do={ /ip pool add ${values} } else={ :put ("isp-radius: pool " . ${name} . " was not made by the panel - left as it is") } } }`;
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
    if (!isMikrotik(n)) return 'Not a MikroTik router: create the pools on it yourself.';
    if (!n.api?.enabled)
      return 'No API login on this router yet: run the one-line setup, then press Check the router.';
    if (!n.api.tls)
      return 'The panel changes a router only over api-ssl, and this one uses the unencrypted api: paste the commands, or turn on api-ssl.';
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

  /** The router's pools and own addresses (read-only), or why they could not be read. */
  private async readRouter(n: NasDeviceDoc) {
    if (!isMikrotik(n) || !n.api?.enabled) return { unread: IpPoolsService.pushProblem(n)!, manual: true };
    const run = (w: string[]) => this.live.command(n, w);
    try {
      return { rows: await readPools(run), own: await readOwnIps(run) };
    } catch (e) {
      return { unread: messageOf(e), manual: false };
    }
  }

  /** The router would hand these addresses out to others. A fixed pool may hold them: they are skipped there. */
  private async assertNoStaticIps(tenantId: ObjectId, p: Block) {
    const subs = await this.mongo.db
      .collection<SubscriberDoc>('subscribers')
      .find({ tenantId, 'network.staticIp': { $type: 'string' } })
      .project<Pick<SubscriberDoc, 'network'>>({ 'network.staticIp': 1 })
      .toArray();
    const hits = subs.map((s) => s.network.staticIp!).filter((ip) => parseIp(ip) !== null && inPool(p, ip));
    if (hits.length)
      throw refused(
        409,
        'cidr',
        `${hits.length} customer${hits.length === 1 ? ' has a static IP' : 's have static IPs'} in this block (${hits.slice(0, 3).join(', ')}): the router would hand ${hits.length === 1 ? 'it' : 'them'} out to others`,
      );
  }

  private static assertTag(tag: IpPoolDoc['tag'], cidr: string) {
    if (tag === 'public' && isPrivate(cidr))
      throw refused(400, 'tag', `${cidr} is a private block: it cannot be a public pool`);
  }

  /** RADIUS sends the plan's pool name to every router, so the pool must stay under that name. */
  private async assertNotNamed(p: IpPoolDoc, what: string) {
    if (p.use === 'fixed') return;
    const plans = await this.mongo.db
      .collection<PlanDoc>('plans')
      .find({ tenantId: p.tenantId, status: 'active', ipPool: p.name })
      .project<Pick<PlanDoc, 'name'>>({ name: 1 })
      .toArray();
    if (plans.length)
      throw conflict(
        `Active plan${plans.length === 1 ? '' : 's'} ${plans
          .slice(0, 5)
          .map((x) => x.name)
          .join(
            ', ',
          )} name${plans.length === 1 ? 's' : ''} pool ${p.name}: change the plan first, then ${what} the pool`,
      );
  }

  private currentDefault(p: Pick<IpPoolDoc, '_id' | 'tenantId' | 'nasId' | 'tag'>) {
    return this.col().findOne({
      tenantId: p.tenantId,
      nasId: p.nasId,
      tag: p.tag,
      default: true,
      _id: { $ne: p._id },
    });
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

  /** Without the pool (or with other addresses in it) the customers of that Hotspot or DHCP server go offline. */
  private async assertUnused(n: NasDeviceDoc, p: IpPoolDoc, what: string) {
    if (p.use === 'fixed') return;
    const router = await this.readRouter(n);
    // Only our pool is ever changed there; one of the operator's with the same name stays.
    const names = (router.rows ?? [])
      .filter((x) => isPanelPool(x) && [p.name, liveNameOf(p)].includes(x.name ?? ''))
      .map((x) => x.name!);
    const { by, unread } = router.rows
      ? await readPoolUsers((w) => this.live.command(n, w), names)
      : { by: [], unread: router.unread };
    if (by.length)
      throw conflict(
        `The router uses pool ${p.name}: ${by.join(', ')}. Remove ${by.length === 1 ? 'it' : 'them'} on the router first, then ${what}`,
      );
    if (unread && p.hotspot)
      throw conflict(
        `Pool ${p.name} belongs to a Hotspot, and the router could not be read (${typeof unread === 'string' ? unread : messageOf(unread)}): try again when it answers`,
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

  /** Every check before a pool is saved; saves and writes nothing. */
  async prepare(ctx: AuthContext, nasId: ObjectId, b: z.output<typeof createBody>) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const s = IpPoolsService.subnetOf(b.cidr, b.netmask, b.allIps);
    const tag = b.tag ?? (isPrivate(s.cidr) ? 'private' : 'public');
    IpPoolsService.assertTag(tag, s.cidr);
    await this.assertFree(n, b.name, s.cidr, tag);
    const fixed = b.use === 'fixed';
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
      ...(fixed ? { use: 'fixed' as const } : {}),
      // Not given to customers until the panel has read it back from the router.
      ...(!fixed && isMikrotik(n) ? { liveName: '' } : {}),
      ...(b.remark ? { remark: b.remark } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      updatedBy: actor,
    };
    if (b.default || fixed) await assertAdvancedAddressing(this.mongo.db, n.tenantId);
    IpPoolsService.assertDefaultUsable({ ...doc, default: b.default ?? false });
    if (!fixed) await this.assertNoStaticIps(n.tenantId, doc);
    const router = await this.readRouter(n);
    if (router.rows) {
      const clash = poolConflict(router.rows, [doc.name], s);
      if (clash) throw refused(409, clash.path, clash.message);
      const own = router.own.filter((ip) => inPool(doc, ip));
      if (own.length) doc.ownIps = own;
      if (!rangesOf(doc)) throw refused(409, 'cidr', 'The block holds only the router’s own addresses');
    }
    return { n, doc, router };
  }

  async create(ctx: AuthContext, nasId: ObjectId, b: z.output<typeof createBody>, hotspot = false) {
    const { n, doc, router } = await this.prepare(ctx, nasId, b);
    if (hotspot) doc.hotspot = true;
    const fixed = b.use === 'fixed';
    const now = doc.createdAt;
    const makeDefault = b.default ?? (await this.firstOfKind(doc));
    await this.save(
      async (session) => {
        await this.col().insertOne(doc, { session });
        return doc;
      },
      doc,
      false,
    );
    noteChange({ after: { nas: n.name, ...doc, default: makeDefault }, entityId: doc._id });
    let out = doc.status === 'active' && !fixed ? await this.push(n, doc, router) : doc;
    if (makeDefault) {
      if (liveNameOf(out) === out.name || !(await this.currentDefault(out))) out = await this.setDefault(out);
      else {
        const message = `${out.sync?.message ?? 'Not on the router yet.'} The default pool in use stays until then: make this one the default once it is on the router.`;
        out = { ...out, sync: { state: 'manual', at: now, ...out.sync, message } };
        await this.col().updateOne({ _id: out._id }, { $set: { sync: out.sync! } });
      }
    }
    return toView(out, null);
  }

  /** Default pools need advanced addressing; without it nothing uses one. */
  private async firstOfKind(p: IpPoolDoc): Promise<boolean> {
    if (p.use === 'fixed' || p.status !== 'active' || !p.provisioning) return false;
    if (!(await advancedAddressing(this.mongo.db, p.tenantId))) return false;
    return !(await this.col().countDocuments({
      tenantId: p.tenantId,
      nasId: p.nasId,
      tag: p.tag,
      use: { $ne: 'fixed' },
      // A pool plans cannot take (a new Hotspot's own) is not the first of anything.
      provisioning: true,
    }));
  }

  /** A new Hotspot's own pool: live when this returns. Never offered to plans, never a default. */
  hotspotPool = (name: string, cidr: string): z.output<typeof createBody> =>
    createBody.parse({ name, cidr, tag: 'private', provisioning: false });
  saved(n: NasDeviceDoc, name: string) {
    return this.col().findOne({ tenantId: n.tenantId, nasId: n._id, name });
  }
  /** The ID when it was saved now (for forget), null when it was there. */
  async createHotspotPool(ctx: AuthContext, n: NasDeviceDoc, name: string, cidr: string) {
    const cur = await this.saved(n, name);
    const p = cur
      ? toView(await this.push(n, cur, await this.readRouter(n)), null)
      : await this.create(ctx, n._id, this.hotspotPool(name, cidr), true);
    const made = cur ? null : new ObjectId(p.id);
    if (p.live) return made;
    await this.forget(made);
    throw new AppError(502, 'ROUTER_UNAVAILABLE', p.sync?.message ?? 'The pool is not on the router');
  }
  /** Undo of createHotspotPool in the panel; its row on the router goes with the other parts. */
  async forget(made: ObjectId | null) {
    if (made) await this.col().deleteOne({ _id: made });
  }

  private async setDefault(p: IpPoolDoc): Promise<IpPoolDoc> {
    const after = await this.save(
      (session) =>
        this.col().findOneAndUpdate(
          { _id: p._id },
          { $set: { default: true } },
          { returnDocument: 'after', session },
        ),
      { ...p, default: true },
      true,
    );
    if (!after) throw notFound('IP pool');
    return after;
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
    const moved = s.cidr !== cur.cidr || allIps !== cur.allIps;
    if (name !== cur.name && cur.hotspot)
      throw refused(409, 'name', 'Made by New Hotspot: the pool keeps the name of its Hotspot');
    if (name !== cur.name) await this.assertNotNamed(cur, 'rename');
    if (moved || tag !== cur.tag) IpPoolsService.assertTag(tag, s.cidr);
    if (name !== cur.name || s.cidr !== cur.cidr || tag !== cur.tag)
      await this.assertFree(n, name, s.cidr, tag, cur._id);
    if (cur.use !== 'fixed' && (moved || (b.status === 'active' && cur.status !== 'active')))
      await this.assertNoStaticIps(cur.tenantId, { cidr: s.cidr, allIps });
    const oldNames = [cur.name, liveNameOf(cur)].filter((x) => x && x !== name);
    const router = name !== cur.name || moved || b.status === 'active' ? await this.readRouter(n) : null;
    const clash = router?.rows && poolConflict(router.rows, [name, ...oldNames], s);
    if (clash && (name !== cur.name || moved || cur.status !== 'active'))
      throw refused(409, clash.path, clash.message);
    const set: Partial<IpPoolDoc> = {
      name,
      cidr: s.cidr,
      allIps,
      updatedAt: new Date(),
      updatedBy: ctx.userId.toHexString(),
    };
    // The router has the old name until the new one is read back; RADIUS keeps sending the old one.
    if (name !== cur.name && cur.use !== 'fixed' && isMikrotik(n)) set.liveName = liveNameOf(cur);
    if (moved) set.ownIps = (router?.own ?? []).filter((ip) => inPool({ cidr: s.cidr, allIps }, ip));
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
    if (isDefault && !cur.default) {
      await assertAdvancedAddressing(this.mongo.db, cur.tenantId);
      if (!liveNameOf(cur) && (await this.currentDefault({ ...cur, tag })))
        throw refused(
          409,
          'default',
          'Not on the router yet: the default pool in use stays until this one is there',
        );
    }
    IpPoolsService.assertDefaultUsable({
      default: isDefault,
      status: b.status ?? cur.status,
      provisioning: b.provisioning ?? cur.provisioning,
      tag,
      ...(cur.use ? { use: cur.use } : {}),
    });
    if (cur.use === 'fixed' && (s.cidr !== cur.cidr || allIps !== cur.allIps))
      await this.assertUnassigned(cur);
    if (moved) await this.assertUnused(n, cur, 'change its block');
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
    const synced =
      after.status === 'active' && after.use !== 'fixed' && router
        ? await this.push(n, after, router)
        : after;
    return toView(synced, null);
  }

  async remove(ctx: AuthContext, poolId: ObjectId) {
    const { n, cur } = await this.load(ctx, poolId);
    if (cur.use === 'fixed') await this.assertUnassigned(cur);
    await this.assertNotNamed(cur, 'delete');
    await this.assertUnused(n, cur, 'delete the pool');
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
      await readPools((w) => this.live.command(n, w))
        .then(async (rows) => {
          for (const x of rows)
            if (isPanelPool(x) && [cur.name, liveNameOf(cur)].includes(x.name ?? ''))
              await this.live.command(n, ['/ip/pool/remove', `=.id=${x['.id']!}`]);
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

  /** Looks at the router: puts missing pools there when the panel may write, and takes read-back ones live. */
  async syncAll(ctx: AuthContext, nasId: ObjectId) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const pools = await this.col().find({ tenantId: n.tenantId, nasId: n._id, status: 'active' }).toArray();
    const router = pools.length ? await this.readRouter(n) : null;
    for (const p of pools) if (p.use !== 'fixed') await this.push(n, p, router!);
    if (router?.own) await this.learnOwnIps(n, router.own);
    return this.list(ctx, nasId);
  }

  /** Fixed pools are not on the router; only its own addresses matter there: never given to a customer. */
  async learnOwnIps(n: Pick<NasDeviceDoc, '_id' | 'tenantId'>, own: string[]) {
    for (const p of await this.col().find({ tenantId: n.tenantId, nasId: n._id, use: 'fixed' }).toArray())
      await this.col().updateOne({ _id: p._id }, { $set: { ownIps: own.filter((ip) => inPool(p, ip)) } });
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
   * Read-only: the pools on the router; which ones RADIUS may send as Framed-Pool for logins through it are missing
   * (its default pools, and pool names of active plans); and private pools without NAT. Warns only.
   */
  async check(ctx: AuthContext, nasId: ObjectId): Promise<z.output<typeof checkView>> {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const need = new Map<string, string[]>();
    const add = (name: string, why: string) => need.set(name, [...(need.get(name) ?? []), why]);
    const mine = await this.col()
      .find({ tenantId: n.tenantId, nasId: n._id, status: 'active', use: { $ne: 'fixed' } })
      .toArray();
    for (const p of mine) if (p.default && liveNameOf(p)) add(liveNameOf(p), `default ${p.tag} pool`);
    for (const p of await this.mongo.db
      .collection<PlanDoc>('plans')
      .find({ tenantId: n.tenantId, status: 'active', ipPool: { $type: 'string' } })
      .project<Pick<PlanDoc, 'name' | 'ipPool'>>({ name: 1, ipPool: 1 })
      .limit(500)
      .toArray())
      add(p.ipPool!, `plan ${p.name}`);
    const not = (problem: string) => ({ checked: false, problem, missing: [], onRouter: [], noNat: [] });
    if (!isMikrotik(n) || !n.api?.enabled) return not(IpPoolsService.pushProblem(n)!);
    const run = (w: string[]) => this.live.command(n, w);
    try {
      const rows = await readPools(run);
      const have = new Set(rows.map((x) => x.name));
      const privates = mine.filter((p) => p.tag === 'private');
      const nat = privates.length ? await readNat(run) : null;
      return {
        checked: true,
        problem: null,
        missing: [...need].filter(([name]) => !have.has(name)).map(([name, usedBy]) => ({ name, usedBy })),
        onRouter: rows.map((x) => ({
          name: x.name ?? '',
          ranges: x.ranges ?? '',
          panel: isPanelPool(x),
        })),
        noNat: nat ? privates.filter((p) => !natCovers(nat.rules, nat.lists, p.cidr)).map((p) => p.name) : [],
      };
    } catch (e) {
      return not(messageOf(e));
    }
  }

  /**
   * Pool names plans use that no router of the ISP has: name -> the warning. The panel's live pools first, then the
   * routers themselves (operators' own pools count).
   */
  async unknownNames(tenantId: ObjectId, names: string[]): Promise<Map<string, string>> {
    const left = new Set(names);
    if (left.size)
      for (const p of await this.col()
        .find({ tenantId, status: 'active', use: { $ne: 'fixed' } })
        .project<Pick<IpPoolDoc, 'name' | 'liveName'>>({ name: 1, liveName: 1 })
        .toArray())
        left.delete(liveNameOf(p));
    if (!left.size) return new Map();
    const routers = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .find({ tenantId, status: 'active' })
      .toArray();
    let unread = 0;
    await Promise.all(
      routers.map(async (n) => {
        try {
          if (!isMikrotik(n) || !n.api?.enabled) throw new Error('not readable');
          // An offline router must not hold up saving a plan.
          const r = await Promise.race([
            this.live.command(n, ['/ip/pool/print', '=.proplist=name']),
            sleep(5_000, null, { ref: false }),
          ]);
          if (!r) throw new Error('no answer');
          for (const x of r.re) left.delete(x.name ?? '');
        } catch {
          unread++;
        }
      }),
    );
    const note = unread ? ` (${unread} router${unread === 1 ? '' : 's'} could not be checked)` : '';
    return new Map(
      [...left].map((x) => [
        x,
        `No router has an IP pool named "${x}"${note}. Customers on this plan get no address until it is created.`,
      ]),
    );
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
        const total = sizeOf(p);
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
      .project<Pick<IpPoolDoc, 'name' | 'liveName' | 'tag' | 'nasId'>>({
        name: 1,
        liveName: 1,
        tag: 1,
        nasId: 1,
      })
      .toArray();
    const out = new Map<string, z.output<typeof namesView>[number]>();
    for (const p of pools) {
      if (liveNameOf(p) !== p.name) continue;
      const e = out.get(p.name) ?? { name: p.name, tag: p.tag, routers: [] };
      e.routers.push(byId.get(p.nasId.toHexString()) ?? '');
      out.set(p.name, e);
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Creates or updates our pool on the router when the panel may write, reads it back and records the outcome. Only a
   * pool read back as saved goes live. A pool the panel did not make is never touched.
   */
  private async push(
    n: NasDeviceDoc,
    p: IpPoolDoc,
    router: Awaited<ReturnType<IpPoolsService['readRouter']>>,
  ): Promise<IpPoolDoc> {
    if (!isMikrotik(n)) return this.record(p, { state: 'manual', at: new Date(), message: router.unread! });
    const done = (state: 'synced' | 'manual' | 'failed', message?: string, ownIps = p.ownIps) =>
      this.record(
        { ...p, ...(ownIps ? { ownIps } : {}) },
        { state, at: new Date(), ...(message ? { message: message.slice(0, 300) } : {}) },
      );
    if (!router.rows) return done(router.manual ? 'manual' : 'failed', router.unread);
    const own = router.own.filter((ip) => inPool(p, ip));
    const names = [p.name, liveNameOf(p)].filter(Boolean);
    const clash = poolConflict(router.rows, names, sub(p));
    if (clash) return done('failed', clash.message);
    const ranges = rangesOf({ ...p, ownIps: own });
    if (!ranges) return done('failed', 'The block holds only the router’s own addresses');
    const ours = (rows: typeof router.rows, name: string) =>
      rows.find((r) => isPanelPool(r) && r.name === name);
    const there = (rows: typeof router.rows) => sameRanges(ours(rows, p.name)?.ranges ?? '', ranges);
    if (there(router.rows)) return done('synced', undefined, own);
    const cannot = IpPoolsService.pushProblem(n);
    if (cannot) return done('manual', cannot, own);
    try {
      const values = [`=name=${p.name}`, `=ranges=${ranges}`, `=comment=${POOL_COMMENT}`];
      const row = ours(router.rows, liveNameOf(p)) ?? ours(router.rows, p.name);
      await this.live.command(
        n,
        row ? ['/ip/pool/set', `=.id=${row['.id']!}`, ...values] : ['/ip/pool/add', ...values],
      );
      const back = await readPools((w) => this.live.command(n, w));
      return there(back)
        ? done('synced', undefined, own)
        : done('failed', 'The router did not keep the pool as saved: press Check the router', own);
    } catch (e) {
      const msg = messageOf(e);
      return /permission/i.test(msg) ? done('manual', READ_ONLY, own) : done('failed', msg, own);
    }
  }

  private async record(p: IpPoolDoc, sync: NonNullable<IpPoolDoc['sync']>): Promise<IpPoolDoc> {
    const live = sync.state === 'synced' ? { liveName: p.name } : {};
    const set = { sync, ...(p.ownIps ? { ownIps: p.ownIps } : {}), ...live };
    // RADIUS names the default pool: tell it when that name went live.
    await this.outbox.tx(async (session) => {
      await this.col().updateOne({ _id: p._id }, { $set: set }, { session });
      if (live.liveName && p.default && liveNameOf(p) !== p.name)
        await this.outbox.enqueue(session, p.tenantId, 'nas', p.nasId);
    });
    return { ...p, ...set };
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
    summary:
      'Check a router’s active IP pools: missing ones are created when the panel may write; the ones read back go live',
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
      'Read-only: the pools on the router, pools RADIUS may name for it that it does not have, private pools without NAT',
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
