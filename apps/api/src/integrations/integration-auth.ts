import { timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ObjectId } from 'mongodb';
import {
  hashIntegrationSecret,
  integrationClients,
  parseIntegrationKey,
  type IntegrationAlertKind,
  type IntegrationClientDoc,
  type IntegrationScope,
  type MongoHandle,
  type ResellerDoc,
} from '@isp/db-mongo';
import { RESELLER_PERMISSIONS, type Permission } from '@isp/shared';
import { AuditService } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { SessionUsers } from '../auth/session-users.js';
import { branchContext } from '../auth/view-as.js';
import { CONFIG, type Config } from '../config.js';
import { AppError, forbidden, tooMany, unauthenticated } from '../errors.js';
import type { EndpointOptions } from '../http/endpoint.js';
import { MONGO } from '../infra/infra.module.js';
import { countRateLimited } from '../metrics.js';
import { TokenBuckets, type Cooldown, type Rate, type Take } from './token-bucket.js';

export const ACTOR_ID_HEADER = 'x-actor-id';
export const ACTOR_NAME_HEADER = 'x-actor-name';
/** Reseller app API: the reseller whose branch the call acts in (headers only, owner decision D1). */
export const RESELLER_ID_HEADER = 'x-reseller-id';
/** A staff key on the reseller routes without X-Reseller-Id: reads across the ISP, nothing else. */
export const STAFF_ISP_READS: readonly Permission[] = [
  'subscribers.read',
  'subscribers.password.reveal',
  'sessions.read',
  'nas.read',
  'plans.read',
  'resellers.read',
  'reports.view',
];

/**
 * What a key may do inside its ISP. The integration routes check scope and actor themselves; these permissions
 * only let them reuse the staff services (subscriber reads, password reveal, KYC, sessions) unchanged.
 */
const PERMISSIONS: Record<IntegrationScope, readonly Permission[]> = {
  // invoices/payments/recharges.read, payments.link: one customer's billing (D6), without staff-wide billing.read.
  customer: [
    'subscribers.read',
    'sessions.read',
    'nas.read',
    'invoices.read',
    'payments.read',
    'recharges.read',
    'payments.link',
  ],
  staff: [
    'subscribers.read',
    'sessions.read',
    'nas.read',
    'subscribers.password.reveal',
    'kyc.view',
    'billing.read',
    'resellers.read',
    'invoices.read',
    'payments.read',
    'recharges.read',
    'payments.link',
  ],
  // Only the action routes (kick, mac-reset) ask for these; ops holds no read permission.
  ops: ['subscribers.kick', 'subscribers.write'],
  // Nothing on the customer/staff routes; the reseller routes derive rights per X-Reseller-Id (resellerContext).
  reseller: [],
};

/** Routes guarded by these are "sensitive": their own per-key limit and bulk alert (plus KYC file opens). */
export const SENSITIVE: ReadonlySet<Permission> = new Set(['subscribers.password.reveal', 'kyc.view']);
export const SEEN_MAX = 50;
/** More than this many sensitive calls (or, counted apart, searches) by one key in BULK_WINDOW_SECS: alert. */
export const BULK_MAX = 20;
const BULK_WINDOW_SECS = 600;
const ALERT_EVERY_MS = 3600_000;
/** New-address audit entries per key per hour (one IPv6 /64 is one address; the alert stays once an hour). */
export const NEW_ADDRESS_AUDITS_PER_HOUR = 10;

const CACHE_TTL_MS = 30_000;
const TOUCH_EVERY_MS = 60_000;
const ACTOR_ID = /^[\w.@:-]{1,64}$/;
/** A customer over its per-route limit for 5 s in a row is refused for 30 s (a single spike only gets a 429). */
export const CUSTOMER_COOLDOWN: Cooldown = { afterMs: 5000, forMs: 30_000, gapMs: 1000 };
/** Longer than any bucket's refill and the cooldown, so dropping an idle bucket never loosens a limit. */
const LIMITER_IDLE_MS = 300_000;
/** The customer is the :id of a customers/:id route only (never X-Actor-Id). */
const CUSTOMER_ROUTE = /\/customers\/:id(\/|$)/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
/** High-impact calls are counted per key in this window (alert past INTEGRATION_HIGH_IMPACT_MAX). */
export const HIGH_IMPACT_WINDOW_SECS = 600;
/** The money cap's window. */
export const MONEY_WINDOW_SECS = 3600;

interface Cached {
  at: number;
  doc: IntegrationClientDoc;
  /** null: no IP lock (any address). */
  allow: BlockList | null;
}

/**
 * `staff` includes `customer` and reaches the reseller routes; `ops` and `reseller` are separate from each other and
 * imply nothing else (a reseller key cannot call the customer/staff routes, an ops key reads nothing).
 */
export const hasScope = (scopes: ReadonlySet<IntegrationScope>, need: IntegrationScope) =>
  scopes.has(need) || ((need === 'customer' || need === 'reseller') && scopes.has('staff'));

/** CIDR list ("203.0.113.7/32", "2001:db8::/48", or a bare address) → BlockList; throws on a bad entry. */
export function allowList(cidrs: readonly string[]): BlockList {
  const b = new BlockList();
  for (const raw of cidrs) {
    const [addr, bits] = raw.trim().split('/');
    const family = isIP(addr ?? '');
    if (!family) throw new Error(`not an IP address: ${raw}`);
    const type = family === 6 ? 'ipv6' : 'ipv4';
    const prefix = bits === undefined ? (family === 6 ? 128 : 32) : Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (family === 6 ? 128 : 32))
      throw new Error(`bad prefix length: ${raw}`);
    b.addSubnet(addr!, prefix, type);
  }
  return b;
}

/** req.ip (Fastify, TRUST_PROXY-aware) with IPv4-mapped IPv6 unwrapped. */
const clientIp = (ip: string) => (ip.startsWith('::ffff:') ? ip.slice(7) : ip);

/**
 * How an address is remembered: IPv4 as is, IPv6 as its /64 ("2001:db8:1:2::/64"), since one host can hold a whole
 * /64 and would otherwise make every call look new.
 */
export function addressKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const part = (x: string) => (x ? x.split(':') : []);
  const width = (g: string[]) => g.reduce((n, x) => n + (x.includes('.') ? 2 : 1), 0);
  const h = part(head);
  const t = part(tail);
  const groups = ip.includes('::') ? [...h, ...Array<string>(8 - width(h) - width(t)).fill('0'), ...t] : h;
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

function allowed(list: BlockList, ip: string): boolean {
  const family = isIP(ip);
  return family !== 0 && list.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

const header = (req: FastifyRequest, name: string) => {
  const v = req.headers[name];
  return typeof v === 'string' ? v.trim() : undefined;
};

/** Bearer server keys for the ISP's own apps: hash check, IP allow-list (if enforced), scope, actor, limits, alerts. */
@Injectable()
export class IntegrationAuth {
  private readonly cache = new Map<string, Cached>();
  /** In-memory layers (no database write per call), separate so one layer's churn cannot evict another's. */
  readonly buckets: {
    key: TokenBuckets;
    route: TokenBuckets;
    customer: TokenBuckets;
    reseller: TokenBuckets;
  };

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionUsers) private readonly sessions: SessionUsers,
  ) {
    const o = { maxEntries: config.INTEGRATION_LIMITER_MAX_ENTRIES, idleMs: LIMITER_IDLE_MS };
    this.buckets = {
      key: new TokenBuckets(o),
      route: new TokenBuckets(o),
      customer: new TokenBuckets(o),
      reseller: new TokenBuckets(o),
    };
  }

  private get col() {
    return integrationClients(this.mongo.db);
  }

  private async client(keyId: string): Promise<Cached | null> {
    const hit = this.cache.get(keyId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit;
    const doc = await this.col.findOne({ keyId, status: 'active' });
    if (!doc) {
      this.cache.delete(keyId);
      return null;
    }
    const v = { at: Date.now(), doc, allow: doc.ipAllow.length ? allowList(doc.ipAllow) : null };
    this.cache.set(keyId, v);
    return v;
  }

  forget(): void {
    this.cache.clear();
  }

  private note(
    doc: IntegrationClientDoc,
    req: FastifyRequest,
    action: string,
    after: Record<string, unknown>,
  ) {
    return this.audit.record({
      tenantId: doc.tenantId,
      actor: { id: doc._id.toHexString(), type: 'integration', name: doc.name },
      action,
      entity: { type: 'integration', id: doc._id.toHexString() },
      after,
      req,
    });
  }

  /** At most once per key per hour per kind: stamp the key (the workers export it; Prometheus alerts on it). */
  private async alert(
    doc: IntegrationClientDoc,
    kind: IntegrationAlertKind,
    req: FastifyRequest,
    after: Record<string, unknown> = {},
  ) {
    const now = new Date();
    const field = `alerts.${kind}`;
    // The numbers the alert text shows (calls or paise, window); never a customer or an address.
    const detail = Object.fromEntries(Object.entries(after).filter(([, v]) => typeof v === 'number'));
    const r = await this.col.updateOne(
      {
        _id: doc._id,
        $or: [
          { [field]: { $exists: false } },
          { [field]: { $lt: new Date(now.getTime() - ALERT_EVERY_MS) } },
        ],
      },
      { $set: { [field]: now, ...(Object.keys(detail).length ? { [`alertDetail.${kind}`]: detail } : {}) } },
    );
    if (!r.modifiedCount) return;
    req.log.warn({ integration: doc._id.toHexString(), kind }, 'integration key alert');
    await this.note(doc, req, 'integration.alert', { kind, ...after });
  }

  /**
   * Expiry and per-key limits for one call made with this key: every bearer call, and every KYC file opened from
   * a link the key was given (`sensitive`). Throws 401 (expired) or 429 (with Retry-After).
   */
  async admit(
    doc: IntegrationClientDoc,
    req: FastifyRequest,
    sensitive: boolean,
    scope: IntegrationScope = 'staff',
  ): Promise<void> {
    const id = doc._id.toHexString();
    if (doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) {
      // One audit entry a minute per key, so a leaked expired key cannot flood the log.
      if ((await this.limiter.hit(`integration:expired:${id}`, 60)).count === 1)
        await this.note(doc, req, 'integration.key_expired', { expiresAt: doc.expiresAt.toISOString() });
      throw unauthenticated('Integration key has expired');
    }
    const rate: Rate = doc.rateLimit ?? {
      perSecond: this.config.INTEGRATION_KEY_RPS,
      burst: this.config.INTEGRATION_KEY_BURST,
    };
    this.pass(this.buckets.key.take(id, rate), scope, 'key');
    if (!sensitive) return;
    // Password reveals and KYC views stay on the shared counters: few calls, and they must hold across replicas.
    await this.countBulk(doc, req, 'bulk_sensitive', 'bulk');
    const maxH = this.config.INTEGRATION_SENSITIVE_PER_HOUR;
    const hour = await this.limiter.hit(`integration:sensitive-hour:${id}`, 3600);
    if (hour.count > maxH) {
      if (hour.count === maxH + 1)
        await this.note(doc, req, 'integration.sensitive_limited', { perHour: maxH });
      throw this.limited(scope, 'sensitive', hour.retryAfterSecs);
    }
    const max = this.config.INTEGRATION_SENSITIVE_PER_MIN;
    const s = await this.limiter.hit(`integration:sensitive:${id}`, 60);
    if (s.count > max) {
      if (s.count === max + 1) await this.note(doc, req, 'integration.sensitive_limited', { perMinute: max });
      throw this.limited(scope, 'sensitive', s.retryAfterSecs);
    }
  }

  private limited(scope: string, reason: string, retryAfterSecs: number, customer = false) {
    countRateLimited(scope, reason);
    return tooMany(retryAfterSecs, customer ? 'CUSTOMER_RATE_LIMITED' : 'TOO_MANY_ATTEMPTS');
  }

  private pass(t: Take, scope: string, reason: string) {
    if (!t.ok) throw this.limited(scope, reason, t.retryAfterSecs);
  }

  /** One call in the key's bulk window (sensitive calls and searches apart); past BULK_MAX the alert, hourly. */
  private async countBulk(
    doc: IntegrationClientDoc,
    req: FastifyRequest,
    kind: 'bulk_sensitive' | 'bulk_search',
    counter: string,
  ) {
    const bulk = await this.limiter.hit(`integration:${counter}:${doc._id.toHexString()}`, BULK_WINDOW_SECS);
    if (bulk.count > BULK_MAX)
      await this.alert(doc, kind, req, { calls: bulk.count, windowSecs: BULK_WINDOW_SECS });
  }

  /**
   * A route's own per-key limit (integration.perMinute / perSecond), search counting (integration.bulk), and the
   * per-customer limit on customers/:id routes. All before the handler, so a 404 (unknown id) still counts.
   */
  private async routeLimits(
    doc: IntegrationClientDoc,
    req: FastifyRequest,
    o: NonNullable<EndpointOptions['integration']>,
  ) {
    if (o.bulk) await this.countBulk(doc, req, 'bulk_search', 'bulk-search');
    const url = req.routeOptions.url ?? req.url;
    const route = `${req.method} ${url}`;
    const own: Rate | null = o.perSecond
      ? { perSecond: o.perSecond, burst: o.perSecond }
      : o.perMinute
        ? { perSecond: o.perMinute / 60, burst: o.perMinute }
        : null;
    if (own) this.pass(this.buckets.route.take(`${route}:${doc._id.toHexString()}`, own), o.scope, 'route');
    const id = (req.params as { id?: unknown } | undefined)?.id;
    if (!CUSTOMER_ROUTE.test(url) || typeof id !== 'string' || !OBJECT_ID.test(id)) return;
    // Keyed by the key's ISP too, so another ISP's calls (404 there) cannot use up this customer's budget.
    const c = this.buckets.customer.take(
      `${doc.tenantId.toHexString()}:${id.toLowerCase()}:${route}`,
      { perSecond: this.config.INTEGRATION_CUSTOMER_RPS, burst: this.config.INTEGRATION_CUSTOMER_BURST },
      CUSTOMER_COOLDOWN,
    );
    if (!c.ok) throw this.limited(o.scope, c.cooldown ? 'cooldown' : 'customer', c.retryAfterSecs, true);
  }

  /**
   * Remember the address (50 most recent; IPv6 by /64); a new one is audited (10 an hour per key at most) and
   * alerted (once an hour). Also keeps lastUsedAt fresh.
   */
  private async seen(c: Cached, addr: string, req: FastifyRequest): Promise<void> {
    const now = new Date();
    const ip = addressKey(addr);
    const known = c.doc.seen?.find((s) => s.ip === ip);
    if (known) {
      if (now.getTime() - known.lastAt.getTime() < TOUCH_EVERY_MS) return;
      known.lastAt = c.doc.lastUsedAt = now;
      void this.col
        .updateOne({ _id: c.doc._id, 'seen.ip': ip }, { $set: { 'seen.$.lastAt': now, lastUsedAt: now } })
        .catch((err: unknown) => req.log.warn({ err }, 'integration lastUsedAt update failed'));
      return;
    }
    const entry = { ip, firstAt: now, lastAt: now };
    c.doc.seen = [...(c.doc.seen ?? []), entry];
    c.doc.lastUsedAt = now;
    // The filter makes this atomic across API replicas: only the first call from a new address modifies.
    const r = await this.col.updateOne(
      { _id: c.doc._id, 'seen.ip': { $ne: ip } },
      {
        $push: { seen: { $each: [entry], $sort: { lastAt: 1 }, $slice: -SEEN_MAX } },
        $set: { lastUsedAt: now },
      },
    );
    if (!r.modifiedCount) return;
    const n = await this.limiter.hit(`integration:new-address:${c.doc._id.toHexString()}`, 3600);
    if (n.count <= NEW_ADDRESS_AUDITS_PER_HOUR)
      await this.note(c.doc, req, 'integration.new_address', {
        ip: addr,
        ...(ip !== addr ? { network: ip } : {}),
      });
    await this.alert(c.doc, 'new_address', req, { ip: addr });
  }

  async authenticate(
    req: FastifyRequest,
    opts: Pick<EndpointOptions, 'integration' | 'permission'>,
  ): Promise<AuthContext> {
    const auth = header(req, 'authorization');
    const key = auth?.startsWith('Bearer ') ? parseIntegrationKey(auth.slice(7).trim()) : null;
    if (!key) throw unauthenticated('Integration key required');
    const c = await this.client(key.keyId);
    const want = Buffer.from(c?.doc.keyHash ?? '0'.repeat(64), 'hex');
    const got = Buffer.from(hashIntegrationSecret(key.secret), 'hex');
    if (!c || !timingSafeEqual(want, got)) throw unauthenticated('Integration key not valid');
    const ip = clientIp(req.ip);
    // Owner decision: no IP lock unless INTEGRATION_IP_ALLOW_ENFORCED; then a key with an allow-list is held to it
    // on every route (an empty list means any address).
    if (this.config.INTEGRATION_IP_ALLOW_ENFORCED && c.allow && !allowed(c.allow, ip))
      throw forbidden('Calls from this address are not allowed for this key');

    const scopes = new Set(c.doc.scopes);
    const need = opts.integration?.scope ?? 'staff';
    if (!hasScope(scopes, need)) throw forbidden(`This key has no ${need} access`);

    const actorId = header(req, ACTOR_ID_HEADER);
    const actorName = header(req, ACTOR_NAME_HEADER)?.slice(0, 100);
    if (actorId !== undefined && !ACTOR_ID.test(actorId))
      throw new AppError(400, 'VALIDATION_FAILED', 'Bad X-Actor-Id');
    if (opts.integration?.actor && (!actorId || !actorName))
      throw new AppError(400, 'VALIDATION_FAILED', 'Name the signed-in user: X-Actor-Id and X-Actor-Name');
    const actor = actorId && actorName ? { id: actorId, name: actorName } : undefined;

    const sensitive =
      opts.integration?.sensitive === true ||
      (opts.permission !== undefined && SENSITIVE.has(opts.permission));
    await this.admit(c.doc, req, sensitive, need);
    if (opts.integration) await this.routeLimits(c.doc, req, opts.integration);
    if (opts.integration?.highImpact) await this.countHighImpact(c.doc, req);
    const reseller = opts.integration?.reseller
      ? this.resellerHeader(c.doc, req, opts.integration)
      : undefined;
    await this.seen(c, ip, req);

    const base: AuthContext = {
      userId: c.doc._id,
      tenantId: c.doc.tenantId,
      type: 'staff',
      name: actor ? `${c.doc.name} · ${actor.name}` : c.doc.name,
      permissions: new Set([...scopes].flatMap((s) => PERMISSIONS[s])),
      familyId: `integration:${c.doc._id.toHexString()}`,
      mfa: 'ok',
      scope: { kind: 'tenant', tenantId: c.doc.tenantId },
      integration: {
        clientId: c.doc._id,
        client: c.doc.name,
        scopes,
        ...(actor ? { actor } : {}),
        moneyCapPaise: c.doc.moneyCapPaisePerHour ?? this.config.INTEGRATION_MONEY_CAP_PAISE_PER_HOUR,
      },
    };
    return opts.integration?.reseller ? this.resellerContext(base, reseller) : base;
  }

  /** Every high-impact call (money, users, resellers, router setup, secrets) counts; past the max, an alert. */
  private async countHighImpact(doc: IntegrationClientDoc, req: FastifyRequest) {
    const r = await this.limiter.hit(
      `integration:high-impact:${doc._id.toHexString()}`,
      HIGH_IMPACT_WINDOW_SECS,
    );
    if (r.count > this.config.INTEGRATION_HIGH_IMPACT_MAX)
      await this.alert(doc, 'high_impact', req, { calls: r.count, windowSecs: HIGH_IMPACT_WINDOW_SECS });
  }

  /**
   * Before a money call: once the key moved its cap this hour, 429 MONEY_CAP_EXCEEDED (the first refusal of the
   * hour audited integration.money_capped; the money_cap alert at most hourly).
   */
  async moneyBefore(ctx: AuthContext, req: FastifyRequest, scope: string, aheadPaise = 0): Promise<void> {
    const id = ctx.integration!.clientId.toHexString();
    const cap = ctx.integration!.moneyCapPaise;
    const used = await this.limiter.peek(`integration:money:${id}`);
    // `aheadPaise`: what the call says it will move (a bulk renewal's total); it must fit in what is left.
    if (used.count < cap && used.count + aheadPaise <= cap) return;
    const doc = await this.col.findOne({ _id: ctx.integration!.clientId });
    if (doc) {
      if ((await this.limiter.hit(`integration:money-capped:${id}`, MONEY_WINDOW_SECS)).count === 1)
        await this.note(doc, req, 'integration.money_capped', { totalPaise: used.count, capPaise: cap });
      await this.alert(doc, 'money_cap', req, {
        totalPaise: used.count,
        capPaise: cap,
        windowSecs: MONEY_WINDOW_SECS,
      });
    }
    countRateLimited(scope, 'money_cap');
    throw new AppError(
      429,
      'MONEY_CAP_EXCEEDED',
      'This app key has moved as much money as it may this hour',
      { retryAfterSecs: used.retryAfterSecs, capPaise: cap },
      { 'retry-after': String(used.retryAfterSecs) },
    );
  }

  /** After a money call succeeded: its amount (from the service's result) counts toward the hour. */
  async moneyAfter(ctx: AuthContext, amountPaise: number): Promise<void> {
    if (amountPaise > 0)
      await this.limiter.hit(
        `integration:money:${ctx.integration!.clientId.toHexString()}`,
        MONEY_WINDOW_SECS,
        amountPaise,
      );
  }

  /**
   * X-Reseller-Id of a reseller route: 24-hex or 400; required for reseller keys, and for every write (staff too).
   * Counted per reseller per route (INTEGRATION_RESELLER_RPS) before any lookup. undefined: a staff key reading ISP-wide.
   */
  private resellerHeader(
    doc: IntegrationClientDoc,
    req: FastifyRequest,
    o: NonNullable<EndpointOptions['integration']>,
  ): ObjectId | undefined {
    const raw = header(req, RESELLER_ID_HEADER);
    if (raw !== undefined && !OBJECT_ID.test(raw))
      throw new AppError(400, 'VALIDATION_FAILED', 'Bad X-Reseller-Id');
    if (raw === undefined) {
      if (!doc.scopes.includes('staff') || o.reseller === 'write')
        throw new AppError(400, 'VALIDATION_FAILED', 'Name the reseller: X-Reseller-Id');
      return undefined;
    }
    const route = `${req.method} ${req.routeOptions.url ?? req.url}`;
    const r = this.buckets.reseller.take(`${doc.tenantId.toHexString()}:${raw.toLowerCase()}:${route}`, {
      perSecond: this.config.INTEGRATION_RESELLER_RPS,
      burst: this.config.INTEGRATION_RESELLER_RPS,
    });
    if (!r.ok) throw this.limited(o.scope, 'reseller', r.retryAfterSecs);
    return new ObjectId(raw);
  }

  /**
   * The reseller routes' context. With X-Reseller-Id: the panel's view-as derivation (reseller rights ∩ what the
   * reseller's chain allows; scope = its branch), refused when it or any reseller above it is not active (D4).
   * Without (staff key, reads only): ISP-wide reads.
   */
  private async resellerContext(base: AuthContext, id: ObjectId | undefined): Promise<AuthContext> {
    if (!id) return { ...base, permissions: new Set(STAFF_ISP_READS) };
    const { ctx, reseller } = await branchContext(
      this.mongo.db,
      this.sessions,
      { ...base, permissions: new Set(RESELLER_PERMISSIONS) },
      id,
    );
    const blocked = await this.mongo.db.collection<ResellerDoc>('resellers').findOne(
      {
        _id: { $in: [reseller._id, ...reseller.ancestors] },
        tenantId: base.tenantId!,
        status: { $ne: 'active' },
      },
      { projection: { _id: 1 } },
    );
    if (blocked) throw new AppError(403, 'RESELLER_SUSPENDED', 'This reseller or one above it is suspended');
    return ctx;
  }
}
