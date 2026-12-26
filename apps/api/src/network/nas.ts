import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { Body, Controller, Delete, Get, Inject, Injectable, Param, Patch, Post, Query } from '@nestjs/common';
import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  ScopedDb,
  type MongoHandle,
  type NasDeviceDoc,
  type AuditLogDoc,
  type NasHealthDoc,
  type UserDoc,
  type ResellerDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { compact, hexId, idParams, okResponse, page, pageOf, pageQuery } from '../http/schemas.js';
import { CONFIG, type Config } from '../config.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService, type BranchNet } from '../sessions/sessions.js';
import { Outbox } from '../sync/outbox.js';
import { EgressService } from './egress.js';
import { readyOf, readyView } from './ready.js';
import {
  attemptState,
  completedAt,
  configMethod,
  manualOutcome,
  pushOutcome,
  setupState,
  supersededAttempt,
} from './setup-state.js';

/** RouterOS major version; spreadsheets and staff write "v6", "6", "6.49.20" or "RouterOS 7" interchangeably. */
const routerOsVersion = z.preprocess(
  (v) =>
    typeof v === 'string' ? (/^\s*(?:routeros\s*)?v?\s*([67])(?:\.[\d.]*)?\s*$/i.exec(v)?.[1] ?? v) : v,
  z.enum(['6', '7']),
);
/** No quotes, spaces or backslashes: the secret is pasted into RouterOS scripts. */
export const NAS_SECRET = z
  .string()
  .regex(/^[A-Za-z0-9!#%+,.:=@_^~-]{8,64}$/, '8-64 characters, no spaces or quotes');
const ip = z
  .string()
  .trim()
  .refine((s) => isIP(s) !== 0, 'must be an IP address')
  .transform((s) => s.toLowerCase());
const location = z.object({
  popName: z.string().trim().max(80).optional(),
  address: z.string().trim().max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export const NAS_VENDORS = ['mikrotik', 'cisco', 'juniper', 'huawei', 'other'] as const;
const ipv4 = z
  .string()
  .trim()
  .refine((s) => isIP(s) === 4, 'must be an IPv4 address');
const fields = {
  name: z.string().trim().min(1).max(64),
  vendor: z.enum(NAS_VENDORS),
  /** The router's LAN/gateway address its customers use (H8 "Gateway IP Address"); informational. */
  gatewayIp: ipv4,
  ip,
  coaPort: z.number().int().min(1).max(65535),
  routerOsVersion,
  location,
  description: z.string().trim().max(500),
};
export const createBody = z.object({
  name: fields.name,
  ip: fields.ip,
  radiusSecret: NAS_SECRET.optional(),
  coaPort: fields.coaPort.default(3799),
  routerOsVersion: fields.routerOsVersion.optional(),
  location: location.optional(),
  description: fields.description.optional(),
  vendor: fields.vendor.default('mikrotik'),
  gatewayIp: fields.gatewayIp.optional(),
  /** Owner from the start (staff: any reseller; resellers: themselves or one below). Absent = the creator's. */
  resellerId: hexId.nullable().optional(),
});
export const updateBody = z
  .object({
    name: fields.name.optional(),
    ip: fields.ip.optional(),
    coaPort: fields.coaPort.optional(),
    routerOsVersion: fields.routerOsVersion.optional(),
    location: location.optional(),
    description: fields.description.nullable().optional(),
    vendor: fields.vendor.optional(),
    gatewayIp: fields.gatewayIp.nullable().optional(),
    status: z.enum(['active', 'disabled']).optional(),
    radiusSecret: NAS_SECRET.optional(),
    rotateSecret: z.literal(true).optional(),
    /** Move the router to a reseller (its branch then sees and manages it); null = the ISP's own (staff only). */
    resellerId: hexId.nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to change')
  .refine((b) => !(b.radiusSecret && b.rotateSecret), 'give a secret or ask to rotate, not both');
export const listQuery = pageQuery.extend({
  q: z.string().trim().max(64).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  /** Routers not set up from the panel yet, or whose setup never reported back. */
  needsSetup: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /** Routers added by this reseller (or its sub-resellers). */
  resellerId: hexId.optional(),
});

export const nasSecretView = z.object({
  radiusSecret: z.string(),
  apiPassword: z.string().nullable(),
  fallbackSecret: z.string().nullable(),
});

export const nasView = z.object({
  id: z.string(),
  name: z.string(),
  ip: z.string(),
  coaPort: z.number(),
  routerOsVersion: z.enum(['6', '7']).nullable(),
  location: location,
  description: z.string().nullable(),
  status: z.enum(['active', 'disabled']),
  radiusId: z.number().nullable(),
  /** Last RADIUS packet from the router (accounting, from the health sweep). */
  lastSeenAt: z.string().nullable(),
  /** RouterOS API login set up and on (live graphs, ping, live speed). */
  apiEnabled: z.boolean(),
  /** Last API call: ok, or the error kind (offline, refused, login …). */
  apiHealth: z.object({ ok: z.boolean(), at: z.string(), kind: z.string().nullable() }).nullable(),
  /** none: never set up from the panel · pending: link issued, attempt open · done: a setup was confirmed on the router. */
  setupState: z.enum(['none', 'pending', 'done', 'expired']),
  /** Last time the router was set up from the panel (kept when a new link is issued). */
  setupCompletedAt: z.string().nullable(),
  /**
   * Latest attempt by evidence: issued (link unused) · downloaded · ran (its mark on the router, no report) · reported
   * (not yet confirmed) · confirmed (config read back, or a clean report without API) · failed (critical section or
   * readback mismatch) · expired.
   */
  setupAttempt: z.enum([
    'none',
    'issued',
    'downloaded',
    'ran',
    'reported',
    'confirmed',
    'failed',
    'expired',
    'cancelled',
  ]),
  /** The latest attempt is cancelled or older than a manual verification: history only, it judges nothing. */
  setupAttemptSuperseded: z.boolean(),
  /** How the router was configured: automatic (setup confirmed) · manual (manual verification passed) · none. */
  configMethod: z.enum(['automatic', 'manual', 'none']),
  /** The last manual configuration verification. */
  manualVerification: z.enum(['none', 'checking', 'verified', 'failed']),
  /** One-click setup (API push): none, confirming (Verify / second readback to come), operational or failed. */
  oneClick: z.enum(['none', 'confirming', 'operational', 'not_ready', 'failed', 'unconfirmed']),
  /** Ready for customers at the last (hourly) look; null = not looked yet or not set up. */
  ready: readyView.nullable(),
  /** The saved API login uses the unencrypted api (shown as a warning). */
  apiUnencrypted: z.boolean(),
  /** RouterOS version the router reported (e.g. "7.16.2 (stable)"). */
  routerOsBuild: z.string().nullable(),
  monitorPorts: z.array(z.object({ interface: z.string(), label: z.string().nullable() })),
  /** Reseller that added the router; null = the ISP's own. */
  owner: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
  /** The caller may edit, disable, delete, see the secret and use live tools (resellers: own routers only). */
  canManage: z.boolean(),
  vendor: z.enum(NAS_VENDORS),
  gatewayIp: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  updatedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** Present only in the response that created or rotated it. */
  radiusSecret: z.string().optional(),
});

const historyView = z.object({
  id: z.string(),
  at: z.string(),
  action: z.string(),
  actor: z.object({ id: z.string(), type: z.string(), name: z.string() }),
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
});

type Owner = { id: string; code: string; name: string };
type Person = { id: string; name: string };
type ViewOpts = {
  revealed?: string;
  owner?: Owner | null;
  canManage?: boolean;
  lastPacketAt?: Date | null;
  people?: Map<string, string>;
};
const person = (id: string | undefined, people?: Map<string, string>): Person | null => {
  if (!id) return null;
  const name = people?.get(id);
  return name ? { id, name } : null;
};

const manualFields = (n: NasDeviceDoc) => {
  const manualVerification = manualOutcome(n.manualConfig, n.coaProbe).state;
  return { manualVerification, configMethod: configMethod(n.setup, n.manualConfig, manualVerification) };
};

const toView = (n: NasDeviceDoc, o: ViewOpts = {}): z.output<typeof nasView> => ({
  id: n._id.toHexString(),
  name: n.name,
  ip: n.ip ?? n.deletedIp ?? '',
  coaPort: n.coaPort,
  routerOsVersion: n.routerOsVersion ?? null,
  location: n.location ?? {},
  description: n.description ?? null,
  status: n.status === 'disabled' ? 'disabled' : 'active',
  radiusId: n.radiusId ?? null,
  lastSeenAt: (o.lastPacketAt ?? n.lastSeenAt)?.toISOString() ?? null,
  apiEnabled: n.api?.enabled === true,
  apiHealth: n.apiHealth
    ? { ok: n.apiHealth.ok, at: n.apiHealth.at.toISOString(), kind: n.apiHealth.kind ?? null }
    : null,
  setupState: setupState(n.setup),
  setupCompletedAt: completedAt(n.setup)?.toISOString() ?? null,
  setupAttempt: attemptState(n.setup),
  setupAttemptSuperseded: supersededAttempt(n.setup, n.manualConfig),
  ...manualFields(n),
  oneClick: pushOutcome(n.apiPush, n.manualConfig, n.coaProbe, readyOf(n)),
  ready: readyOf(n),
  apiUnencrypted: n.api?.enabled === true && n.api.tls === false,
  routerOsBuild: n.discovered?.version ?? null,
  monitorPorts: (n.monitorPorts ?? []).map((p) => ({ interface: p.interface, label: p.label ?? null })),
  owner: o.owner ?? null,
  canManage: o.canManage ?? true,
  vendor: n.vendor ?? 'mikrotik',
  gatewayIp: n.gatewayIp ?? null,
  createdAt: n.createdAt.toISOString(),
  updatedAt: n.updatedAt.toISOString(),
  createdBy: person(n.createdBy, o.people),
  updatedBy: person(n.updatedBy, o.people),
  ...(o.revealed ? { radiusSecret: o.revealed } : {}),
});

const newSecret = () => randomBytes(18).toString('base64url');
const aad = (id: ObjectId) => `nas.secret:${id.toHexString()}`;
/** Same AADs as router-live (API login) and router-setup (fallback RADIUS). */
const apiAad = (id: ObjectId) => `nas.api:${id.toHexString()}`;
const fallbackAad = (id: ObjectId) => `nas.setup.fallback:${id.toHexString()}`;
const ipTaken = () => conflict('Another router already uses this IP address');

export type NasNeed = 'see' | 'manage';

@Injectable()
export class NasService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /** Staff: tenant-scoped. Resellers: raw collection, filtered by `branchFilter` (policy denies ScopedDb). */
  private col(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope).collection<NasDeviceDoc>('nas_devices');
  }
  raw() {
    return this.mongo.db.collection<NasDeviceDoc>('nas_devices');
  }

  private static owns(b: BranchNet, n: NasDeviceDoc) {
    return !!(n.resellerId?.equals(b.resellerId) || n.ancestors?.some((a) => a.equals(b.resellerId)));
  }

  /** Routers a reseller may see: added in its branch, or used by its customers in the last 30 days. */
  private static branchFilter(b: BranchNet, need: NasNeed): Filter<NasDeviceDoc> {
    const own: Filter<NasDeviceDoc>[] = [{ resellerId: b.resellerId }, { ancestors: b.resellerId }];
    return {
      tenantId: b.tenantId,
      $or: need === 'manage' ? own : [...own, { ip: { $in: b.visibleIps } }],
    };
  }

  /** One router the caller may see (or manage); 404 otherwise, so other resellers' routers stay invisible. */
  async doc(ctx: AuthContext, id: ObjectId, need: NasNeed = 'see'): Promise<NasDeviceDoc> {
    const b = await this.sessions.branchNet(ctx);
    if (!b) {
      const n = await this.col(ctx).findOne({ _id: id, status: { $ne: 'deleted' } });
      if (!n) throw notFound('Router');
      return n;
    }
    const n = await this.raw().findOne({
      $and: [{ _id: id, status: { $ne: 'deleted' } }, NasService.branchFilter(b, 'see')],
    });
    if (!n) throw notFound('Router');
    if (need === 'manage' && !NasService.owns(b, n)) {
      throw forbidden('This router belongs to the ISP; ask them to change it');
    }
    return n;
  }

  private find = (ctx: AuthContext, id: ObjectId) => this.doc(ctx, id, 'manage');

  /** Reseller names for a page of routers: one query, no N+1. */
  private async owners(docs: NasDeviceDoc[]): Promise<Map<string, Owner>> {
    const ids = [...new Set(docs.flatMap((d) => (d.resellerId ? [d.resellerId.toHexString()] : [])))];
    if (!ids.length) return new Map();
    const rs = await this.mongo.db
      .collection<ResellerDoc>('resellers')
      .find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: { code: 1, name: 1 } })
      .toArray();
    return new Map(
      rs.map((r) => [r._id.toHexString(), { id: r._id.toHexString(), code: r.code, name: r.name }]),
    );
  }

  /** Last packet per router from the health sweep: one query for the page. */
  private async lastPackets(docs: NasDeviceDoc[]): Promise<Map<string, Date>> {
    if (!docs.length) return new Map();
    const hs = await this.mongo.db
      .collection<NasHealthDoc>('nas_health')
      .find({ _id: { $in: docs.map((d) => d._id) } }, { projection: { lastPacketAt: 1 } })
      .toArray();
    return new Map(hs.flatMap((h) => (h.lastPacketAt ? [[h._id.toHexString(), h.lastPacketAt]] : [])));
  }

  /** Names of who created and last changed the routers: one query for the page. */
  private async people(docs: NasDeviceDoc[]): Promise<Map<string, string>> {
    const ids = [...new Set(docs.flatMap((d) => [d.createdBy, d.updatedBy]))].filter(
      (x): x is string => !!x && ObjectId.isValid(x) && x.length === 24,
    );
    if (!ids.length) return new Map();
    const us = await this.mongo.db
      .collection<UserDoc>('users')
      .find({ _id: { $in: ids.map((x) => new ObjectId(x)) } }, { projection: { name: 1 } })
      .toArray();
    return new Map(us.map((u) => [u._id.toHexString(), u.name]));
  }

  private async views(docs: NasDeviceDoc[], b: BranchNet | null) {
    const [owners, packets, people] = await Promise.all([
      this.owners(docs),
      this.lastPackets(docs),
      this.people(docs),
    ]);
    return (d: NasDeviceDoc, revealed?: string) =>
      toView(d, {
        ...(revealed ? { revealed } : {}),
        owner: d.resellerId ? (owners.get(d.resellerId.toHexString()) ?? null) : null,
        canManage: !b || NasService.owns(b, d),
        lastPacketAt: packets.get(d._id.toHexString()) ?? null,
        people,
      });
  }

  private async one(ctx: AuthContext, d: NasDeviceDoc, revealed?: string) {
    const b = await this.sessions.branchNet(ctx);
    return (await this.views([d], b))(d, revealed);
  }

  /** IP is unique across all tenants (FreeRADIUS identifies the ISP by it), so check without tenant scope. */
  private async assertIpFree(ip: string, except?: ObjectId) {
    const other = await this.raw().findOne(
      { ip, ...(except ? { _id: { $ne: except } } : {}) },
      { projection: { _id: 1 } },
    );
    if (other) throw ipTaken();
  }

  async list(ctx: AuthContext, q: z.output<typeof listQuery>) {
    const b = await this.sessions.branchNet(ctx);
    const f: Filter<NasDeviceDoc> = { status: q.status ?? { $ne: 'deleted' } };
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    if (q.q) {
      const re = new RegExp(`^${q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
      f.$or = [{ name: re }, { ip: re }, { 'location.popName': re }];
    }
    if (q.needsSetup !== undefined) {
      (f.$and ??= []).push(
        // Done = a confirmed setup (completedAt); a report counts on its own only for records from before attempts.
        q.needsSetup
          ? {
              'setup.completedAt': { $exists: false },
              $or: [{ 'setup.reportedAt': { $exists: false } }, { 'setup.attemptId': { $exists: true } }],
            }
          : {
              $or: [
                { 'setup.completedAt': { $exists: true } },
                { 'setup.reportedAt': { $exists: true }, 'setup.attemptId': { $exists: false } },
              ],
            },
      );
    }
    // Resellers too: it is ANDed with their branch filter, so it only narrows what they already see.
    if (q.resellerId) {
      const r = new ObjectId(q.resellerId);
      (f.$and ??= []).push({ $or: [{ resellerId: r }, { ancestors: r }] });
    }
    const opts = { sort: { _id: -1 as const }, limit: q.limit + 1 };
    const docs = b
      ? await this.raw()
          .find({ $and: [f, NasService.branchFilter(b, 'see')] }, opts)
          .toArray()
      : await this.col(ctx).find(f, opts).toArray();
    const view = await this.views(docs.slice(0, q.limit), b);
    return pageOf(docs, q.limit, (d) => view(d));
  }

  get = async (ctx: AuthContext, id: ObjectId) => this.one(ctx, await this.doc(ctx, id, 'see'));

  async create(ctx: AuthContext, b: z.output<typeof createBody>) {
    if (!ctx.tenantId)
      throw new AppError(400, 'VALIDATION_FAILED', 'Routers belong to an ISP; sign in as its staff');
    await this.assertIpFree(b.ip);
    // A reseller's router belongs to its branch: it and everyone above it see it, siblings do not.
    let owner: Pick<NasDeviceDoc, 'resellerId' | 'ancestors'> = {};
    if (b.resellerId !== undefined) {
      owner = (await this.newOwner(ctx, ctx.tenantId, b.resellerId)) ?? {};
    } else if (ctx.scope.kind === 'branch') {
      const r = await this.mongo.db
        .collection<ResellerDoc>('resellers')
        .findOne(
          { _id: ctx.scope.resellerId, tenantId: ctx.scope.tenantId },
          { projection: { ancestors: 1 } },
        );
      if (!r) throw notFound('Reseller');
      owner = { resellerId: r._id, ancestors: r.ancestors };
    }
    const now = new Date();
    const actor = ctx.userId.toHexString();
    const _id = new ObjectId();
    const plain = b.radiusSecret ?? newSecret();
    const doc: NasDeviceDoc = {
      _id,
      tenantId: ctx.tenantId,
      ...owner,
      name: b.name,
      ip: b.ip,
      radiusSecret: this.crypto.encrypt(plain, aad(_id)),
      coaPort: b.coaPort,
      ...(b.routerOsVersion ? { routerOsVersion: b.routerOsVersion } : {}),
      ...(b.location ? { location: compact(b.location) } : {}),
      ...(b.description ? { description: b.description } : {}),
      vendor: b.vendor,
      ...(b.gatewayIp ? { gatewayIp: b.gatewayIp } : {}),
      status: 'active',
      version: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      updatedBy: actor,
    };
    try {
      await this.outbox.tx(async (session) => {
        // Resellers insert on the raw collection (ScopedDb denies nas_devices); tenant and owner are set above.
        await (ctx.scope.kind === 'branch' ? this.raw() : this.col(ctx)).insertOne(doc, { session });
        await this.outbox.enqueue(session, ctx.tenantId!, 'nas', _id);
      });
    } catch (e) {
      if (
        (e as { code?: number; keyPattern?: object }).code === 11000 &&
        'ip' in ((e as { keyPattern?: object }).keyPattern ?? {})
      ) {
        throw ipTaken();
      }
      throw e;
    }
    noteChange({ after: doc, entityId: _id });
    this.sessions.forgetBranches();
    return this.one(ctx, doc, b.radiusSecret ? undefined : plain);
  }

  /**
   * Self-register: the router at `ip` ran reseller `r`'s command. Reuses that reseller's own router at the IP
   * (re-running is safe); `taken` when the IP is anyone else's router.
   */
  async enroll(
    r: Pick<ResellerDoc, '_id' | 'tenantId' | 'ancestors'>,
    name: string,
    ip: string,
  ): Promise<{ doc: NasDeviceDoc; created: boolean } | { taken: true }> {
    const existing = await this.raw().findOne({ ip });
    if (existing)
      return existing.tenantId.equals(r.tenantId) &&
        existing.resellerId?.equals(r._id) &&
        existing.status === 'active'
        ? { doc: existing, created: false }
        : { taken: true };
    const now = new Date();
    const actor = `enroll:${r._id.toHexString()}`;
    const _id = new ObjectId();
    const doc: NasDeviceDoc = {
      _id,
      tenantId: r.tenantId,
      resellerId: r._id,
      ancestors: r.ancestors,
      name,
      ip,
      radiusSecret: this.crypto.encrypt(newSecret(), aad(_id)),
      coaPort: 3799,
      vendor: 'mikrotik',
      status: 'active',
      version: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      updatedBy: actor,
    };
    try {
      await this.outbox.tx(async (session) => {
        await this.raw().insertOne(doc, { session });
        await this.outbox.enqueue(session, r.tenantId, 'nas', _id);
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return { taken: true };
      throw e;
    }
    this.sessions.forgetBranches();
    return { doc, created: true };
  }

  async update(ctx: AuthContext, id: ObjectId, b: z.output<typeof updateBody>) {
    const current = await this.find(ctx, id);
    if (b.ip && b.ip !== current.ip) await this.assertIpFree(b.ip, id);
    const set: Partial<NasDeviceDoc> = { updatedAt: new Date(), updatedBy: ctx.userId.toHexString() };
    const unset: Record<string, ''> = {};
    for (const k of ['name', 'ip', 'coaPort', 'routerOsVersion', 'location', 'status'] as const) {
      if (b[k] !== undefined) (set as Record<string, unknown>)[k] = compact(b[k]);
    }
    if (b.description === null) unset.description = '';
    else if (b.description !== undefined) set.description = b.description;
    if (b.vendor) set.vendor = b.vendor;
    if (b.gatewayIp === null) unset.gatewayIp = '';
    else if (b.gatewayIp !== undefined) set.gatewayIp = b.gatewayIp;
    const plain = b.rotateSecret ? newSecret() : b.radiusSecret;
    if (plain) set.radiusSecret = this.crypto.encrypt(plain, aad(id));
    if (b.resellerId !== undefined) {
      const owner = await this.newOwner(ctx, current.tenantId, b.resellerId);
      if (owner) Object.assign(set, owner);
      else Object.assign(unset, { resellerId: '', ancestors: '' });
    }

    const updated = await this.outbox.tx(async (session) => {
      const u = await this.raw().findOneAndUpdate(
        { _id: id, tenantId: current.tenantId, status: { $ne: 'deleted' } },
        { $set: set, $inc: { version: 1 }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { returnDocument: 'after', session },
      );
      if (!u) throw notFound('Router');
      await this.outbox.enqueue(session, u.tenantId, 'nas', id);
      noteChange({ before: current, after: u, entityId: id });
      return u;
    });
    if (b.ip || b.resellerId !== undefined) this.sessions.forgetBranches();
    return this.one(ctx, updated, b.rotateSecret ? plain : undefined);
  }

  /**
   * Owner for a router move. Staff: any reseller of the ISP, or null (back to the ISP). Resellers: themselves or a
   * reseller below them, so a router never leaves the branch that manages it.
   */
  private async newOwner(
    ctx: AuthContext,
    tenantId: ObjectId,
    to: string | null,
  ): Promise<Pick<NasDeviceDoc, 'resellerId' | 'ancestors'> | null> {
    const branch = ctx.scope.kind === 'branch' ? ctx.scope.resellerId : null;
    if (to === null) {
      if (branch) throw forbidden('Only the ISP can take a router back');
      return null;
    }
    const id = new ObjectId(to);
    const r = await this.mongo.db.collection<ResellerDoc>('resellers').findOne(
      {
        _id: id,
        tenantId,
        status: { $ne: 'deleted' },
        ...(branch ? { $or: [{ _id: branch }, { ancestors: branch }] } : {}),
      },
      { projection: { ancestors: 1 } },
    );
    if (!r) throw notFound('Reseller');
    return { resellerId: r._id, ancestors: r.ancestors };
  }

  async remove(ctx: AuthContext, id: ObjectId) {
    const current = await this.find(ctx, id);
    await this.outbox.tx(async (session) => {
      const r = await this.raw().updateOne(
        { _id: id, tenantId: current.tenantId, status: { $ne: 'deleted' } },
        {
          $set: {
            status: 'deleted',
            deletedAt: new Date(),
            updatedAt: new Date(),
            updatedBy: ctx.userId.toHexString(),
            ...(current.ip ? { deletedIp: current.ip } : {}),
          },
          $unset: { ip: '' },
          $inc: { version: 1 },
        },
        { session },
      );
      if (!r.matchedCount) throw notFound('Router');
      noteChange({ before: current, after: { ...current, status: 'deleted' }, entityId: id });
      await this.outbox.enqueue(session, current.tenantId, 'nas', id);
    });
    this.sessions.forgetBranches();
  }

  /** Audit entries for this router (redacted when written), via the (tenantId, entity, _id) index. */
  async history(ctx: AuthContext, id: ObjectId, q: z.output<typeof pageQuery>) {
    // Resellers: only routers they manage, not the ISP's routers their customers merely use.
    const n = await this.doc(ctx, id, 'manage');
    const f: Filter<AuditLogDoc> = {
      tenantId: n.tenantId,
      'entity.type': 'nas',
      'entity.id': id.toHexString(),
    };
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    const docs = await this.mongo.db
      .collection<AuditLogDoc>('audit_logs')
      .find(f, { sort: { _id: -1 }, limit: q.limit + 1 })
      .toArray();
    return pageOf(docs, q.limit, (a) => ({
      id: a._id.toHexString(),
      at: a.createdAt.toISOString(),
      action: a.action,
      actor: a.actor,
      before: (a.before as Record<string, unknown> | undefined) ?? null,
      after: (a.after as Record<string, unknown> | undefined) ?? null,
    }));
  }

  /** Every saved router credential: RADIUS secret, RouterOS API password, fallback RADIUS secret. */
  async revealSecret(ctx: AuthContext, id: ObjectId) {
    const n = await this.find(ctx, id);
    noteChange({ after: { name: n.name, ip: n.ip }, entityId: id });
    const api = n.api?.password ?? n.setup?.pendingApi?.password;
    const fallback = n.setup?.options?.fallback?.secret;
    return {
      radiusSecret: this.crypto.decrypt(n.radiusSecret, aad(n._id)),
      apiPassword: api ? this.crypto.decrypt(api, apiAad(n._id)) : null,
      fallbackSecret: fallback ? this.crypto.decrypt(fallback, fallbackAad(n._id)) : null,
    };
  }
}

type Id = { id: ObjectId };

const radiusTarget = z.object({
  instance: z.enum(['production', 'staging']),
  host: z.string().nullable(),
  authPort: z.number(),
  acctPort: z.number(),
  apiSourceIps: z.array(z.string()),
  /** This server's outbound IP and whether apiSourceIps has it (null = not checked). */
  egress: z.object({ ip: z.string().nullable(), listed: z.boolean().nullable() }),
});

@Controller('nas')
export class NasController {
  constructor(
    @Inject(NasService) private readonly nas: NasService,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(EgressService) private readonly egress: EgressService,
  ) {}

  @Get('radius-target')
  @Endpoint({
    summary: 'RADIUS host and ports routers must send to (this panel feeds that instance)',
    tags: ['nas'],
    permission: 'nas.read',
    response: radiusTarget,
  })
  target() {
    // Cached and refreshed in the background: never waits on the third-party check (F12).
    const e = this.egress.peek();
    return { ...this.config.radiusTarget, egress: { ip: e?.ip ?? null, listed: e?.listed ?? null } };
  }

  @Get()
  @Endpoint({
    summary: 'Routers (NAS)',
    tags: ['nas'],
    permission: 'nas.read',
    query: listQuery,
    response: page(nasView),
  })
  list(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof listQuery>) {
    return this.nas.list(ctx, q);
  }

  @Post()
  @Endpoint({
    summary: 'Add a router; FreeRADIUS serves it within ~30 s (secret returned once if generated)',
    tags: ['nas'],
    audit: 'nas.create',
    permission: 'nas.write',
    body: createBody,
    response: nasView,
  })
  create(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof createBody>) {
    return this.nas.create(ctx, b);
  }

  @Get(':id')
  @Endpoint({
    summary: 'One router',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: nasView,
  })
  get(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.nas.get(ctx, p.id);
  }

  @Get(':id/history')
  @Endpoint({
    summary: 'Who changed the router and how (audit log, secrets redacted), newest first',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    query: pageQuery,
    response: page(historyView),
  })
  history(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof pageQuery>) {
    return this.nas.history(ctx, p.id, q);
  }

  @Patch(':id')
  @Endpoint({
    summary: 'Edit, disable, rotate the secret of, or move a router to another owner',
    tags: ['nas'],
    audit: 'nas.update',
    permission: 'nas.write',
    params: idParams,
    body: updateBody,
    response: nasView,
  })
  update(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof updateBody>) {
    return this.nas.update(ctx, p.id, b);
  }

  @Delete(':id')
  @Endpoint({
    summary: 'Remove a router',
    tags: ['nas'],
    audit: 'nas.delete',
    permission: 'nas.write',
    params: idParams,
    response: okResponse,
  })
  async remove(@Ctx() ctx: AuthContext, @Param() p: Id) {
    await this.nas.remove(ctx, p.id);
    return { ok: true as const };
  }

  @Get(':id/secret')
  @Endpoint({
    summary: 'Show the saved RADIUS secret, RouterOS API password and fallback RADIUS secret',
    tags: ['nas'],
    audit: 'nas.secret_reveal',
    permission: 'nas.write',
    params: idParams,
    response: nasSecretView,
  })
  secret(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.nas.revealSecret(ctx, p.id);
  }
}
