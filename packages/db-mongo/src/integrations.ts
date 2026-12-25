import { createHash } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import type { EncryptedField } from '@isp/shared';
import type { PlanDoc, ResellerDoc, SubscriberDoc, SubscriberStatus } from './types.js';

/**
 * Server-to-server access for the ISP's own apps (Samadhan support, Drishyam monitoring). A client belongs to one
 * ISP; its key is shown once and stored as a SHA-256 hash (the key is 256 random bits, so no salt or KDF is needed).
 * `customer` keys serve the customer app (verify, profile, live status); `staff` keys also reach staff-only data
 * (login failures, PPPoE password, KYC files, payments, resellers, events). `ops` keys may act on a customer
 * (disconnect, MAC reset) and nothing else: ops grants no read, and no other scope grants ops. `reseller` keys reach
 * only the reseller routes (integrations/reseller/...), acting inside the branch named by X-Reseller-Id; `staff` keys
 * reach those routes too. `reseller` and `ops` stay separate.
 */
export const INTEGRATION_SCOPES = ['customer', 'staff', 'ops', 'reseller'] as const;
export type IntegrationScope = (typeof INTEGRATION_SCOPES)[number];
/**
 * new_address: the key was used from an address not seen before; bulk_sensitive: many password/KYC calls;
 * bulk_search: many customer searches (counted apart from bulk_sensitive); high_impact: many money, user, reseller,
 * router or secret actions; money_cap: the key's money per hour ran out.
 */
export const INTEGRATION_ALERT_KINDS = [
  'new_address',
  'bulk_sensitive',
  'bulk_search',
  'high_impact',
  'money_cap',
] as const;
export type IntegrationAlertKind = (typeof INTEGRATION_ALERT_KINDS)[number];

export interface IntegrationClientDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  name: string;
  /** Public part of the key (`brk_<keyId>_<secret>`), used to find the client. */
  keyId: string;
  /** SHA-256 (hex) of the secret part. */
  keyHash: string;
  scopes: IntegrationScope[];
  /**
   * CIDRs the client's server calls from; a call from anywhere else is refused. Empty = any address, for every
   * route (password and KYC included): the owner's accepted risk, see docs/runbooks/integrations.md.
   */
  ipAllow: string[];
  /** After this the key is refused (optional). */
  expiresAt?: Date;
  /** This key's own all-routes limit (token bucket); absent = INTEGRATION_KEY_RPS / INTEGRATION_KEY_BURST. */
  rateLimit?: { perSecond: number; burst: number };
  /** Money this key may move per hour (paise); absent = INTEGRATION_MONEY_CAP_PAISE_PER_HOUR. */
  moneyCapPaisePerHour?: number;
  /** Addresses the key was used from: the 50 most recently used. A new one is audited and alerted. */
  seen?: { ip: string; firstAt: Date; lastAt: Date }[];
  /** When each alert last fired for this key (at most once an hour each); the workers export them to Prometheus. */
  alerts?: Partial<Record<IntegrationAlertKind, Date>>;
  /** What the last alert of each kind counted (shown in the alert text): calls or paise, and the window. */
  alertDetail?: Partial<Record<IntegrationAlertKind, Record<string, number>>>;
  webhook?: {
    url: string;
    /** HMAC-SHA256 signing secret (AAD `integration.webhook:<clientId>`). */
    secret: EncryptedField;
    /** Last event already queued for delivery. */
    cursor?: ObjectId;
    /** Event types sent to this webhook; absent = all (the replay feed always has all). */
    types?: IntegrationEventType[];
  };
  status: 'active' | 'disabled';
  lastUsedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  updatedBy: string;
}

export const INTEGRATION_EVENT_TYPES = [
  'subscriber.updated',
  'subscriber.status_changed',
  'subscriber.phone_changed',
  'subscriber.deleted',
  'payment.captured',
  'recharge.completed',
  'nas.down',
  'nas.up',
  'incident.opened',
  'incident.resolved',
  'auth.reject_burst',
  'customer.expiring',
  'wallet.low_balance',
  'wallet.frozen',
  'topup_request.created',
  'topup_request.decided',
  'reseller.suspended',
] as const;
export type IntegrationEventType = (typeof INTEGRATION_EVENT_TYPES)[number];

/** Kept 7 days (TTL): webhook retries stop after 24 h, replay (`GET /integrations/events`) reaches back a week. */
export interface IntegrationEventDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  type: IntegrationEventType;
  /** Idempotency key: the same fact never becomes two events. */
  key: string;
  subject: {
    type:
      'subscriber' | 'payment' | 'recharge' | 'nas' | 'incident' | 'wallet' | 'topup_request' | 'reseller';
    id: string;
  };
  /** Payload; never secrets (PPPoE password, KYC links). */
  data: Record<string, unknown>;
  createdAt: Date;
}

export interface WebhookDeliveryDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  clientId: ObjectId;
  eventId: ObjectId;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  nextAttemptAt: Date;
  lastStatus?: number;
  lastError?: string;
  deliveredAt?: Date;
  createdAt: Date;
}

/** A router that stopped sending accounting while it had customers online (RADIUS silence). */
export interface IncidentDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  kind: 'nas_down';
  status: 'open' | 'resolved';
  nasId: ObjectId;
  nasName: string;
  nasIp: string;
  /** Last packet seen from the router before the silence. */
  startedAt: Date;
  detectedAt: Date;
  resolvedAt?: Date;
  /** Subscribers with a session open on the router when it went silent (first MAX_AFFECTED). */
  affected: ObjectId[];
  affectedCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface NasHealthDoc {
  /** nas_devices._id */
  _id: ObjectId;
  tenantId: ObjectId;
  status: 'up' | 'likely_down' | 'unknown';
  since: Date;
  checkedAt: Date;
  openSessions: number;
  lastPacketAt?: Date;
  incidentId?: ObjectId;
}

/** What the last subscriber event said, so the next sweep only reports real changes. */
export interface IntegrationSubscriberStateDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  version: number;
  status: string;
  expired: boolean;
  phone: string;
  digest: string;
  updatedAt: Date;
}

export const integrationClients = (db: Db) => db.collection<IntegrationClientDoc>('integration_clients');

/** Who an app token was issued to: a signed-in person (users._id) or a named service. */
export type AppTokenSubject = { type: 'user'; userId: ObjectId } | { type: 'service'; name: string };

/**
 * Short-lived, withdrawable token of one app (integration client) for a person or service, in one company.
 * Only the SHA-256 of the token is stored (256 random bits). Removed by TTL once expired.
 */
export interface AppTokenDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  /** The app. */
  clientId: ObjectId;
  subject: AppTokenSubject;
  /** The company: a reseller and its branch; null = the whole ISP. */
  resellerId: ObjectId | null;
  tokenHash: string;
  expiresAt: Date;
  withdrawnAt?: Date;
  createdAt: Date;
}

export const appTokens = (db: Db) => db.collection<AppTokenDoc>('app_tokens');

/** One money/link POST of an app key, by Idempotency-Key (TTL 48 h): replayed, or 422 for a different request. */
export interface IntegrationIdempotencyDoc {
  /** SHA-256 of key id, route and Idempotency-Key. */
  _id: string;
  clientId: ObjectId;
  route: string;
  /** SHA-256 of the request (params, query, body, reseller, actor). */
  hash: string;
  state: 'pending' | 'done';
  body?: unknown;
  createdAt: Date;
  expiresAt: Date;
}
export const integrationIdempotency = (db: Db) =>
  db.collection<IntegrationIdempotencyDoc>('integration_idempotency');

export const integrationWalletState = (db: Db) =>
  db.collection<IntegrationWalletStateDoc>('integration_wallet_state');

/** Last seen wallet state, so wallet.low_balance / wallet.frozen fire once per crossing. */
export interface IntegrationWalletStateDoc {
  /** wallets._id */
  _id: ObjectId;
  tenantId: ObjectId;
  low: boolean;
  frozen: boolean;
  updatedAt: Date;
}
export const integrationEvents = (db: Db) => db.collection<IntegrationEventDoc>('integration_events');
export const webhookDeliveries = (db: Db) => db.collection<WebhookDeliveryDoc>('webhook_deliveries');
export const incidents = (db: Db) => db.collection<IncidentDoc>('incidents');
export const nasHealth = (db: Db) => db.collection<NasHealthDoc>('nas_health');
export const integrationSubscriberState = (db: Db) =>
  db.collection<IntegrationSubscriberStateDoc>('integration_subscriber_state');

export const INTEGRATION_EVENT_TTL_SECS = 7 * 86_400;
export const MAX_AFFECTED = 5000;

export const hashIntegrationSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** `brk_<keyId>_<secret>` → parts; null when the shape is wrong. */
export function parseIntegrationKey(key: string): { keyId: string; secret: string } | null {
  const m = /^brk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/.exec(key);
  return m ? { keyId: m[1]!, secret: m[2]! } : null;
}

/** ISPs with at least one active client: only they get events (nobody else would read them). */
export async function integratedTenants(db: Db): Promise<ObjectId[]> {
  return (await integrationClients(db).distinct('tenantId', { status: 'active' })) as ObjectId[];
}

/** Records an event once per key; false when it already existed. */
export async function publishEvent(
  db: Db,
  e: Omit<IntegrationEventDoc, '_id' | 'createdAt'> & { createdAt?: Date },
): Promise<boolean> {
  try {
    await integrationEvents(db).insertOne({ _id: new ObjectId(), createdAt: new Date(), ...e });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

export const maskedAadhaar = (last4: string | undefined) => (last4 ? `XXXX-XXXX-${last4}` : null);

export const isExpired = (s: Pick<SubscriberDoc, 'billingType' | 'expiresAt'>, now = new Date()) =>
  s.billingType === 'prepaid' && (!s.expiresAt || s.expiresAt <= now);

export interface CustomerProfile {
  subscriberId: string;
  tenantId: string;
  customerNo: string;
  name: string;
  phone: string;
  altPhone: string | null;
  email: string | null;
  address: {
    line1: string;
    line2: string | null;
    city: string;
    district: string | null;
    state: string;
    pincode: string;
    lat: number | null;
    lng: number | null;
  };
  popName: string | null;
  username: string | null;
  connectionType: 'pppoe' | 'hotspot' | 'static';
  billingType: 'prepaid' | 'postpaid';
  status: SubscriberStatus;
  suspendReason: string | null;
  expired: boolean;
  expiresAt: string | null;
  plan: { id: string; name: string; downloadKbps: number; uploadKbps: number; validityDays: number } | null;
  reseller: { id: string; code: string; name: string } | null;
  staticIp: string | null;
  macLock: string | null;
  kyc: { status: 'pending' | 'verified' | 'rejected'; cafNo: string | null; aadhaar: string | null };
  activatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Full customer profiles for the support app, with plans and resellers fetched in one query each. */
export async function customerProfiles(db: Db, subs: SubscriberDoc[], now = new Date()) {
  const planIds = [...new Set(subs.flatMap((s) => (s.planId ? [s.planId.toHexString()] : [])))];
  const resellerIds = [...new Set(subs.flatMap((s) => (s.resellerId ? [s.resellerId.toHexString()] : [])))];
  const [plans, resellers] = await Promise.all([
    planIds.length
      ? db
          .collection<PlanDoc>('plans')
          .find(
            { _id: { $in: planIds.map((i) => new ObjectId(i)) } },
            { projection: { name: 1, downloadKbps: 1, uploadKbps: 1, validityDays: 1 } },
          )
          .toArray()
      : [],
    resellerIds.length
      ? db
          .collection<ResellerDoc>('resellers')
          .find(
            { _id: { $in: resellerIds.map((i) => new ObjectId(i)) } },
            { projection: { code: 1, name: 1 } },
          )
          .toArray()
      : [],
  ]);
  const planOf = new Map(plans.map((p) => [p._id.toHexString(), p]));
  const resellerOf = new Map(resellers.map((r) => [r._id.toHexString(), r]));
  return subs.map((s): CustomerProfile => {
    const p = s.planId ? planOf.get(s.planId.toHexString()) : undefined;
    const r = s.resellerId ? resellerOf.get(s.resellerId.toHexString()) : undefined;
    return {
      subscriberId: s._id.toHexString(),
      tenantId: s.tenantId.toHexString(),
      customerNo: s.customerNo,
      name: s.name,
      phone: s.phone,
      altPhone: s.altPhone ?? null,
      email: s.email ?? null,
      address: {
        line1: s.address.line1,
        line2: s.address.line2 ?? null,
        city: s.address.city,
        district: s.address.district ?? null,
        state: s.address.state,
        pincode: s.address.pincode,
        lat: s.address.lat ?? null,
        lng: s.address.lng ?? null,
      },
      popName: s.network.popName ?? null,
      username: s.username ?? null,
      connectionType: s.connectionType ?? 'pppoe',
      billingType: s.billingType,
      status: s.status,
      suspendReason: s.suspendReason ?? null,
      expired: isExpired(s, now),
      expiresAt: s.expiresAt?.toISOString() ?? null,
      plan: p
        ? {
            id: p._id.toHexString(),
            name: p.name,
            downloadKbps: p.downloadKbps,
            uploadKbps: p.uploadKbps,
            validityDays: p.validityDays,
          }
        : null,
      reseller: r ? { id: r._id.toHexString(), code: r.code, name: r.name } : null,
      staticIp: s.network.staticIp ?? null,
      macLock: s.network.macLock ?? null,
      kyc: {
        status: s.kyc.status,
        cafNo: s.kyc.cafNo ?? null,
        aadhaar: maskedAadhaar(s.kyc.aadhaarLast4),
      },
      activatedAt: s.activatedAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    };
  });
}

/** Stable fingerprint of what the support app stores, so unchanged saves produce no event. */
export function profileDigest(p: CustomerProfile): string {
  const stable: Partial<CustomerProfile> = { ...p };
  delete stable.updatedAt;
  delete stable.expired;
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}
