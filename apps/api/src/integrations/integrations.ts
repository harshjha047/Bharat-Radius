import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ObjectId, type Filter } from 'mongodb';
import type pg from 'pg';
import { z } from 'zod';
import {
  INTEGRATION_EVENT_TYPES,
  ScopedDb,
  customerProfiles,
  integrationClients,
  type IncidentDoc,
  type IntegrationEventDoc,
  type InvoiceDoc,
  type KycDocumentDoc,
  type MongoHandle,
  type NasDeviceDoc,
  type NasHealthDoc,
  type PaymentDoc,
  type PlanDoc,
  type RechargeDoc,
  type ResellerDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { AuditService, noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { RateLimiter } from '../auth/rate-limit.js';
import {
  InvoicesService,
  detailView as invoiceDetailView,
  invoiceView,
  listQuery as invoiceListQuery,
} from '../billing/invoices.js';
import {
  PAYMENT_LINK_TTL_MS,
  PaymentsService,
  listQuery as paymentListQuery,
  paymentView,
} from '../billing/payments.js';
import { RechargesService, listQuery as rechargeListQuery, rechargeView } from '../billing/recharges.js';
import { CONFIG, type Config } from '../config.js';
import { KycService } from '../documents/kyc.js';
import { AppError, notFound, tooMany } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { hexId, idParams, objectId, okResponse, page, phone } from '../http/schemas.js';
import { MONGO, RADIUS_DB } from '../infra/infra.module.js';
import { PortalService, planView } from '../portal/portal.js';
import {
  SessionsService,
  authView,
  deviceView,
  historyQuery,
  sessionView,
  usageQuery,
  usageView,
} from '../sessions/sessions.js';
import { countRateLimited } from '../metrics.js';
import { Files } from '../storage/storage.js';
import {
  SubscribersService,
  coaLogView,
  listQuery as subscriberListQuery,
} from '../subscribers/subscribers.js';
import { IntegrationAuth, hasScope } from './integration-auth.js';
import { KycLinks } from './kyc-links.js';

const WINDOW_SECS = 15 * 60;
/** Verify attempts per window: per phone number, per app device, per end-user IP. */
const VERIFY_LIMITS = { phone: 10, device: 20, ip: 30 } as const;
/** Customer search per key per minute (also counts toward the search alert). */
export const SEARCH_PER_MIN = 30;
/** Verify calls per key per second (in memory), on top of the per-phone/device/IP limits. */
export const VERIFY_PER_SEC = 60;
/** Each action (kick, mac-reset) per key per minute. */
export const ACTION_PER_MIN = 30;
const SNAPSHOT_TTL_MS = 30_000;
const SNAPSHOT_CACHE_MAX = 5_000;
const LAST_SESSION_DAYS = 45;
const REJECT_DAYS = 30;

const iso = z.string();
const profileView = z.object({
  subscriberId: z.string(),
  tenantId: z.string(),
  customerNo: z.string(),
  name: z.string(),
  phone: z.string(),
  altPhone: z.string().nullable(),
  email: z.string().nullable(),
  address: z.object({
    line1: z.string(),
    line2: z.string().nullable(),
    city: z.string(),
    district: z.string().nullable(),
    state: z.string(),
    pincode: z.string(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
  }),
  popName: z.string().nullable(),
  username: z.string().nullable(),
  connectionType: z.enum(['pppoe', 'hotspot', 'static']),
  billingType: z.enum(['prepaid', 'postpaid']),
  status: z.enum(['active', 'suspended', 'disabled', 'deleted']),
  suspendReason: z.string().nullable(),
  expired: z.boolean(),
  expiresAt: iso.nullable(),
  plan: z
    .object({
      id: z.string(),
      name: z.string(),
      downloadKbps: z.number(),
      uploadKbps: z.number(),
      validityDays: z.number(),
    })
    .nullable(),
  reseller: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
  staticIp: z.string().nullable(),
  macLock: z.string().nullable(),
  kyc: z.object({
    status: z.enum(['pending', 'verified', 'rejected']),
    cafNo: z.string().nullable(),
    aadhaar: z.string().nullable(),
  }),
  activatedAt: iso.nullable(),
  createdAt: iso,
  updatedAt: iso,
});

const paymentLinkBody = z
  .object({ planId: objectId.optional(), invoiceId: objectId.optional() })
  .refine((b) => !(b.planId && b.invoiceId), 'send planId or invoiceId, not both');
const paymentLinkView = paymentView.extend({ linkExpiresAt: z.string() });
const verifyBody = z.object({
  phone,
  /** The app install asking (rate limit per device). */
  deviceId: z.string().trim().min(8).max(128).optional(),
  /** The end user's IP as the app saw it (rate limit per IP). */
  ip: z.union([z.ipv4(), z.ipv6()]).optional(),
});
const verifyView = z.object({
  /** null = no customer with this phone (same answer shape either way). */
  match: profileView.nullable(),
  /** Phone-number login proves nothing; the app must treat this session as low trust. */
  assurance: z.literal('low'),
});

const nasStatus = z.enum(['up', 'likely_down', 'unknown']);
const nasView = z.object({
  id: z.string(),
  name: z.string(),
  /** Absent for customer-scope keys (router topology). */
  ip: z.string().nullable().optional(),
  popName: z.string().nullable(),
  status: nasStatus,
  since: iso.nullable(),
  checkedAt: iso.nullable(),
  openSessions: z.number().nullable(),
});
const incidentView = z.object({
  id: z.string(),
  kind: z.literal('nas_down'),
  status: z.enum(['open', 'resolved']),
  /** `ip` is absent for customer-scope keys (router topology). */
  nas: z.object({ id: z.string(), name: z.string(), ip: z.string().optional() }),
  startedAt: iso,
  detectedAt: iso,
  resolvedAt: iso.nullable(),
  affectedCount: z.number(),
});
const incidentDetail = incidentView.extend({ affectedSubscriberIds: z.array(z.string()) });

const snapshotView = z.object({
  subscriberId: z.string(),
  at: iso,
  status: z.enum(['active', 'suspended', 'disabled', 'deleted']),
  expired: z.boolean(),
  expiresAt: iso.nullable(),
  online: z.boolean(),
  lastSession: z
    .object({
      startedAt: iso,
      updatedAt: iso,
      stoppedAt: iso.nullable(),
      terminateCause: z.string().nullable(),
      /** Absent for customer-scope keys (router topology). */
      nasIp: z.string().optional(),
      framedIp: z.string().nullable(),
      mac: z.string().nullable(),
    })
    .nullable(),
  /** Staff keys only (empty for customer keys): the latest refused logins with the reason. */
  rejects: z.array(
    z.object({ at: iso, reason: z.string().nullable(), nasIp: z.string(), mac: z.string().nullable() }),
  ),
  nas: nasView.nullable(),
  incident: incidentView.nullable(),
  /** Customer device (ONT/router) from TR-069; null until that integration is live. */
  cpe: z.object({
    online: z.boolean().nullable(),
    lastInformAt: iso.nullable(),
    wifi: z.object({ ssid: z.string(), clients: z.number() }).nullable(),
    opticalRxDbm: z.number().nullable(),
  }),
});

const kycView = z.object({
  status: z.enum(['pending', 'verified', 'rejected']),
  cafNo: z.string().nullable(),
  aadhaar: z.string().nullable(),
  documents: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number(),
      maskedNumber: z.string().nullable(),
      createdAt: iso,
      url: z.string(),
      expiresAt: iso,
    }),
  ),
});

const paymentsView = z.object({
  invoices: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      type: z.string(),
      issueDate: iso,
      dueDate: iso,
      totalPaise: z.number(),
      paidPaise: z.number(),
      balancePaise: z.number(),
      status: z.string(),
    }),
  ),
  payments: z.array(
    z.object({
      id: z.string(),
      method: z.string(),
      amountPaise: z.number(),
      status: z.string(),
      purpose: z.string(),
      receiptNo: z.string().nullable(),
      gatewayPaymentId: z.string().nullable(),
      gatewayMethod: z.string().nullable(),
      capturedAt: iso.nullable(),
      createdAt: iso,
    }),
  ),
  recharges: z.array(
    z.object({
      id: z.string(),
      plan: z.string().nullable(),
      channel: z.string(),
      status: z.string(),
      customerPricePaise: z.number(),
      taxPaise: z.number(),
      quantity: z.number(),
      rechargeDate: iso,
      oldExpiresAt: iso.nullable(),
      newExpiresAt: iso,
    }),
  ),
});

const resellerView = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  ownerName: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  level: z.number(),
  parentId: z.string().nullable(),
  status: z.string(),
});
const branchQuery = z.object({
  q: z.string().trim().min(1).max(64).optional(),
  cursor: hexId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const incidentsQuery = z.object({
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  cursor: hexId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const eventsQuery = z.object({
  /** Last event id already processed; events come oldest first after it. */
  after: hexId.optional(),
  types: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',').map((t) => t.trim()) : undefined))
    .pipe(z.array(z.enum(INTEGRATION_EVENT_TYPES)).optional()),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const eventView = z.object({
  id: z.string(),
  type: z.enum(INTEGRATION_EVENT_TYPES),
  subject: z.object({ type: z.string(), id: z.string() }),
  data: z.record(z.string(), z.unknown()),
  createdAt: iso,
});
const tokenQuery = z.object({
  t: z
    .string()
    .min(20)
    .max(2000)
    .regex(/^[\w-]+\.[\w-]+$/),
});

/** Integration lists page at most 100 (the internal routes allow 200). */
const limit100 = { limit: z.coerce.number().int().min(1).max(100).default(50) };
const searchQuery = subscriberListQuery
  .pick({ q: true, status: true, planId: true, resellerId: true, connectionType: true, cursor: true })
  .extend(limit100);
const historyPage = historyQuery.extend(limit100);
const invoicesQuery = invoiceListQuery
  .pick({ status: true, type: true, from: true, to: true, cursor: true })
  .extend(limit100);
const paymentsQuery = paymentListQuery
  .pick({ method: true, status: true, from: true, to: true, cursor: true })
  .extend(limit100);
const rechargesQuery = rechargeListQuery
  .pick({ channel: true, status: true, from: true, to: true, cursor: true })
  .extend(limit100);
const invoiceParams = z.object({ id: objectId, invoiceId: objectId });
/** nasIp / nasName are absent for customer-scope keys (see hideTopology). */
const keySessionView = sessionView.partial({ nasIp: true, nasName: true });

function stripTopology(v: unknown, router: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => stripTopology(x, false));
  if (v === null || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'nasIp' || k === 'nasName' || (router && k === 'ip')) continue;
    out[k] = stripTopology(x, k === 'nas');
  }
  return out;
}

/**
 * Owner decision (option A): customer-scope keys never see router topology: `nasIp` and `nasName` at any depth,
 * and `ip` of a router object (`nas: {…}`, or the whole value when `router`). Staff keys see everything. The one
 * place to change it.
 */
export function hideTopology<T>(ctx: AuthContext, value: T, router = false): T {
  const scopes = ctx.integration!.scopes;
  if (hasScope(scopes, 'staff') || scopes.has('reseller')) return value;
  return stripTopology(value, router) as T;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isoOrNull = (d: Date | null | undefined) => d?.toISOString() ?? null;

const toIncident = (i: IncidentDoc): z.output<typeof incidentView> => ({
  id: i._id.toHexString(),
  kind: i.kind,
  status: i.status,
  nas: { id: i.nasId.toHexString(), name: i.nasName, ip: i.nasIp },
  startedAt: i.startedAt.toISOString(),
  detectedAt: i.detectedAt.toISOString(),
  resolvedAt: isoOrNull(i.resolvedAt),
  affectedCount: i.affectedCount,
});

const toNas = (n: NasDeviceDoc, h: NasHealthDoc | null): z.output<typeof nasView> => ({
  id: n._id.toHexString(),
  name: n.name,
  ip: n.ip ?? null,
  popName: n.location?.popName ?? null,
  status: n.status === 'active' ? (h?.status ?? 'unknown') : 'unknown',
  since: isoOrNull(h?.since),
  checkedAt: isoOrNull(h?.checkedAt),
  openSessions: h?.openSessions ?? null,
});

type Snapshot = z.output<typeof snapshotView>;

@Injectable()
export class IntegrationsService {
  private readonly links: KycLinks;
  private readonly snapshots = new Map<string, { at: number; v: Snapshot }>();

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(RADIUS_DB) private readonly pool: pg.Pool | null,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SubscribersService) private readonly subs: SubscribersService,
    @Inject(KycService) private readonly kycs: KycService,
    @Inject(Files) private readonly files: Files,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IntegrationAuth) private readonly auth: IntegrationAuth,
    @Inject(InvoicesService) private readonly invoices: InvoicesService,
    @Inject(PaymentsService) private readonly pays: PaymentsService,
    @Inject(RechargesService) private readonly recharges: RechargesService,
    @Inject(PortalService) private readonly portal: PortalService,
  ) {
    this.links = new KycLinks(config.JWT_SIGNING_KEY);
  }

  private scoped(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope);
  }

  private async subscriber(ctx: AuthContext, id: ObjectId): Promise<SubscriberDoc> {
    const s = await this.scoped(ctx)
      .collection<SubscriberDoc>('subscribers')
      .findOne({ _id: id, status: { $ne: 'deleted' } });
    if (!s) throw notFound('Customer');
    return s;
  }

  private async profile(s: SubscriberDoc) {
    return (await customerProfiles(this.mongo.db, [s]))[0]!;
  }

  private async limit(key: string, max: number) {
    const r = await this.limiter.hit(`integration:verify:${key}`, WINDOW_SECS);
    if (r.count > max) {
      countRateLimited('customer', 'verify');
      throw tooMany(r.retryAfterSecs);
    }
  }

  /** Phone-number sign-in for the customer app: same answer shape found or not, rate limited three ways. */
  async verify(ctx: AuthContext, b: z.output<typeof verifyBody>): Promise<z.output<typeof verifyView>> {
    const t = ctx.tenantId!.toHexString();
    await this.limit(`phone:${t}:${b.phone}`, VERIFY_LIMITS.phone);
    if (b.deviceId) await this.limit(`device:${t}:${b.deviceId}`, VERIFY_LIMITS.device);
    if (b.ip) await this.limit(`ip:${t}:${b.ip}`, VERIFY_LIMITS.ip);
    const found = await this.scoped(ctx)
      .collection<SubscriberDoc>('subscribers')
      .find({ phone: b.phone, status: { $ne: 'deleted' } }, { sort: { updatedAt: -1 }, limit: 5 })
      .toArray();
    // Several connections on one number: the active one, else the most recently changed.
    const s = found.find((x) => x.status === 'active') ?? found[0];
    const masked = `******${b.phone.slice(-4)}`;
    if (!s) {
      noteChange({ after: { phone: masked, found: false } });
      return { match: null, assurance: 'low' };
    }
    noteChange({ after: { phone: masked, found: true }, entityId: s._id });
    return { match: await this.profile(s), assurance: 'low' };
  }

  get = async (ctx: AuthContext, id: ObjectId) => this.profile(await this.subscriber(ctx, id));

  private async nasFor(tenantId: ObjectId, ip: string | null) {
    if (!ip) return null;
    const n = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .findOne({ tenantId, ip, status: { $ne: 'deleted' } });
    if (!n) return null;
    const h = await this.mongo.db.collection<NasHealthDoc>('nas_health').findOne({ _id: n._id, tenantId });
    return { doc: n, view: toNas(n, h) };
  }

  /** Live state for a ticket: session, refused logins (staff), router health, open outage. Cached 30 s. */
  async snapshot(ctx: AuthContext, id: ObjectId): Promise<Snapshot> {
    const staff = hasScope(ctx.integration!.scopes, 'staff');
    const key = `${ctx.tenantId!.toHexString()}:${id.toHexString()}:${staff ? 's' : 'c'}`;
    const hit = this.snapshots.get(key);
    if (hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) return hit.v;
    const s = await this.subscriber(ctx, id);
    const names = s.username ? [...new Set([s.username, s.username.toLowerCase()])] : [];
    const t = this.pool && names.length ? await this.sessions.pgTenant(s.tenantId) : null;

    let last: Snapshot['lastSession'] = null;
    let online = false;
    let rejects: Snapshot['rejects'] = [];
    if (t && this.pool) {
      const [sess, rej] = await Promise.all([
        this.pool.query<{
          nasip: string;
          framedip: string | null;
          callingstationid: string | null;
          acctstarttime: Date;
          acctupdatetime: Date;
          acctstoptime: Date | null;
          acctterminatecause: string | null;
          online: boolean;
        }>(
          `SELECT host(nasipaddress) AS nasip, host(framedipaddress) AS framedip, callingstationid,
                  acctstarttime, acctupdatetime, acctstoptime, acctterminatecause,
                  (acctstoptime IS NULL AND acctupdatetime > now() - make_interval(secs => 3 * $2::int)) AS online
             FROM radacct
            WHERE tenant_id = $1 AND username = ANY($3::text[])
              AND acctstarttime > now() - make_interval(days => $4::int)
            ORDER BY acctstarttime DESC LIMIT 1`,
          [t.id, t.interim, names, LAST_SESSION_DAYS],
        ),
        staff
          ? this.pool.query<{
              authdate: Date;
              reason: string | null;
              nasip: string;
              callingstationid: string | null;
            }>(
              `SELECT authdate, reason, host(nasipaddress) AS nasip, callingstationid
                 FROM radpostauth
                WHERE tenant_id = $1 AND username = ANY($2::text[]) AND reply <> 'Access-Accept'
                  AND authdate > now() - make_interval(days => $3::int)
                ORDER BY authdate DESC LIMIT 5`,
              [t.id, names, REJECT_DAYS],
            )
          : null,
      ]);
      const r = sess.rows[0];
      if (r) {
        online = r.online;
        last = {
          startedAt: r.acctstarttime.toISOString(),
          updatedAt: r.acctupdatetime.toISOString(),
          stoppedAt: isoOrNull(r.acctstoptime),
          terminateCause: r.acctterminatecause,
          nasIp: r.nasip,
          framedIp: r.framedip,
          mac: r.callingstationid,
        };
      }
      rejects = (rej?.rows ?? []).map((x) => ({
        at: x.authdate.toISOString(),
        reason: x.reason,
        nasIp: x.nasip,
        mac: x.callingstationid,
      }));
    }
    const nas = await this.nasFor(s.tenantId, last?.nasIp ?? null);
    const incident = await this.mongo.db.collection<IncidentDoc>('incidents').findOne(
      {
        tenantId: s.tenantId,
        status: 'open',
        $or: [{ affected: s._id }, ...(nas ? [{ nasId: nas.doc._id }] : [])],
      },
      { sort: { startedAt: -1 } },
    );
    const now = new Date();
    const v: Snapshot = {
      subscriberId: s._id.toHexString(),
      at: now.toISOString(),
      status: s.status,
      expired: s.billingType === 'prepaid' && (!s.expiresAt || s.expiresAt <= now),
      expiresAt: isoOrNull(s.expiresAt),
      online,
      lastSession: last,
      rejects,
      nas: nas?.view ?? null,
      incident: incident ? toIncident(incident) : null,
      cpe: { online: null, lastInformAt: null, wifi: null, opticalRxDbm: null },
    };
    if (this.snapshots.size >= SNAPSHOT_CACHE_MAX) this.snapshots.clear();
    this.snapshots.set(key, { at: Date.now(), v });
    return v;
  }

  password = (ctx: AuthContext, id: ObjectId) => this.subs.revealPassword(ctx, id);

  /** Document list with a short-lived link per file; every link handed out and every open is audited. */
  async kyc(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof kycView>> {
    const s = await this.kycs.subscriber(ctx, id);
    const docs = await this.mongo.db
      .collection<KycDocumentDoc>('kyc_documents')
      .find(
        { tenantId: s.tenantId, subscriberId: s._id, removed: { $exists: false } },
        { sort: { createdAt: -1 } },
      )
      .toArray();
    const i = ctx.integration!;
    const exp = Math.floor(Date.now() / 1000) + this.config.INTEGRATION_KYC_LINK_SECS;
    const base = new URL(this.config.PUBLIC_BASE_URL).origin;
    noteChange({
      after: { documents: docs.length, linkSecs: this.config.INTEGRATION_KYC_LINK_SECS },
      entityId: s._id,
    });
    return {
      status: s.kyc.status,
      cafNo: s.kyc.cafNo ?? null,
      aadhaar: s.kyc.aadhaarLast4 ? `XXXX-XXXX-${s.kyc.aadhaarLast4}` : null,
      documents: docs.map((d) => ({
        id: d._id.toHexString(),
        kind: d.kind,
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        maskedNumber: d.maskedNumber ?? null,
        createdAt: d.createdAt.toISOString(),
        url: `${base}/api/v1/integrations/kyc-file?t=${this.links.sign({
          d: d._id.toHexString(),
          t: s.tenantId.toHexString(),
          c: i.clientId.toHexString(),
          a: i.actor!.id,
          n: i.actor!.name,
          e: exp,
        })}`,
        expiresAt: new Date(exp * 1000).toISOString(),
      })),
    };
  }

  /**
   * Opens a file from a link (no key: the link is the credential, valid a few minutes). Counts as a sensitive call
   * of the key it was issued to (expiry, limits, bulk alert); no IP lock, since the app user's browser opens it.
   */
  async kycFile(token: string, req: FastifyRequest) {
    const c = this.links.verify(token);
    const expired = () =>
      new AppError(410, 'LINK_EXPIRED', 'This link has expired. Open the document again from the app.');
    if (!c) throw expired();
    const tenantId = new ObjectId(c.t);
    const key = await integrationClients(this.mongo.db).findOne({
      _id: new ObjectId(c.c),
      tenantId,
      status: 'active',
    });
    if (!key) throw expired();
    await this.auth.admit(key, req, true);
    const d = await this.mongo.db
      .collection<KycDocumentDoc>('kyc_documents')
      .findOne({ _id: new ObjectId(c.d), tenantId, removed: { $exists: false } });
    if (!d) throw notFound('Document');
    const data = await this.files.get(d.storageKey);
    if (!data) throw new AppError(410, 'NOT_FOUND', 'The file is missing from storage');
    await this.audit.record({
      tenantId,
      actor: { id: `${c.c}:${c.a}`, type: 'integration', name: `${key.name} · ${c.n}` },
      action: 'kyc.view',
      entity: { type: 'subscriber', id: d.subscriberId.toHexString() },
      after: { documentId: d._id.toHexString(), kind: d.kind, via: 'integration-link' },
      req,
    });
    return { d, data };
  }

  async payments(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof paymentsView>> {
    const s = await this.subscriber(ctx, id);
    const db = this.scoped(ctx);
    const by = { subscriberId: s._id };
    const [inv, pay, rch] = await Promise.all([
      db
        .collection<InvoiceDoc>('invoices')
        .find(by, { sort: { _id: -1 }, limit: 24 })
        .toArray(),
      db
        .collection<PaymentDoc>('payments')
        .find(by, { sort: { _id: -1 }, limit: 50 })
        .toArray(),
      db
        .collection<RechargeDoc>('recharges')
        .find(by, { sort: { _id: -1 }, limit: 50 })
        .toArray(),
    ]);
    const planIds = [...new Set(rch.map((r) => r.planId.toHexString()))].map((x) => new ObjectId(x));
    const plans = planIds.length
      ? await db
          .collection<PlanDoc>('plans')
          .find({ _id: { $in: planIds } }, { projection: { name: 1 } })
          .toArray()
      : [];
    const planName = new Map(plans.map((p) => [p._id.toHexString(), p.name]));
    return {
      invoices: inv.map((i) => ({
        id: i._id.toHexString(),
        number: i.number,
        type: i.type,
        issueDate: i.issueDate.toISOString(),
        dueDate: i.dueDate.toISOString(),
        totalPaise: i.totalPaise,
        paidPaise: i.paidPaise,
        balancePaise: i.balancePaise,
        status: i.status,
      })),
      payments: pay.map((p) => ({
        id: p._id.toHexString(),
        method: p.method,
        amountPaise: p.amountPaise,
        status: p.status,
        purpose: p.purpose.type,
        receiptNo: p.receiptNo ?? null,
        gatewayPaymentId: p.gateway?.paymentId ?? null,
        gatewayMethod: p.gateway?.method ?? null,
        capturedAt: isoOrNull(p.capturedAt),
        createdAt: p.createdAt.toISOString(),
      })),
      recharges: rch.map((r) => ({
        id: r._id.toHexString(),
        plan: planName.get(r.planId.toHexString()) ?? null,
        channel: r.channel,
        status: r.status,
        customerPricePaise: r.customerPricePaise,
        taxPaise: r.taxPaise,
        quantity: r.quantity ?? 1,
        rechargeDate: r.rechargeDate.toISOString(),
        oldExpiresAt: isoOrNull(r.oldExpiresAt),
        newExpiresAt: r.newExpiresAt.toISOString(),
      })),
    };
  }

  // Per-customer routes: every one checks the customer first (other tenant or deleted = 404), then reuses the
  // internal service with the key's tenant scope.

  async search(ctx: AuthContext, q: z.output<typeof searchQuery>) {
    const docs = await this.subs.listDocs(ctx, q);
    const page = docs.slice(0, q.limit);
    return {
      items: await customerProfiles(this.mongo.db, page),
      nextCursor: docs.length > q.limit ? page.at(-1)!._id.toHexString() : null,
    };
  }

  async sessionsOf(ctx: AuthContext, id: ObjectId, q: z.output<typeof historyPage>) {
    await this.subscriber(ctx, id);
    const r = await this.sessions.history(ctx, id, q);
    return { items: r.items.map((x) => hideTopology(ctx, x)), nextCursor: r.nextCursor };
  }

  async usage(ctx: AuthContext, id: ObjectId, q: z.output<typeof usageQuery>) {
    await this.subscriber(ctx, id);
    return this.sessions.usage(ctx, id, q);
  }

  async device(ctx: AuthContext, id: ObjectId) {
    await this.subscriber(ctx, id);
    return hideTopology(ctx, await this.sessions.device(ctx, id));
  }

  async authLog(ctx: AuthContext, id: ObjectId, q: z.output<typeof historyPage>) {
    await this.subscriber(ctx, id);
    return this.sessions.authLog(ctx, id, q);
  }

  /** The internal route's latest 50, in the list envelope (no older page: nextCursor is always null). */
  /**
   * Customer app "Pay now": the existing gateway payment link (PortalService.payFor, as the portal and pay page
   * use): the current plan by default, or a plan / invoice; an open link from the last 30 minutes is reused. The link
   * is for this one customer and stops working PAYMENT_LINK_TTL_MS after it was made.
   */
  async paymentLink(ctx: AuthContext, id: ObjectId, b: z.output<typeof paymentLinkBody>) {
    const s = await this.subscriber(ctx, id);
    const planId = b.invoiceId ? undefined : (b.planId ?? s.planId);
    if (!b.invoiceId && (s.billingType !== 'prepaid' || !planId))
      throw new AppError(409, 'CONFLICT', 'Nothing to pay online: send planId or invoiceId');
    const p = await this.portal.payFor(s, { planId, invoiceId: b.invoiceId });
    return {
      ...p,
      linkExpiresAt: new Date(new Date(p.createdAt).getTime() + PAYMENT_LINK_TTL_MS).toISOString(),
    };
  }

  async coaLog(ctx: AuthContext, id: ObjectId) {
    await this.subscriber(ctx, id);
    return { items: await this.subs.coaLog(ctx, id), nextCursor: null };
  }

  /** At most 100 plans (the portal's own cap), so a single page. */
  async plans(ctx: AuthContext, id: ObjectId) {
    const r = await this.portal.plansFor(await this.subscriber(ctx, id));
    return { items: r.items, nextCursor: null };
  }

  async customerIncidents(ctx: AuthContext, id: ObjectId, q: z.output<typeof incidentsQuery>) {
    const s = await this.subscriber(ctx, id);
    return this.incidents(ctx, q, s._id);
  }

  async invoiceList(ctx: AuthContext, id: ObjectId, q: z.output<typeof invoicesQuery>) {
    await this.subscriber(ctx, id);
    return this.invoices.list(ctx, { ...q, subscriberId: id.toHexString() });
  }

  /** The invoice, only if it is this customer's (else 404, same as a missing one). */
  private async invoiceOf(ctx: AuthContext, id: ObjectId, invoiceId: ObjectId) {
    await this.subscriber(ctx, id);
    const d = await this.invoices.find(ctx, invoiceId);
    if (!d.subscriberId.equals(id)) throw notFound('Invoice');
    return d;
  }

  async invoice(ctx: AuthContext, id: ObjectId, invoiceId: ObjectId) {
    await this.invoiceOf(ctx, id, invoiceId);
    return this.invoices.get(ctx, invoiceId);
  }

  async invoicePdf(ctx: AuthContext, id: ObjectId, invoiceId: ObjectId) {
    return this.invoices.pdfOf(await this.invoiceOf(ctx, id, invoiceId));
  }

  async paymentList(ctx: AuthContext, id: ObjectId, q: z.output<typeof paymentsQuery>) {
    await this.subscriber(ctx, id);
    return this.pays.list(ctx, { ...q, subscriberId: id.toHexString() });
  }

  async rechargeList(ctx: AuthContext, id: ObjectId, q: z.output<typeof rechargesQuery>) {
    await this.subscriber(ctx, id);
    return this.recharges.list(ctx, { ...q, subscriberId: id.toHexString() });
  }

  // Actions (ops keys, named app user): the internal services unchanged, audited by the route.

  async kick(ctx: AuthContext, id: ObjectId) {
    await this.subs.kick(ctx, id);
    return { ok: true as const };
  }

  /** The integration profile, not the panel's subscriber view (that one carries tags, notes, syncStatus). */
  async macReset(ctx: AuthContext, id: ObjectId) {
    await this.subs.resetMac(ctx, id);
    return this.get(ctx, id);
  }

  async nas(ctx: AuthContext, id: ObjectId) {
    const n = await this.scoped(ctx)
      .collection<NasDeviceDoc>('nas_devices')
      .findOne({ _id: id, status: { $ne: 'deleted' } });
    if (!n) throw notFound('Router');
    const h = await this.scoped(ctx).collection<NasHealthDoc>('nas_health').findOne({ _id: n._id });
    return toNas(n, h);
  }

  /** `affected`: only outages that hit this customer. */
  async incidents(ctx: AuthContext, q: z.output<typeof incidentsQuery>, affected?: ObjectId) {
    const f: Filter<IncidentDoc> = q.status === 'all' ? {} : { status: q.status };
    if (affected) f.affected = affected;
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    const docs = await this.scoped(ctx)
      .collection<IncidentDoc>('incidents')
      .find(f, { sort: { _id: -1 }, limit: q.limit + 1, projection: { affected: 0 } })
      .toArray();
    const more = docs.length > q.limit;
    const items = docs.slice(0, q.limit);
    return { items: items.map(toIncident), nextCursor: more ? items.at(-1)!._id.toHexString() : null };
  }

  async incident(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof incidentDetail>> {
    const i = await this.scoped(ctx).collection<IncidentDoc>('incidents').findOne({ _id: id });
    if (!i) throw notFound('Incident');
    return { ...toIncident(i), affectedSubscriberIds: i.affected.map((a) => a.toHexString()) };
  }

  private async reseller(ctx: AuthContext, id: ObjectId) {
    const r = await this.scoped(ctx)
      .collection<ResellerDoc>('resellers')
      .findOne({ _id: id, status: { $ne: 'deleted' } });
    if (!r) throw notFound('Reseller');
    return r;
  }

  async resellerView(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof resellerView>> {
    const r = await this.reseller(ctx, id);
    return {
      id: r._id.toHexString(),
      code: r.code,
      name: r.name,
      ownerName: r.ownerName,
      phone: r.phone ?? null,
      email: r.email ?? null,
      level: r.level,
      parentId: r.parentId?.toHexString() ?? null,
      status: r.status,
    };
  }

  /** Customers of a reseller and every reseller below it (the branch rules resellers get in the panel). */
  async branchCustomers(ctx: AuthContext, id: ObjectId, q: z.output<typeof branchQuery>) {
    const r = await this.reseller(ctx, id);
    const branch = new ScopedDb(this.mongo.db, {
      kind: 'branch',
      tenantId: r.tenantId,
      resellerId: r._id,
      rootId: r.ancestors[0] ?? r._id,
    });
    const f: Filter<SubscriberDoc> = { status: { $ne: 'deleted' } };
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    if (q.q) {
      const term = q.q.toLowerCase().replace(/^\+?91(?=\d{10}$)/, '');
      f.search = { $regex: `^${escapeRegex(term)}` };
    }
    const docs = await branch
      .collection<SubscriberDoc>('subscribers')
      .find(f, { sort: { _id: -1 }, limit: q.limit + 1 })
      .toArray();
    const more = docs.length > q.limit;
    const page = docs.slice(0, q.limit);
    return {
      items: await customerProfiles(this.mongo.db, page),
      nextCursor: more ? page.at(-1)!._id.toHexString() : null,
    };
  }

  async events(ctx: AuthContext, q: z.output<typeof eventsQuery>) {
    const f: Filter<IntegrationEventDoc> = {};
    if (q.after) f._id = { $gt: new ObjectId(q.after) };
    if (q.types) f.type = { $in: q.types };
    const docs = await this.scoped(ctx)
      .collection<IntegrationEventDoc>('integration_events')
      .find(f, { sort: { _id: 1 }, limit: q.limit })
      .toArray();
    return {
      items: docs.map((e) => ({
        id: e._id.toHexString(),
        type: e.type,
        subject: e.subject,
        data: e.data,
        createdAt: e.createdAt.toISOString(),
      })),
      /** Pass as `after` for the next page; null when caught up. */
      nextCursor: docs.length === q.limit ? docs.at(-1)!._id.toHexString() : null,
    };
  }
}

type Id = { id: ObjectId };
const customer = { auth: 'integration', integration: { scope: 'customer' } } as const;
const staff = { auth: 'integration', integration: { scope: 'staff' } } as const;
const staffActor = { auth: 'integration', integration: { scope: 'staff', actor: true } } as const;
/** Write routes: ops scope only, a named app user, their own per-key limit; server-to-server, so no CSRF. */
const opsAction = {
  auth: 'integration',
  csrf: false,
  integration: { scope: 'ops', actor: true, perMinute: ACTION_PER_MIN },
} as const;
const tags = ['integrations'];

/** API for the ISP's own apps (Samadhan support first). Bearer server key; see docs/runbooks/integrations.md. */
@Controller('integrations')
export class IntegrationsController {
  constructor(@Inject(IntegrationsService) private readonly s: IntegrationsService) {}

  @Post('customers/verify')
  @HttpCode(200)
  @Endpoint({
    ...customer,
    integration: { scope: 'customer', perSecond: VERIFY_PER_SEC },
    csrf: false,
    permission: 'subscribers.read',
    summary: 'Customer app sign-in by registered phone: the full profile, or null (low assurance)',
    tags,
    audit: 'subscriber.profile_release',
    body: verifyBody,
    response: verifyView,
  })
  verify(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof verifyBody>) {
    return this.s.verify(ctx, b);
  }

  @Get('customers/:id')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'subscribers.read',
    summary: 'Customer profile (resync)',
    tags,
    params: idParams,
    response: profileView,
  })
  get(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.get(ctx, p.id);
  }

  @Get('customers/:id/snapshot')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'sessions.read',
    summary: 'Live state: session, router health, open outage; refused logins for staff keys (cached 30 s)',
    tags,
    params: idParams,
    response: snapshotView,
  })
  async snapshot(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return hideTopology(ctx, await this.s.snapshot(ctx, p.id));
  }

  @Get('customers/:id/password')
  @Endpoint({
    ...staffActor,
    access: 'subscriber',
    permission: 'subscribers.password.reveal',
    summary: 'Show the PPPoE password to a named support user (audited; never store it)',
    tags,
    audit: 'subscriber.password_reveal',
    params: idParams,
    response: z.object({ pppoePassword: z.string() }),
  })
  password(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.password(ctx, p.id);
  }

  @Get('customers/:id/kyc')
  @Endpoint({
    ...staffActor,
    access: 'subscriber',
    permission: 'kyc.view',
    summary: 'KYC status and documents, each with a link valid a few minutes (issue and every open audited)',
    tags,
    audit: 'kyc.links_issue',
    params: idParams,
    response: kycView,
  })
  kyc(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.kyc(ctx, p.id);
  }

  @Get('customers/:id/payments')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'payments.read',
    summary: 'Invoices, payments and recharges (newest first)',
    tags,
    params: idParams,
    response: paymentsView,
  })
  payments(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.payments(ctx, p.id);
  }

  @Get('customers')
  @Endpoint({
    auth: 'integration',
    // Bulk-harvest guard: its own 30/min per key, and every call counts toward the bulk-access alert.
    integration: { scope: 'staff', perMinute: SEARCH_PER_MIN, bulk: true },
    // One DPDP access-log row per customer returned.
    access: 'subscriber',
    permission: 'subscribers.read',
    summary:
      'Find customers (name, username, phone or customer number prefix); same profile as customers/:id',
    tags,
    query: searchQuery,
    response: page(profileView),
  })
  search(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof searchQuery>) {
    return this.s.search(ctx, q);
  }

  @Get('customers/:id/sessions')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'sessions.read',
    summary: 'Session history (default last 90 days); nasIp and nasName only for staff keys',
    tags,
    params: idParams,
    query: historyPage,
    response: page(keySessionView),
  })
  sessions(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof historyPage>) {
    return this.s.sessionsOf(ctx, p.id, q);
  }

  @Get('customers/:id/usage')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'subscribers.read',
    summary: 'Daily data usage (IST days, default last 31) and the current data-cap cycle',
    tags,
    params: idParams,
    query: usageQuery,
    response: usageView,
  })
  usage(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof usageQuery>) {
    return this.s.usage(ctx, p.id, q);
  }

  @Get('customers/:id/device')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'subscribers.read',
    summary: 'Customer device MAC last seen by RADIUS, and a newer login refused from another MAC',
    tags,
    params: idParams,
    response: deviceView,
  })
  device(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.device(ctx, p.id);
  }

  @Get('customers/:id/plans')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'subscribers.read',
    summary: 'Plans this customer can recharge with (price incl. GST); one page',
    tags,
    params: idParams,
    response: page(planView),
  })
  plans(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.plans(ctx, p.id);
  }

  @Get('customers/:id/incidents')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'nas.read',
    summary: 'Outages that affected this customer, newest first',
    tags,
    params: idParams,
    query: incidentsQuery,
    response: page(incidentView),
  })
  async customerIncidents(
    @Ctx() ctx: AuthContext,
    @Param() p: Id,
    @Query() q: z.output<typeof incidentsQuery>,
  ) {
    return hideTopology(ctx, await this.s.customerIncidents(ctx, p.id, q));
  }

  @Get('customers/:id/auth-log')
  @Endpoint({
    ...staff,
    access: 'subscriber',
    permission: 'sessions.read',
    summary: 'Login attempts with the reject reason (default last 90 days)',
    tags,
    params: idParams,
    query: historyPage,
    response: page(authView),
  })
  authLog(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof historyPage>) {
    return this.s.authLog(ctx, p.id, q);
  }

  @Get('customers/:id/coa-log')
  @Endpoint({
    ...staff,
    access: 'subscriber',
    permission: 'subscribers.read',
    summary: 'Recent CoA / disconnect results (latest 50; nextCursor always null)',
    tags,
    params: idParams,
    response: page(coaLogView),
  })
  coaLog(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.coaLog(ctx, p.id);
  }

  @Get('customers/:id/invoices')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'invoices.read',
    summary: 'This customer’s invoices, newest first',
    tags,
    params: idParams,
    query: invoicesQuery,
    response: page(invoiceView),
  })
  invoices(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof invoicesQuery>) {
    return this.s.invoiceList(ctx, p.id, q);
  }

  @Get('customers/:id/invoices/:invoiceId')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'invoices.read',
    summary: 'One invoice of this customer: lines, tax split, seller/buyer, credit note',
    tags,
    params: invoiceParams,
    response: invoiceDetailView,
  })
  invoice(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId; invoiceId: ObjectId }) {
    return this.s.invoice(ctx, p.id, p.invoiceId);
  }

  @Get('customers/:id/invoices/:invoiceId/pdf')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'invoices.read',
    summary: 'One invoice of this customer as PDF (application/pdf)',
    tags,
    params: invoiceParams,
  })
  async invoicePdf(
    @Ctx() ctx: AuthContext,
    @Param() p: { id: ObjectId; invoiceId: ObjectId },
    @Res() reply: FastifyReply,
  ) {
    const { name, data } = await this.s.invoicePdf(ctx, p.id, p.invoiceId);
    void reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `inline; filename="${name}"`)
      .header('cache-control', 'private, no-store')
      .send(data);
  }

  @Get('customers/:id/payments-list')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'payments.read',
    summary: 'This customer’s payments, newest first (paged; customers/:id/payments is the short bundle)',
    tags,
    params: idParams,
    query: paymentsQuery,
    response: page(paymentView),
  })
  paymentList(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof paymentsQuery>) {
    return this.s.paymentList(ctx, p.id, q);
  }

  @Get('customers/:id/recharges')
  @Endpoint({
    ...customer,
    access: 'subscriber',
    permission: 'recharges.read',
    summary: 'This customer’s recharges, newest first',
    tags,
    params: idParams,
    query: rechargesQuery,
    response: page(rechargeView),
  })
  rechargeList(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof rechargesQuery>) {
    return this.s.rechargeList(ctx, p.id, q);
  }

  @Post('customers/:id/payment-link')
  @HttpCode(200)
  @Endpoint({
    auth: 'integration',
    csrf: false,
    integration: { scope: 'customer', idempotent: true },
    access: 'subscriber',
    permission: 'payments.link',
    audit: 'payment.link',
    summary:
      'Payment link for this customer (current plan, a plan or an invoice); Idempotency-Key required; expires in 7 days',
    tags,
    params: idParams,
    body: paymentLinkBody,
    response: paymentLinkView,
  })
  paymentLink(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof paymentLinkBody>) {
    return this.s.paymentLink(ctx, p.id, b);
  }

  @Post('customers/:id/kick')
  @HttpCode(200)
  @Endpoint({
    ...opsAction,
    access: 'subscriber',
    permission: 'subscribers.kick',
    summary: 'Disconnect the live session (ops key + X-Actor-Id/X-Actor-Name; audited; 30 a minute per key)',
    tags,
    audit: 'subscriber.kick',
    params: idParams,
    response: okResponse,
  })
  kick(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.kick(ctx, p.id);
  }

  @Post('customers/:id/mac-reset')
  @HttpCode(200)
  @Endpoint({
    ...opsAction,
    access: 'subscriber',
    permission: 'subscribers.write',
    summary:
      'Reset MAC ID: clear the MAC binding and bind to the next device that logs in (ops key + actor; audited; 30 a minute per key). Returns the customer profile',
    tags,
    audit: 'subscriber.mac_reset',
    params: idParams,
    response: profileView,
  })
  macReset(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.macReset(ctx, p.id);
  }

  @Get('nas/:id/status')
  @Endpoint({
    ...customer,
    permission: 'nas.read',
    summary: 'Router health from RADIUS: up, likely_down (silent with customers online) or unknown',
    tags,
    params: idParams,
    response: nasView,
  })
  async nas(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return hideTopology(ctx, await this.s.nas(ctx, p.id), true);
  }

  @Get('incidents')
  @Endpoint({
    ...customer,
    permission: 'nas.read',
    summary: 'Outages (router silent with customers online), newest first',
    tags,
    query: incidentsQuery,
    response: z.object({ items: z.array(incidentView), nextCursor: z.string().nullable() }),
  })
  async incidents(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof incidentsQuery>) {
    return hideTopology(ctx, await this.s.incidents(ctx, q));
  }

  @Get('incidents/:id')
  @Endpoint({
    ...customer,
    permission: 'nas.read',
    summary: 'One outage with the customers it affects',
    tags,
    params: idParams,
    response: incidentDetail,
  })
  async incident(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return hideTopology(ctx, await this.s.incident(ctx, p.id));
  }

  @Get('resellers/:id')
  @Endpoint({
    ...staff,
    permission: 'resellers.read',
    summary: 'One reseller',
    tags,
    params: idParams,
    response: resellerView,
  })
  reseller(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.resellerView(ctx, p.id);
  }

  @Get('resellers/:id/subscribers')
  @Endpoint({
    ...staff,
    permission: 'resellers.read',
    summary: 'Customers in a reseller’s branch (its own and every reseller below it); prefix search',
    tags,
    params: idParams,
    query: branchQuery,
    response: z.object({ items: z.array(profileView), nextCursor: z.string().nullable() }),
  })
  branch(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof branchQuery>) {
    return this.s.branchCustomers(ctx, p.id, q);
  }

  @Get('events')
  @Endpoint({
    ...staff,
    permission: 'subscribers.read',
    summary: 'Replay: events after a cursor, oldest first (kept 7 days); same payloads as the webhooks',
    tags,
    query: eventsQuery,
    response: z.object({ items: z.array(eventView), nextCursor: z.string().nullable() }),
  })
  events(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof eventsQuery>) {
    return this.s.events(ctx, q);
  }

  @Get('kyc-file')
  @Endpoint({
    auth: 'public',
    summary: 'Open a KYC file from a link issued by GET /integrations/customers/:id/kyc (every open audited)',
    tags,
    query: tokenQuery,
  })
  async kycFile(@Query() q: { t: string }, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const { d, data } = await this.s.kycFile(q.t, req);
    void reply
      .header('content-type', d.mimeType)
      .header('content-disposition', `inline; filename="${d.kind}-${d._id.toHexString()}"`)
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-security-policy',
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      )
      .send(data);
  }
}
