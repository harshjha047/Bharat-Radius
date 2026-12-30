import { randomInt } from 'node:crypto';
import { isIPv4 } from 'node:net';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  CONNECTION_TYPES,
  connectionTypeOf,
  insertSubscriber,
  pppoeAad,
  type ConnectionType,
  ScopedDb,
  type NewSubscriber,
  type CoaLogDoc,
  type MongoHandle,
  type OutboxDoc,
  type PlanDoc,
  type ResellerDoc,
  type SubscriberDoc,
  type TenantDoc,
  isPlanAssigned,
  NOT_ASSIGNED,
  NOT_SELLABLE,
  planSellableIn,
  LIVE_SUBSCRIBER_STATUSES,
  changePasswords,
  endPasswordLearning,
  PasswordChangeConflict,
  releaseFixedIp,
  addressKind,
  firstFreeFixedIp,
  fixedIpFields,
  NoFreeFixedIp,
  type NasDeviceDoc,
} from '@isp/db-mongo';
import { FIXED_NEEDS_ROUTER, FixedIpRouter } from './fixed-ip-router.js';
import { assertAdvancedAddressing } from '../features.js';
import { staticIpCheck } from './static-ip-check.js';
import { noteChange } from '../audit/audit.js';
import { ResellersService } from '../resellers/resellers.js';
import { SessionsService, type LastNas } from '../sessions/sessions.js';
import { actorOf, type AuthContext } from '../auth/context.js';
import { belowLevel1 } from '../billing/common.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import {
  compact,
  email,
  gstin,
  hexId,
  idParams,
  objectId,
  okResponse,
  page,
  pageOf,
  pageQuery,
  phone,
  pincode,
  stateCode,
} from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { Outbox } from '../sync/outbox.js';
import { coaFor, radiusState, searchTokens } from './coa-policy.js';
import { removeSubscriber } from './remove.js';

const username = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._@-]{3,64}$/, '3-64 letters, digits, . _ @ -');
/** Printable ASCII without spaces: CHAP/MS-CHAP need the exact bytes the router sends. */
export const pppoePassword = z.string().regex(/^[\x21-\x7e]{4,64}$/, '4-64 characters, no spaces');
export const mac = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase().replace(/[-.]/g, ':'))
  .transform((s) => (/^[0-9A-F]{12}$/.test(s) ? s.match(/../g)!.join(':') : s))
  .pipe(z.string().regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/, 'must be a MAC address'));
export const staticIp = z
  .string()
  .trim()
  .refine((s) => isIPv4(s), 'must be an IPv4 address');
const address = z.object({
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(80),
  district: z.string().trim().max(80).optional(),
  state: z.string().trim().min(1).max(80),
  stateCode: stateCode.optional(),
  pincode: pincode,
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
const network = z.object({
  staticIp: staticIp.nullable().optional(),
  macLock: mac.nullable().optional(),
  simUse: z.number().int().min(1).max(10).nullable().optional(),
  popName: z.string().trim().max(80).nullable().optional(),
});

export const connectionType = z.enum(CONNECTION_TYPES as [ConnectionType, ...ConnectionType[]]);

/** Static IP subscribers are found by MAC and given their IP by RADIUS: both are required. */
export function connectionProblem(
  type: ConnectionType,
  net: { staticIp?: string | null | undefined; macLock?: string | null | undefined },
): string | null {
  if (type !== 'static') return null;
  if (!net.macLock) return 'Static IP connection needs the MAC address of the customer router';
  if (!net.staticIp) return 'Static IP connection needs a static IP';
  return null;
}

export const createBody = z
  .object({
    username,
    connectionType: connectionType.default('pppoe'),
    pppoePassword: pppoePassword.optional(),
    name: z.string().trim().min(1).max(120),
    phone,
    altPhone: phone.optional(),
    email: email.optional(),
    address,
    gstin: gstin.optional(),
    billingType: z.enum(['prepaid', 'postpaid']).default('prepaid'),
    planId: objectId.optional(),
    expiresAt: z.coerce.date().optional(),
    network: network.optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(20).default([]),
    notes: z.string().max(2000).optional(),
    /** Owning reseller; null = direct ISP customer. A reseller's own customers default to that reseller. */
    resellerId: objectId.nullable().optional(),
    /** Public fixed plan: the router (one the caller manages) whose fixed pools give the next free address. */
    routerId: objectId.optional(),
  })
  .superRefine((b, c) => {
    const problem = connectionProblem(b.connectionType, b.network ?? {});
    if (problem) c.addIssue({ code: 'custom', path: ['network'], message: problem });
  });
export const updateBody = z
  .object({
    connectionType: connectionType.optional(),
    pppoePassword: pppoePassword.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    phone: phone.optional(),
    altPhone: phone.nullable().optional(),
    email: email.nullable().optional(),
    address: address.optional(),
    gstin: gstin.nullable().optional(),
    billingType: z.enum(['prepaid', 'postpaid']).optional(),
    planId: objectId.nullable().optional(),
    expiresAt: z.coerce.date().nullable().optional(),
    network: network.optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(20).optional(),
    notes: z.string().max(2000).nullable().optional(),
    resellerId: objectId.nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to change');
const cancelPlanBody = z.object({ reason: z.string().trim().min(5).max(200) });
export const listQuery = pageQuery.extend({
  q: z.string().trim().min(1).max(64).optional(),
  status: z.enum([...LIVE_SUBSCRIBER_STATUSES, 'expired']).optional(),
  planId: hexId.optional(),
  /** Customers owned directly by this reseller; `none` = direct ISP customers. */
  resellerId: z.union([hexId, z.literal('none')]).optional(),
  /** Customers anywhere in this reseller's branch. */
  under: hexId.optional(),
  /** Validity window (IST days): ends later today, tomorrow, within 7 days, or ended this month and not renewed. */
  expiry: z.enum(['today', 'tomorrow', '7d', 'expired-month']).optional(),
  /** `unverified`: KYC pending or rejected. */
  kyc: z.enum(['unverified', 'verified']).optional(),
  /** `yes`: has a static IP. */
  staticIp: z.enum(['yes']).optional(),
  connectionType: connectionType.optional(),
});

const summaryView = z.object({
  asOf: z.string(),
  total: z.number(),
  /** Active and still valid (or with no validity date). */
  active: z.number(),
  /** Can log in like active; counted apart. */
  inactive: z.number(),
  /** Imported, waiting for a plan (cannot log in yet). */
  new: z.number(),
  suspended: z.number(),
  disabled: z.number(),
  /** Service ended: no login and no recharge until activated. */
  terminated: z.number(),
  /** Password learning: no password yet / learned at login. */
  pendingPasswords: z.number(),
  learnedPasswords: z.number(),
  /** Active, but validity has run out. */
  expired: z.number(),
  /** Expired since the start of this IST month and not renewed yet. */
  expiredThisMonth: z.number(),
  expiringToday: z.number(),
  expiringTomorrow: z.number(),
  expiring7d: z.number(),
  /** KYC not verified yet (pending or rejected). */
  unverified: z.number(),
  /** Subscribers with a static IP. */
  staticIps: z.number(),
  /** By connection type. */
  connections: z.object({ pppoe: z.number(), hotspot: z.number(), static: z.number() }),
  /** What renewing each group on its current plan would bring in (plan prices, GST as priced). */
  renewPaise: z.object({
    today: z.number(),
    tomorrow: z.number(),
    next7d: z.number(),
    expiredThisMonth: z.number(),
  }),
});
type SubscriberSummary = z.output<typeof summaryView>;
/** Only this reseller's branch (it and every reseller below it). */
const summaryQuery = z.object({ resellerId: hexId.optional() });

const DAY_MS = 86_400_000;
const IST_MS = 330 * 60_000;
/** IST midnights around now, as UTC instants: start of today, tomorrow, the day after, and of this month. */
function istBounds(now: Date) {
  const ist = new Date(now.getTime() + IST_MS);
  const today = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_MS;
  const month = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_MS;
  return {
    tomorrow: new Date(today + DAY_MS),
    dayAfter: new Date(today + 2 * DAY_MS),
    monthStart: new Date(month),
  };
}
const SUMMARY_TTL_MS = 60_000;

const expiringQuery = z.object({
  /** Prepaid customers whose validity ends within this many days from now. */
  days: z.coerce.number().int().min(1).max(60).default(7),
  /** IST-day window instead of `days`: later today, tomorrow, or the next 7 days. */
  window: z.enum(['today', 'tomorrow', '7d']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

/** Saved, with something to know (e.g. a static IP inside a private pool). */
const withWarning = <T extends object>(v: T, warning: string | null) =>
  warning ? { ...v, warnings: [warning] } : v;

export const subscriberView = z.object({
  id: z.string(),
  customerNo: z.string(),
  username: z.string(),
  name: z.string(),
  phone: z.string(),
  altPhone: z.string().nullable(),
  email: z.string().nullable(),
  address: z.record(z.string(), z.unknown()),
  gstin: z.string().nullable(),
  billingType: z.enum(['prepaid', 'postpaid']),
  connectionType,
  planId: z.string().nullable(),
  expiresAt: z.string().nullable(),
  activatedAt: z.string().nullable(),
  status: z.enum(LIVE_SUBSCRIBER_STATUSES),
  suspendReason: z.string().nullable(),
  /** set: by staff or import; pending: learned at the next login (password learning); learned: it was. */
  passwordState: z.enum(['set', 'pending', 'learned']),
  radiusState: z.enum(['blocked', 'expired', 'fup', 'active']),
  network: z.object({
    staticIp: z.string().nullable(),
    /** Fixed public IP: the router it is routed to (only that router logs them in); null for a hand-typed IP. */
    fixedNasId: z.string().nullable(),
    macLock: z.string().nullable(),
    /** Reset MAC ID: waiting to bind to the first device that logs in after this time (null: not waiting). */
    macBindPendingSince: z.string().nullable(),
    simUse: z.number().nullable(),
    popName: z.string().nullable(),
  }),
  fupActive: z.boolean(),
  /** Only on a save: things to know about what was saved (e.g. a static IP inside a private pool). */
  warnings: z.array(z.string()).optional(),
  kycStatus: z.string(),
  tags: z.array(z.string()),
  notes: z.string().nullable(),
  syncStatus: z.enum(['synced', 'pending', 'error']),
  reseller: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
  /** Router of the latest session (last 45 days), null when none; list and single reads only. */
  nas: z.object({ ip: z.string(), name: z.string().nullable(), online: z.boolean() }).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Present only in the response that created the subscriber with a generated password. */
  pppoePassword: z.string().optional(),
});

type ResellerRefs = ReadonlyMap<string, Pick<ResellerDoc, '_id' | 'code' | 'name'>>;

const toView = (
  s: SubscriberDoc,
  refs: ResellerRefs,
  revealed?: string,
): z.output<typeof subscriberView> => ({
  id: s._id.toHexString(),
  customerNo: s.customerNo,
  username: s.username ?? s.deletedUsername ?? '',
  name: s.name,
  phone: s.phone,
  altPhone: s.altPhone ?? null,
  email: s.email ?? null,
  address: s.address,
  gstin: s.gstin ?? null,
  billingType: s.billingType,
  connectionType: connectionTypeOf(s),
  planId: s.planId?.toHexString() ?? null,
  expiresAt: s.expiresAt?.toISOString() ?? null,
  activatedAt: s.activatedAt?.toISOString() ?? null,
  status: s.status === 'deleted' ? 'disabled' : s.status,
  suspendReason: s.suspendReason ?? null,
  passwordState: s.passwordState ?? 'set',
  radiusState: radiusState(s),
  network: {
    staticIp: s.network.staticIp ?? null,
    fixedNasId: s.network.fixedNasId?.toHexString() ?? null,
    macLock: s.network.macLock ?? null,
    macBindPendingSince: s.network.macBindPending?.since.toISOString() ?? null,
    simUse: s.network.simUse ?? null,
    popName: s.network.popName ?? null,
  },
  fupActive: s.fup?.active === true,
  kycStatus: s.kyc.status,
  tags: s.tags,
  notes: s.notes ?? null,
  syncStatus: s.syncStatus,
  reseller: refOf(s, refs),
  createdAt: s.createdAt.toISOString(),
  updatedAt: s.updatedAt.toISOString(),
  ...(revealed ? { pppoePassword: revealed } : {}),
});

function refOf(s: SubscriberDoc, refs: ResellerRefs) {
  const r = s.resellerId ? refs.get(s.resellerId.toHexString()) : undefined;
  return r ? { id: r._id.toHexString(), code: r.code, name: r.name } : null;
}

export const coaLogView = z.object({
  type: z.enum(['coa', 'disconnect']),
  result: z.string(),
  reason: z.string(),
  nasIp: z.string(),
  errorCause: z.number().nullable(),
  latencyMs: z.number().nullable(),
  at: z.string(),
});

/** Validated create input → the shared writer's input (also used by the Excel import). */
export function toNewSubscriber(
  b: z.output<typeof createBody>,
  /** undefined: a pending password (password learning, Excel import only). */
  password: string | undefined,
  tenantStateCode: string | undefined,
): NewSubscriber {
  const net = compact(b.network ?? {});
  return {
    username: b.username,
    ...(password !== undefined ? { pppoePassword: password } : {}),
    name: b.name,
    phone: b.phone,
    altPhone: b.altPhone,
    email: b.email,
    address: { ...compact(b.address), stateCode: b.address.stateCode ?? tenantStateCode ?? '00' },
    gstin: b.gstin,
    billingType: b.billingType,
    connectionType: b.connectionType,
    planId: b.planId,
    expiresAt: b.expiresAt,
    network: Object.fromEntries(
      Object.entries(net).filter(([, v]) => v !== null),
    ) as SubscriberDoc['network'],
    tags: b.tags,
    notes: b.notes,
  };
}

const PW_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const newPassword = () =>
  Array.from({ length: 10 }, () => PW_ALPHABET[randomInt(PW_ALPHABET.length)]).join('');
const pwAad = pppoeAad;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function duplicate(e: unknown): never {
  const key = Object.keys((e as { keyPattern?: object }).keyPattern ?? {});
  if (key.includes('username')) throw conflict('This username is already used');
  if (key.includes('network.staticIp'))
    throw conflict('This static IP is already given to another subscriber');
  if (key.includes('network.macLock'))
    throw conflict('This MAC address is already used by another static IP subscriber');
  throw e;
}

const refuse = (path: string, message: string) =>
  new AppError(403, 'FORBIDDEN', message, { issues: [{ in: 'body', path, message }] });
const NO_POSTPAID =
  'You cannot make a customer postpaid; your customers are prepaid and get days from a recharge';

@Injectable()
export class SubscribersService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(ResellersService) private readonly resellers: ResellersService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(FixedIpRouter) private readonly fixedRouter: FixedIpRouter,
  ) {}

  /** Owning resellers of these subscribers in one query. */
  private async refs(ctx: AuthContext, docs: SubscriberDoc[]): Promise<ResellerRefs> {
    const ids = [...new Set(docs.flatMap((d) => (d.resellerId ? [d.resellerId.toHexString()] : [])))];
    if (!ids.length) return new Map();
    const rows = await new ScopedDb(this.mongo.db, ctx.scope)
      .collection<ResellerDoc>('resellers')
      .find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: { code: 1, name: 1 } })
      .toArray();
    return new Map(rows.map((r) => [r._id.toHexString(), r]));
  }

  private view = async (ctx: AuthContext, s: SubscriberDoc, revealed?: string) =>
    toView(s, await this.refs(ctx, [s]), revealed);

  /** Owner and ancestors for a subscriber placed under `resellerId` (undefined = the caller's own reseller). */
  private async owner(ctx: AuthContext, resellerId: ObjectId | null | undefined) {
    const self = ctx.scope.kind === 'branch' ? ctx.scope.resellerId : null;
    const id = resellerId === undefined ? self : resellerId;
    if (!id) {
      if (self) throw forbidden('A reseller cannot make a direct ISP customer');
      return { resellerId: null, ancestors: [] as ObjectId[] };
    }
    const r = await this.resellers.assertOpenParent(ctx, id);
    return { resellerId: r._id, ancestors: [...r.ancestors, r._id] };
  }

  private col(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope).collection<SubscriberDoc>('subscribers');
  }

  async find(ctx: AuthContext, id: ObjectId) {
    const s = await this.col(ctx).findOne({ _id: id, status: { $ne: 'deleted' } });
    if (!s) throw notFound('Subscriber');
    return s;
  }

  private async assertPlan(
    ctx: AuthContext,
    planId: ObjectId,
    billingType: SubscriberDoc['billingType'],
    ancestors: readonly ObjectId[],
    checkAssigned = true,
  ) {
    const p = await new ScopedDb(this.mongo.db, ctx.scope)
      .collection<PlanDoc>('plans')
      .findOne({ _id: planId });
    if (!p) throw new AppError(400, 'VALIDATION_FAILED', 'Unknown plan');
    if (!planSellableIn(p, ancestors)) throw new AppError(400, 'VALIDATION_FAILED', NOT_SELLABLE);
    if (checkAssigned && !(await isPlanAssigned(this.mongo.db, p, ancestors)))
      throw new AppError(400, 'VALIDATION_FAILED', NOT_ASSIGNED);
    if (p.status !== 'active') throw new AppError(400, 'VALIDATION_FAILED', 'This plan is archived');
    if (!p.billingTypes.includes(billingType)) {
      throw new AppError(400, 'VALIDATION_FAILED', `This plan is not offered for ${billingType} customers`);
    }
  }

  async list(ctx: AuthContext, q: z.output<typeof listQuery>) {
    const docs = await this.listDocs(ctx, q);
    const page = docs.slice(0, q.limit);
    const [refs, nas] = await Promise.all([this.refs(ctx, page), this.lastNas(page)]);
    return pageOf(docs, q.limit, (d) => ({
      ...toView(d, refs),
      nas: (d.username && nas.get(`${d.tenantId.toHexString()}:${d.username.toLowerCase()}`)) || null,
    }));
  }

  /** One page of the GET /subscribers search (limit + 1 docs, newest first); also the integration search. */
  async listDocs(ctx: AuthContext, q: z.output<typeof listQuery>) {
    const now = new Date();
    const f: Filter<SubscriberDoc> = { status: { $ne: 'deleted' } };
    // Active and Expired don't overlap: an active customer whose validity has run out is Expired.
    if (q.status === 'expired') Object.assign(f, { status: 'active', expiresAt: { $lte: now } });
    else if (q.status === 'active')
      Object.assign(f, { status: 'active', $or: [{ expiresAt: { $gt: now } }, { expiresAt: null }] });
    else if (q.status) f.status = q.status;
    if (q.expiry) {
      const b = istBounds(now);
      f.status = 'active';
      f.expiresAt =
        q.expiry === 'today'
          ? { $gt: now, $lt: b.tomorrow }
          : q.expiry === 'tomorrow'
            ? { $gte: b.tomorrow, $lt: b.dayAfter }
            : q.expiry === '7d'
              ? { $gt: now, $lte: new Date(now.getTime() + 7 * DAY_MS) }
              : { $gte: b.monthStart, $lte: now };
    }
    if (q.kyc === 'unverified') f['kyc.status'] = { $ne: 'verified' };
    else if (q.kyc === 'verified') f['kyc.status'] = 'verified';
    if (q.staticIp === 'yes') f['network.staticIp'] = { $type: 'string', $ne: '' };
    if (q.connectionType === 'pppoe') f.connectionType = { $nin: ['hotspot', 'static'] };
    else if (q.connectionType) f.connectionType = q.connectionType;
    if (q.planId) f.planId = new ObjectId(q.planId);
    if (q.resellerId === 'none') f.resellerId = null;
    else if (q.resellerId) f.resellerId = new ObjectId(q.resellerId);
    if (q.under) f.ancestors = new ObjectId(q.under);
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    if (q.q) {
      const term = q.q.toLowerCase().replace(/^\+?91(?=\d{10}$)/, '');
      f.search = { $regex: `^${escapeRegex(term)}` };
    }
    return this.col(ctx)
      .find(f, { sort: { _id: -1 }, limit: q.limit + 1 })
      .toArray();
  }

  /** Latest router per subscriber, one batched query per ISP on the page. */
  private async lastNas(docs: SubscriberDoc[]): Promise<Map<string, LastNas>> {
    const byTenant = new Map<string, { id: ObjectId; names: string[] }>();
    for (const d of docs) {
      if (!d.username) continue;
      const k = d.tenantId.toHexString();
      const e = byTenant.get(k) ?? { id: d.tenantId, names: [] };
      e.names.push(d.username);
      byTenant.set(k, e);
    }
    const out = new Map<string, LastNas>();
    const maps = await Promise.all(
      [...byTenant.values()].map(
        async (t) => [t.id.toHexString(), await this.sessions.lastNas(t.id, t.names)] as const,
      ),
    );
    for (const [tid, m] of maps)
      for (const [u, v] of m) out.set(`${tid}:${u}`, { ip: v.ip, name: v.name, online: v.online });
    return out;
  }

  private readonly summaryCache = new Map<string, { at: number; v: SubscriberSummary }>();

  /**
   * Status and renewal counts for the dashboard: one grouped aggregate (per plan, so renewal value
   * comes from plan prices), scoped like the list, cached per scope for a minute.
   */
  async summary(ctx: AuthContext, resellerId?: ObjectId): Promise<SubscriberSummary> {
    const s = ctx.scope;
    const key =
      (s.kind === 'branch'
        ? `b:${s.tenantId.toHexString()}:${s.resellerId.toHexString()}`
        : s.kind === 'tenant'
          ? `t:${s.tenantId.toHexString()}`
          : 'all') + (resellerId ? `:r:${resellerId.toHexString()}` : '');
    const hit = this.summaryCache.get(key);
    if (hit && Date.now() - hit.at < SUMMARY_TTL_MS) return hit.v;

    const now = new Date();
    const b = istBounds(now);
    const in7 = new Date(now.getTime() + 7 * DAY_MS);
    const isActive = { $eq: ['$status', 'active'] };
    const hasExpiry = { $eq: [{ $type: '$expiresAt' }, 'date'] };
    const when = (...conds: unknown[]) => ({ $sum: { $cond: [{ $and: conds }, 1, 0] } });
    const rows = await this.col(ctx)
      .aggregate<{
        _id: ObjectId | null;
        total: number;
        activeAll: number;
        inactive: number;
        new: number;
        pendingPw: number;
        learnedPw: number;
        suspended: number;
        disabled: number;
        terminated: number;
        expired: number;
        expMonth: number;
        today: number;
        tomorrow: number;
        d7: number;
        unverified: number;
        staticIps: number;
        hotspot: number;
        staticConn: number;
      }>([
        // One reseller's branch (its customers carry it in `ancestors`); still within the caller's scope.
        { $match: { status: { $ne: 'deleted' }, ...(resellerId ? { ancestors: resellerId } : {}) } },
        {
          $group: {
            _id: '$planId',
            total: { $sum: 1 },
            activeAll: when(isActive),
            inactive: when({ $eq: ['$status', 'inactive'] }),
            new: when({ $eq: ['$status', 'new'] }),
            pendingPw: when({ $eq: ['$passwordState', 'pending'] }),
            learnedPw: when({ $eq: ['$passwordState', 'learned'] }),
            suspended: when({ $eq: ['$status', 'suspended'] }),
            disabled: when({ $eq: ['$status', 'disabled'] }),
            terminated: when({ $eq: ['$status', 'terminated'] }),
            expired: when(isActive, hasExpiry, { $lte: ['$expiresAt', now] }),
            expMonth: when(
              isActive,
              hasExpiry,
              { $gte: ['$expiresAt', b.monthStart] },
              { $lte: ['$expiresAt', now] },
            ),
            today: when(
              isActive,
              hasExpiry,
              { $gt: ['$expiresAt', now] },
              { $lt: ['$expiresAt', b.tomorrow] },
            ),
            tomorrow: when(
              isActive,
              hasExpiry,
              { $gte: ['$expiresAt', b.tomorrow] },
              { $lt: ['$expiresAt', b.dayAfter] },
            ),
            d7: when(isActive, hasExpiry, { $gt: ['$expiresAt', now] }, { $lte: ['$expiresAt', in7] }),
            unverified: when({ $ne: ['$kyc.status', 'verified'] }),
            staticIps: when(
              { $eq: [{ $type: '$network.staticIp' }, 'string'] },
              { $ne: ['$network.staticIp', ''] },
            ),
            hotspot: when({ $eq: ['$connectionType', 'hotspot'] }),
            staticConn: when({ $eq: ['$connectionType', 'static'] }),
          },
        },
      ])
      .toArray();

    const planIds = rows.map((r) => r._id).filter((id): id is ObjectId => id instanceof ObjectId);
    const prices = new Map(
      (
        await this.mongo.db
          .collection<PlanDoc>('plans')
          .find({ _id: { $in: planIds } }, { projection: { pricePaise: 1 } })
          .toArray()
      ).map((p) => [p._id.toHexString(), p.pricePaise]),
    );
    const sum = (k: keyof (typeof rows)[number]) => rows.reduce((n, r) => n + (r[k] as number), 0);
    const value = (k: 'today' | 'tomorrow' | 'd7' | 'expMonth') =>
      rows.reduce((n, r) => n + r[k] * (r._id ? (prices.get(r._id.toHexString()) ?? 0) : 0), 0);
    const v: SubscriberSummary = {
      asOf: now.toISOString(),
      total: sum('total'),
      active: sum('activeAll') - sum('expired'),
      inactive: sum('inactive'),
      new: sum('new'),
      suspended: sum('suspended'),
      disabled: sum('disabled'),
      terminated: sum('terminated'),
      pendingPasswords: sum('pendingPw'),
      learnedPasswords: sum('learnedPw'),
      expired: sum('expired'),
      expiredThisMonth: sum('expMonth'),
      expiringToday: sum('today'),
      expiringTomorrow: sum('tomorrow'),
      expiring7d: sum('d7'),
      unverified: sum('unverified'),
      staticIps: sum('staticIps'),
      connections: {
        pppoe: sum('total') - sum('hotspot') - sum('staticConn'),
        hotspot: sum('hotspot'),
        static: sum('staticConn'),
      },
      renewPaise: {
        today: value('today'),
        tomorrow: value('tomorrow'),
        next7d: value('d7'),
        expiredThisMonth: value('expMonth'),
      },
    };
    if (this.summaryCache.size > 1000) this.summaryCache.clear();
    this.summaryCache.set(key, { at: Date.now(), v });
    return v;
  }

  /** Active prepaid customers whose validity runs out soon, soonest first, with the total. */
  async expiring(ctx: AuthContext, q: z.output<typeof expiringQuery>) {
    const now = new Date();
    const f: Filter<SubscriberDoc> = {
      status: 'active',
      billingType: 'prepaid',
      expiresAt: { $gt: now, $lte: new Date(now.getTime() + q.days * 86_400_000) },
    };
    if (q.window) {
      const b = istBounds(now);
      f.expiresAt =
        q.window === 'today'
          ? { $gt: now, $lt: b.tomorrow }
          : q.window === 'tomorrow'
            ? { $gte: b.tomorrow, $lt: b.dayAfter }
            : { $gt: now, $lte: new Date(now.getTime() + 7 * DAY_MS) };
    }
    const [docs, total] = await Promise.all([
      this.col(ctx)
        .find(f, { sort: { expiresAt: 1, _id: 1 }, limit: q.limit })
        .toArray(),
      this.col(ctx).countDocuments(f),
    ]);
    const refs = await this.refs(ctx, docs);
    return { total, items: docs.map((d) => toView(d, refs)) };
  }

  async get(ctx: AuthContext, id: ObjectId) {
    const s = await this.find(ctx, id);
    const [view, nas] = await Promise.all([this.view(ctx, s), this.lastNas([s])]);
    return { ...view, nas: [...nas.values()][0] ?? null };
  }

  /** A static IP typed by hand (checked only when it is set or changed): 400 when refused, else the warning or null. */
  private async staticIpCheck(
    ctx: AuthContext,
    tenantId: ObjectId,
    ip: string,
    who: { username?: string | undefined; planId?: ObjectId | undefined } = {},
  ): Promise<string | null> {
    const plan = who.planId
      ? await this.mongo.db
          .collection<PlanDoc>('plans')
          .findOne({ _id: who.planId }, { projection: { addressType: 1 } })
      : null;
    const check = await staticIpCheck(this.mongo.db, this.sessions, ctx, tenantId, [ip]);
    const { refuse, warn } = check(ip, {
      username: who.username,
      fixedPlan: plan?.addressType === 'public_fixed',
    });
    if (refuse)
      throw new AppError(400, 'VALIDATION_FAILED', refuse, {
        issues: [{ in: 'body', path: 'network.staticIp', message: refuse }],
      });
    return warn ?? null;
  }

  async create(ctx: AuthContext, b: z.output<typeof createBody>) {
    if (!ctx.tenantId)
      throw new AppError(400, 'VALIDATION_FAILED', 'Subscribers belong to an ISP; sign in as its staff');
    // Below level 1 only a recharge gives days, so the customer starts expired.
    if (belowLevel1(ctx)) {
      if (b.billingType === 'postpaid') throw refuse('billingType', NO_POSTPAID);
      if (b.expiresAt)
        throw refuse('expiresAt', 'You cannot set an expiry date; the customer gets days from a recharge');
      if (b.planId) b = { ...b, expiresAt: new Date() };
    }
    const owner = await this.owner(ctx, b.resellerId);
    if (b.planId) await this.assertPlan(ctx, b.planId, b.billingType, owner.ancestors);
    const warning = b.network?.staticIp
      ? await this.staticIpCheck(ctx, ctx.tenantId, b.network.staticIp)
      : null;
    // Public fixed plan: the next free address of the chosen router, taken in the same transaction as the insert.
    let fixedOn: NasDeviceDoc | null = null;
    const plan = b.planId
      ? await this.mongo.db
          .collection<PlanDoc>('plans')
          .findOne({ _id: b.planId }, { projection: { addressType: 1 } })
      : null;
    if (b.routerId) await assertAdvancedAddressing(this.mongo.db, ctx.tenantId);
    if (plan?.addressType === 'public_fixed') {
      if (!b.routerId) throw conflict(FIXED_NEEDS_ROUTER);
      if (b.network?.staticIp)
        throw conflict('A Public fixed plan gets its address from the router; leave the static IP empty');
      fixedOn = await this.fixedRouter.managed(ctx, b.routerId);
    }
    const tenant = await this.mongo.db
      .collection<TenantDoc>('tenants')
      .findOne({ _id: ctx.tenantId }, { projection: { stateCode: 1 } });
    const plain = b.pppoePassword ?? newPassword();
    try {
      const doc = await insertSubscriber(
        this.mongo.client,
        this.mongo.db,
        this.crypto,
        {
          tenantId: ctx.tenantId,
          actor: ctx.userId.toHexString(),
          ...owner,
          ...(fixedOn ? { fixedNasId: fixedOn._id } : {}),
        },
        toNewSubscriber(b, plain, tenant?.stateCode),
      );
      noteChange({ after: doc, entityId: doc._id });
      return withWarning(await this.view(ctx, doc, b.pppoePassword ? undefined : plain), warning);
    } catch (e) {
      if (e instanceof NoFreeFixedIp)
        throw conflict(`No free address in the fixed pools of router ${fixedOn?.name}. Nothing was changed.`);
      if ((e as { code?: number }).code === 11000) duplicate(e);
      throw e;
    }
  }

  /** Applies a change in one transaction with its outbox row and the CoA it implies. */
  private async apply(
    ctx: AuthContext,
    cur: SubscriberDoc,
    set: Record<string, unknown>,
    unset: Record<string, ''>,
    forceCoa?: OutboxDoc['coa'],
  ) {
    set.updatedAt = new Date();
    set.updatedBy = ctx.userId.toHexString();
    set.syncStatus = 'pending';
    try {
      return await this.outbox.tx(async (session) => {
        const u = await this.col(ctx).findOneAndUpdate(
          { _id: cur._id, version: cur.version },
          { $set: set, $inc: { version: 1 }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
          { returnDocument: 'after', session },
        );
        if (!u) throw conflict('The subscriber was changed at the same time. Reload and try again.');
        noteChange({ before: cur, after: u, entityId: u._id });
        await this.outbox.enqueue(session, u.tenantId, 'subscriber', u._id, forceCoa ?? coaFor(cur, u));
        return u;
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) duplicate(e);
      throw e;
    }
  }

  /**
   * The expiry date by hand: never below level 1 (only a recharge moves it there); ISP staff and level 1 may extend
   * it. Ending service early (a sooner date, or no plan) needs `subscribers.cancel_plan`. The same date sent back is
   * no change.
   */
  private assertExpiryChange(ctx: AuthContext, cur: SubscriberDoc, b: z.output<typeof updateBody>) {
    // No date = no end, as RADIUS reads it.
    const end = (d: Date | null | undefined) => d?.getTime() ?? Infinity;
    const dateChanged = b.expiresAt !== undefined && end(b.expiresAt) !== end(cur.expiresAt);
    if (dateChanged && belowLevel1(ctx))
      throw refuse('expiresAt', 'You cannot change the expiry date by hand; a recharge extends it');
    if (!cur.planId || ctx.permissions.has('subscribers.cancel_plan')) return;
    if (dateChanged && end(b.expiresAt) < end(cur.expiresAt))
      throw refuse('expiresAt', 'Shortening the expiry date needs the “Cancel plan” permission');
    if (b.planId === null) throw refuse('planId', 'Removing the plan needs the “Cancel plan” permission');
  }

  async update(ctx: AuthContext, id: ObjectId, b: z.output<typeof updateBody>) {
    const cur = await this.find(ctx, id);
    this.assertExpiryChange(ctx, cur, b);
    const billingType = b.billingType ?? cur.billingType;
    const toPostpaid = billingType === 'postpaid' && cur.billingType !== 'postpaid';
    if (toPostpaid && belowLevel1(ctx)) throw refuse('billingType', NO_POSTPAID);
    // Below level 1: another plan for days already paid for (also after removing the plan) is only sold in a recharge.
    const running = cur.billingType === 'prepaid' && !!cur.expiresAt && cur.expiresAt > new Date();
    if (belowLevel1(ctx) && running && b.planId && String(b.planId) !== String(cur.planId))
      throw refuse('planId', 'Choose the new plan in a recharge.');
    const planId = b.planId === null ? undefined : (b.planId ?? cur.planId);
    const moving = b.resellerId !== undefined && String(b.resellerId) !== String(cur.resellerId);
    const newOwner = moving ? await this.owner(ctx, b.resellerId) : null;
    if (planId && (b.planId || b.billingType || moving))
      await this.assertPlan(
        ctx,
        planId,
        billingType,
        newOwner?.ancestors ?? cur.ancestors,
        moving || String(planId) !== String(cur.planId),
      );

    const set: Record<string, unknown> = {};
    const unset: Record<string, ''> = {};
    for (const k of [
      'name',
      'phone',
      'billingType',
      'planId',
      'expiresAt',
      'altPhone',
      'email',
      'gstin',
      'notes',
    ] as const) {
      if (b[k] === null) unset[k] = '';
      else if (b[k] !== undefined) set[k] = b[k];
    }
    // Below level 1 only a recharge gives days: a first plan, or leaving postpaid, without a date starts expired.
    const starts = (b.planId && !cur.planId) || cur.billingType === 'postpaid';
    if (belowLevel1(ctx) && billingType === 'prepaid' && !cur.expiresAt && starts) {
      set.expiresAt = new Date();
      delete unset.expiresAt;
    }
    if (b.address)
      set.address = { ...compact(b.address), stateCode: b.address.stateCode ?? cur.address.stateCode };
    if (b.tags) set.tags = [...new Set(b.tags)];
    if (b.network) {
      for (const [k, v] of Object.entries(b.network)) {
        if (v === null) unset[`network.${k}`] = '';
        else if (v !== undefined) set[`network.${k}`] = v;
      }
    }
    if (b.connectionType) set.connectionType = b.connectionType;
    // A plan activates a `new` (imported, not yet activated) subscriber.
    if (cur.status === 'new' && b.planId) set.status = 'active';
    // Adding, editing or deleting the MAC (or making it the static IP login) ends a pending Reset MAC ID bind.
    if (cur.network.macBindPending && (b.network?.macLock !== undefined || b.connectionType === 'static'))
      unset['network.macBindPending'] = '';
    const pick = (k: 'staticIp' | 'macLock') =>
      b.network?.[k] === null ? undefined : (b.network?.[k] ?? cur.network[k]);
    const problem = connectionProblem(b.connectionType ?? connectionTypeOf(cur), {
      staticIp: pick('staticIp'),
      macLock: pick('macLock'),
    });
    if (problem) throw new AppError(400, 'VALIDATION_FAILED', problem);
    if (b.pppoePassword) {
      set.pppoePassword = this.crypto.encrypt(b.pppoePassword, pwAad(id));
      // A password set by staff ends password learning (the bulk change does the same: endPasswordLearning).
      const end = endPasswordLearning(cur);
      if (end) {
        Object.assign(set, end.set);
        Object.assign(unset, end.unset);
      }
    }
    if (moving) {
      if (b.resellerId === null && ctx.scope.kind === 'branch') {
        throw forbidden('A reseller cannot make a direct ISP customer');
      }
      Object.assign(set, newOwner);
    }
    // Static IP: checked only when it is set or changed, so other edits never fail on an old one.
    const ipChanged =
      b.network?.staticIp !== undefined && (b.network.staticIp ?? undefined) !== cur.network.staticIp;
    // Fixed public IP: changed only from the Fixed IP card; released on a move or a plan of another kind.
    const fixed = releaseFixedIp(cur);
    if (fixed && ipChanged)
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'This is a fixed IP: change or release it in the Fixed IP card',
        {
          issues: [{ in: 'body', path: 'network.staticIp', message: 'Change it in the Fixed IP card' }],
        },
      );
    const warning =
      !fixed && ipChanged && b.network?.staticIp
        ? await this.staticIpCheck(ctx, cur.tenantId, b.network.staticIp, { username: cur.username, planId })
        : null;
    const planChanged = b.planId !== undefined && String(b.planId) !== String(cur.planId);
    const [prev, next] = planChanged
      ? await Promise.all(
          [cur.planId, b.planId].map((pid) =>
            pid
              ? this.mongo.db
                  .collection<PlanDoc>('plans')
                  .findOne({ _id: pid }, { projection: { addressType: 1, ipPool: 1 } })
              : null,
          ),
        )
      : [null, null];
    if (fixed && (moving || (planChanged && next?.addressType !== 'public_fixed')))
      Object.assign(unset, fixed);
    // Onto a Public fixed plan: the next free address of the router they last logged in through (or refused).
    if (next?.addressType === 'public_fixed' && !fixed && !moving) {
      if (cur.network.staticIp)
        throw conflict(
          'The subscriber has a static IP typed by hand; remove it before moving to a Public fixed plan',
        );
      const nasId = await this.fixedRouter.forSubscriber(ctx, cur);
      const c = await firstFreeFixedIp(this.mongo.db, cur.tenantId, nasId);
      if (!c) throw conflict('No free address in that router’s fixed pools. Nothing was changed.');
      Object.assign(set, fixedIpFields(c.ip, c.pool));
    }
    // Another kind of address (type or pool name) needs a new address: disconnect instead of a speed CoA.
    const kindChanged = !!prev && !!next && addressKind(prev) !== addressKind(next);
    if (b.name || b.phone || b.altPhone !== undefined) {
      set.search = searchTokens({
        name: b.name ?? cur.name,
        username: cur.username,
        phone: b.phone ?? cur.phone,
        altPhone: b.altPhone === null ? undefined : (b.altPhone ?? cur.altPhone),
        customerNo: cur.customerNo,
      });
    }
    return withWarning(
      await this.view(
        ctx,
        await this.apply(
          ctx,
          cur,
          set,
          unset,
          kindChanged ? { action: 'disconnect', reason: 'plan_change' } : undefined,
        ),
      ),
      warning,
    );
  }

  /**
   * Many PPPoE password changes at once (Excel): the shared writer (changePasswords) does exactly what update()
   * does for one: same encryption, password learning ended, RADIUS sync, audit without the value, one transaction.
   */
  async setPasswords(
    ctx: AuthContext,
    items: { cur: SubscriberDoc; password: string }[],
    audit?: { change: string; fileName: string; ip?: string; requestId?: string; userAgent?: string },
  ) {
    if (!ctx.tenantId || !items.length) return;
    try {
      await changePasswords(this.mongo.client, this.mongo.db, this.crypto, {
        tenantId: ctx.tenantId,
        actor: actorOf(ctx),
        items,
        ...(audit ? { audit } : {}),
      });
    } catch (e) {
      if (e instanceof PasswordChangeConflict)
        throw conflict('Some subscribers were changed at the same time. Nothing was changed; try again.');
      throw e;
    }
  }

  async setStatus(
    ctx: AuthContext,
    id: ObjectId,
    status: 'active' | 'suspended' | 'terminated',
    reason?: string,
  ) {
    const cur = await this.find(ctx, id);
    if (cur.status === status) return this.view(ctx, cur);
    // A new (imported) subscriber is activated by a plan: Activate alone needs one assigned first.
    if (status === 'active' && cur.status === 'new' && !cur.planId)
      throw conflict('This new subscriber has no plan yet. Assign a plan or recharge to activate it.');
    if (status === 'active' && cur.status === 'terminated' && !cur.planId)
      throw conflict('This terminated subscriber has no plan. Assign a plan, then activate it.');
    // Suspended may be recharged, terminated may not: suspending must not lift that.
    if (status === 'suspended' && cur.status === 'terminated')
      throw conflict('This subscriber is terminated and cannot log in. Activate it first.');
    const set: Record<string, unknown> = { status };
    const unset: Record<string, ''> = {};
    if (status === 'suspended') set.suspendReason = reason ?? 'manual';
    else unset.suspendReason = '';
    // The fixed public IP (given or still waited for) goes back to the pool; staff assign a new one on return.
    if (status === 'terminated') Object.assign(unset, releaseFixedIp(cur), { 'network.fixedIpPending': '' });
    return this.view(ctx, await this.apply(ctx, cur, set, unset));
  }

  /** Ends a running prepaid period now; RADIUS then treats the customer as expired. No money moves. */
  async cancelPlan(ctx: AuthContext, id: ObjectId, reason: string) {
    const cur = await this.find(ctx, id);
    const now = new Date();
    if (cur.status === 'terminated')
      throw conflict('This customer is terminated, so there is no plan to cancel.');
    if (cur.billingType !== 'prepaid')
      throw conflict('This customer is postpaid; only a prepaid plan can be cancelled.');
    if (!cur.planId || (cur.expiresAt && cur.expiresAt <= now))
      throw conflict('This customer has no running plan to cancel.');
    const u = await this.apply(ctx, cur, { expiresAt: now }, {});
    noteChange({ before: cur, after: { ...u, reason }, entityId: id });
    return this.view(ctx, u);
  }

  async remove(ctx: AuthContext, id: ObjectId) {
    const cur = await this.find(ctx, id);
    const after = await removeSubscriber(this.mongo, cur, ctx.userId.toHexString());
    if (!after) throw conflict('The subscriber was changed at the same time. Reload and try again.');
    noteChange({ before: cur, after, entityId: id });
  }

  /**
   * Reset MAC ID: clears the saved MAC binding (the account and everything else stay) and binds to the first device
   * that logs in afterwards. A live session from the old binding is disconnected so the customer logs in again.
   * Not for static IP, where the MAC is the login itself (edit it instead).
   */
  async resetMac(ctx: AuthContext, id: ObjectId) {
    const cur = await this.find(ctx, id);
    if (connectionTypeOf(cur) === 'static')
      throw new AppError(
        409,
        'CONFLICT',
        'Static IP customers log in by their router MAC: edit the MAC instead of resetting it.',
      );
    return this.view(
      ctx,
      await this.apply(
        ctx,
        cur,
        { 'network.macBindPending': { since: new Date(), by: ctx.userId.toHexString() } },
        cur.network.macLock ? { 'network.macLock': '' } : {},
      ),
    );
  }

  async kick(ctx: AuthContext, id: ObjectId) {
    const cur = await this.find(ctx, id);
    await this.outbox.tx((session) =>
      this.outbox.enqueue(session, cur.tenantId, 'subscriber', cur._id, {
        action: 'disconnect',
        reason: 'kick',
      }),
    );
  }

  async revealPassword(ctx: AuthContext, id: ObjectId) {
    const s = await this.find(ctx, id);
    if (!s.pppoePassword) throw conflict('No password yet: it is learned at the first login, or set one.');
    noteChange({ after: { username: s.username }, entityId: id });
    return { pppoePassword: this.crypto.decrypt(s.pppoePassword, pwAad(s._id)) };
  }

  async coaLog(ctx: AuthContext, id: ObjectId) {
    const s = await this.find(ctx, id);
    const rows = await this.mongo.db
      .collection<CoaLogDoc>('coa_log')
      .find({ tenantId: s.tenantId, subscriberId: s._id }, { sort: { createdAt: -1 }, limit: 50 })
      .toArray();
    return rows.map((r) => ({
      type: r.type,
      result: r.result,
      reason: r.trigger.type,
      nasIp: r.nasIp,
      errorCause: r.errorCause ?? null,
      latencyMs: r.latencyMs ?? null,
      at: r.createdAt.toISOString(),
    }));
  }
}

type Id = { id: ObjectId };

@Controller('subscribers')
export class SubscribersController {
  constructor(@Inject(SubscribersService) private readonly subs: SubscribersService) {}

  @Get()
  @Endpoint({
    summary: 'Find subscribers (name, username, phone or customer number prefix)',
    tags: ['subscribers'],
    permission: 'subscribers.read',
    query: listQuery,
    response: page(subscriberView),
  })
  list(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof listQuery>) {
    return this.subs.list(ctx, q);
  }

  @Get('summary')
  @Endpoint({
    summary: 'Status and renewal counts (IST days) with what renewing each group is worth; cached ~60 s',
    tags: ['subscribers'],
    permission: 'subscribers.read',
    query: summaryQuery,
    response: summaryView,
  })
  summary(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof summaryQuery>) {
    return this.subs.summary(ctx, q.resellerId ? new ObjectId(q.resellerId) : undefined);
  }

  @Get('expiring')
  @Endpoint({
    summary: 'Active prepaid subscribers whose validity ends within N days (default 7), soonest first',
    tags: ['subscribers'],
    permission: 'subscribers.read',
    query: expiringQuery,
    response: z.object({ total: z.number(), items: z.array(subscriberView) }),
  })
  expiring(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof expiringQuery>) {
    return this.subs.expiring(ctx, q);
  }

  @Post()
  @Endpoint({
    summary: 'Create a subscriber (PPPoE password returned once if generated)',
    tags: ['subscribers'],
    audit: 'subscriber.create',
    permission: 'subscribers.write',
    body: createBody,
    response: subscriberView,
  })
  create(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof createBody>) {
    return this.subs.create(ctx, b);
  }

  @Get(':id')
  @Endpoint({
    access: 'subscriber',
    summary: 'One subscriber',
    tags: ['subscribers'],
    permission: 'subscribers.read',
    params: idParams,
    response: subscriberView,
  })
  get(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.get(ctx, p.id);
  }

  @Patch(':id')
  @Endpoint({
    summary: 'Edit a subscriber; RADIUS and an online session follow (CoA or reconnect)',
    tags: ['subscribers'],
    audit: 'subscriber.update',
    permission: 'subscribers.write',
    params: idParams,
    body: updateBody,
    response: subscriberView,
  })
  update(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof updateBody>) {
    return this.subs.update(ctx, p.id, b);
  }

  @Post(':id/suspend')
  @HttpCode(200)
  @Endpoint({
    summary: 'Suspend (disconnects the session; logins are refused)',
    tags: ['subscribers'],
    audit: 'subscriber.suspend',
    permission: 'subscribers.write',
    params: idParams,
    body: z.object({ reason: z.string().trim().min(1).max(60).optional() }),
    response: subscriberView,
  })
  suspend(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: { reason?: string }) {
    return this.subs.setStatus(ctx, p.id, 'suspended', b.reason);
  }

  @Post(':id/activate')
  @HttpCode(200)
  @Endpoint({
    summary: 'Lift a suspension',
    tags: ['subscribers'],
    audit: 'subscriber.activate',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  activate(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.setStatus(ctx, p.id, 'active');
  }

  @Post(':id/terminate')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Terminate (disconnects the session, frees a fixed public IP; no login or recharge until activated)',
    tags: ['subscribers'],
    audit: 'subscriber.terminate',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  terminate(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.setStatus(ctx, p.id, 'terminated');
  }

  @Post(':id/cancel-plan')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Cancel the running prepaid plan: it expires now and the session is disconnected; no money is returned',
    tags: ['subscribers'],
    audit: 'subscriber.cancel_plan',
    permission: 'subscribers.cancel_plan',
    params: idParams,
    body: cancelPlanBody,
    response: subscriberView,
  })
  cancelPlan(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof cancelPlanBody>) {
    return this.subs.cancelPlan(ctx, p.id, b.reason);
  }

  @Delete(':id')
  @Endpoint({
    summary: 'Delete (disconnects; username and static IP become free; history kept)',
    tags: ['subscribers'],
    audit: 'subscriber.delete',
    permission: 'subscribers.delete',
    params: idParams,
    response: okResponse,
  })
  async remove(@Ctx() ctx: AuthContext, @Param() p: Id) {
    await this.subs.remove(ctx, p.id);
    return { ok: true as const };
  }

  @Post(':id/mac-reset')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Reset MAC ID: clear the MAC binding (the account stays) and bind to the next device that logs in. Delete is PATCH network.macLock = null',
    tags: ['subscribers'],
    audit: 'subscriber.mac_reset',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  resetMac(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.resetMac(ctx, p.id);
  }

  @Post(':id/kick')
  @HttpCode(200)
  @Endpoint({
    summary: 'Disconnect the live session',
    tags: ['subscribers'],
    audit: 'subscriber.kick',
    permission: 'subscribers.kick',
    params: idParams,
    response: okResponse,
  })
  async kick(@Ctx() ctx: AuthContext, @Param() p: Id) {
    await this.subs.kick(ctx, p.id);
    return { ok: true as const };
  }

  @Get(':id/password')
  @Endpoint({
    access: 'subscriber',
    summary: 'Show the PPPoE password',
    tags: ['subscribers'],
    audit: 'subscriber.password_reveal',
    permission: 'subscribers.password.reveal',
    params: idParams,
    response: z.object({ pppoePassword: z.string() }),
  })
  password(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.revealPassword(ctx, p.id);
  }

  @Get(':id/coa-log')
  @Endpoint({
    access: 'subscriber',
    summary: 'Recent CoA / disconnect results',
    tags: ['subscribers'],
    permission: 'subscribers.read',
    params: idParams,
    response: z.array(coaLogView),
  })
  coaLog(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.coaLog(ctx, p.id);
  }
}
