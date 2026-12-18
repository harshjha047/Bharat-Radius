import { createHmac } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import type pg from 'pg';
import type { Logger } from 'pino';
import {
  MAX_AFFECTED,
  USERNAME_COLLATION,
  customerProfiles,
  incidents,
  integratedTenants,
  integrationClients,
  integrationEvents,
  integrationSubscriberState,
  integrationWalletState,
  isExpired,
  isUnlimited,
  nasHealth,
  profileDigest,
  publishEvent,
  webhookDeliveries,
  type IncidentDoc,
  type IntegrationClientDoc,
  type IntegrationEventDoc,
  type IntegrationSubscriberStateDoc,
  type NasDeviceDoc,
  type NasHealthDoc,
  type PaymentDoc,
  type AuditLogDoc,
  type RechargeDoc,
  type SubscriberDoc,
  type TopupRequestDoc,
  type WalletDoc,
} from '@isp/db-mongo';
import type { FieldCrypto } from '@isp/shared';

export interface IntegrationOptions {
  /** A router is "likely down" after this long without accounting while customers were online on it. */
  silenceSecs: number;
  /** Refused logins of one customer within rejectWindowSecs that raise auth.reject_burst. */
  rejectBurst: number;
  rejectWindowSecs: number;
  /** customer.expiring fires as a prepaid expiry comes within each of these many days (e.g. 7, 3, 1). */
  expiringDays: readonly number[];
  fetch?: typeof fetch;
}

const DAY_MS = 86_400_000;

/** Re-read this much before the last sweep: transactions commit after their updatedAt stamp. */
const OVERLAP_MS = 60_000;
/** First sweep after start (no cursor yet) looks back this far. */
const FIRST_LOOKBACK_MS = 10 * 60_000;
const SWEEP_LIMIT = 2000;
const FANOUT_LIMIT = 500;
const SEND_LIMIT = 100;
const SEND_CONCURRENCY = 5;
const SEND_TIMEOUT_MS = 10_000;
/** Deliveries are retried for a day; after that the app replays them from GET /integrations/events. */
const RETRY_FOR_MS = 24 * 3600_000;

export const SIGNATURE_HEADER = 'x-bharatradius-signature';

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, the Stripe-style scheme apps already know. */
export function signWebhook(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${mac}`;
}

/** 30 s, 1 min, 2 min … capped at 1 h. */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3600_000);

export interface SubscriberChange {
  type:
    'subscriber.updated' | 'subscriber.status_changed' | 'subscriber.phone_changed' | 'subscriber.deleted';
  key: string;
  data: Record<string, unknown>;
}

/** Events for one subscriber against what was last reported (pure; the sweep stores the new state). */
export function subscriberChanges(
  s: Pick<
    SubscriberDoc,
    '_id' | 'status' | 'phone' | 'version' | 'suspendReason' | 'expiresAt' | 'customerNo'
  >,
  expired: boolean,
  digest: string,
  prev: Pick<IntegrationSubscriberStateDoc, 'status' | 'expired' | 'phone' | 'digest'> | null,
  profile: Record<string, unknown>,
): SubscriberChange[] {
  const id = s._id.toHexString();
  if (s.status === 'deleted') {
    return prev?.status === 'deleted'
      ? []
      : [
          {
            type: 'subscriber.deleted',
            key: `subscriber.deleted:${id}`,
            data: { subscriberId: id, customerNo: s.customerNo },
          },
        ];
  }
  const out: SubscriberChange[] = [];
  if (prev && (prev.status !== s.status || prev.expired !== expired)) {
    out.push({
      type: 'subscriber.status_changed',
      key: `subscriber.status_changed:${id}:${s.version}:${s.status}:${expired}`,
      data: {
        subscriberId: id,
        from: { status: prev.status, expired: prev.expired },
        to: {
          status: s.status,
          expired,
          suspendReason: s.suspendReason ?? null,
          expiresAt: s.expiresAt?.toISOString() ?? null,
        },
      },
    });
  }
  if (prev && prev.phone !== s.phone) {
    out.push({
      type: 'subscriber.phone_changed',
      key: `subscriber.phone_changed:${id}:${s.version}`,
      data: { subscriberId: id, from: prev.phone, to: s.phone },
    });
  }
  if (!prev || prev.digest !== digest) {
    out.push({
      type: 'subscriber.updated',
      key: `subscriber.updated:${id}:${s.version}:${digest.slice(0, 16)}`,
      data: { subscriberId: id, profile },
    });
  }
  return out;
}

interface CursorDoc {
  _id: string;
  at: Date;
}

/**
 * Events for the ISP's apps (Samadhan, Drishyam) and their webhook delivery. Every job is a sweep over recent
 * changes with an idempotency key per fact, so a crash, a re-run or two replicas never send one fact twice.
 */
export class IntegrationJobs {
  private readonly fetch: typeof fetch;

  constructor(
    private readonly pool: pg.Pool,
    private readonly db: Db,
    private readonly crypto: FieldCrypto,
    private readonly log: Logger,
    private readonly opts: IntegrationOptions,
  ) {
    this.fetch = opts.fetch ?? globalThis.fetch;
  }

  private cursors() {
    return this.db.collection<CursorDoc>('integration_cursors');
  }

  private async window(name: string, now: Date): Promise<Date> {
    const c = await this.cursors().findOne({ _id: name });
    return new Date((c?.at.getTime() ?? now.getTime() - FIRST_LOOKBACK_MS) - OVERLAP_MS);
  }

  private async advance(name: string, at: Date) {
    await this.cursors().updateOne({ _id: name }, { $set: { at } }, { upsert: true });
  }

  /** Profile, status, phone and deletion changes (any write path: panel, import, billing jobs, recharges). */
  async subscribers(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    const from = await this.window('subscribers', now);
    const subs = this.db.collection<SubscriberDoc>('subscribers');
    const [changed, crossed] = await Promise.all([
      subs
        .find(
          { tenantId: { $in: tenants }, updatedAt: { $gt: from } },
          { sort: { updatedAt: 1 }, limit: SWEEP_LIMIT },
        )
        .toArray(),
      // Validity running out changes nothing in the document; it still changes what the customer sees.
      subs
        .find(
          { tenantId: { $in: tenants }, status: 'active', expiresAt: { $gt: from, $lte: now } },
          { limit: SWEEP_LIMIT },
        )
        .toArray(),
    ]);
    const byId = new Map([...changed, ...crossed].map((s) => [s._id.toHexString(), s]));
    const docs = [...byId.values()];
    let events = 0;
    if (docs.length) {
      const [profiles, states] = await Promise.all([
        customerProfiles(this.db, docs, now),
        integrationSubscriberState(this.db)
          .find({ _id: { $in: docs.map((d) => d._id) } })
          .toArray(),
      ]);
      const prevOf = new Map(states.map((x) => [x._id.toHexString(), x]));
      for (const [i, s] of docs.entries()) {
        const profile = profiles[i]!;
        const expired = isExpired(s, now);
        const digest = profileDigest(profile);
        const prev = prevOf.get(s._id.toHexString()) ?? null;
        for (const c of subscriberChanges(
          s,
          expired,
          digest,
          prev,
          profile as unknown as Record<string, unknown>,
        )) {
          if (
            await publishEvent(this.db, {
              tenantId: s.tenantId,
              type: c.type,
              key: c.key,
              subject: { type: 'subscriber', id: s._id.toHexString() },
              data: c.data,
            })
          )
            events++;
        }
        await integrationSubscriberState(this.db).updateOne(
          { _id: s._id },
          {
            $set: {
              tenantId: s.tenantId,
              version: s.version,
              status: s.status,
              expired,
              phone: s.phone,
              digest,
              updatedAt: now,
            },
          },
          { upsert: true },
        );
      }
    }
    const full = changed.length === SWEEP_LIMIT;
    await this.advance('subscribers', full ? changed.at(-1)!.updatedAt : now);
    return { checked: docs.length, events };
  }

  /** Captured payments and recharges (closes billing tickets in the support app). */
  async money(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    const from = await this.window('money', now);
    const [pays, rchs] = await Promise.all([
      this.db
        .collection<PaymentDoc>('payments')
        .find(
          { tenantId: { $in: tenants }, status: 'captured', capturedAt: { $gt: from } },
          { limit: SWEEP_LIMIT },
        )
        .toArray(),
      this.db
        .collection<RechargeDoc>('recharges')
        .find(
          { tenantId: { $in: tenants }, status: 'SUCCESS', rechargeDate: { $gt: from } },
          { limit: SWEEP_LIMIT },
        )
        .toArray(),
    ]);
    let events = 0;
    for (const p of pays) {
      if (
        await publishEvent(this.db, {
          tenantId: p.tenantId,
          type: 'payment.captured',
          key: `payment.captured:${p._id.toHexString()}`,
          subject: { type: 'payment', id: p._id.toHexString() },
          data: {
            paymentId: p._id.toHexString(),
            subscriberId: p.subscriberId.toHexString(),
            amountPaise: p.amountPaise,
            method: p.method,
            purpose: p.purpose.type,
            invoiceId: p.invoiceId?.toHexString() ?? null,
            rechargeId: p.rechargeId?.toHexString() ?? null,
            receiptNo: p.receiptNo ?? null,
            gatewayPaymentId: p.gateway?.paymentId ?? null,
            capturedAt: p.capturedAt?.toISOString() ?? null,
          },
        })
      )
        events++;
    }
    for (const r of rchs) {
      if (
        await publishEvent(this.db, {
          tenantId: r.tenantId,
          type: 'recharge.completed',
          key: `recharge.completed:${r._id.toHexString()}`,
          subject: { type: 'recharge', id: r._id.toHexString() },
          data: {
            rechargeId: r._id.toHexString(),
            subscriberId: r.subscriberId.toHexString(),
            planId: r.planId.toHexString(),
            channel: r.channel,
            customerPricePaise: r.customerPricePaise,
            taxPaise: r.taxPaise,
            quantity: r.quantity ?? 1,
            oldExpiresAt: r.oldExpiresAt?.toISOString() ?? null,
            newExpiresAt: r.newExpiresAt.toISOString(),
            rechargeDate: r.rechargeDate.toISOString(),
          },
        })
      )
        events++;
    }
    await this.advance('money', now);
    return { payments: pays.length, recharges: rchs.length, events };
  }

  private async subscriberIds(tenantId: ObjectId, usernames: string[]): Promise<ObjectId[]> {
    if (!usernames.length) return [];
    const rows = await this.db
      .collection<SubscriberDoc>('subscribers')
      .find(
        { tenantId, username: { $in: usernames } },
        { projection: { _id: 1 }, collation: USERNAME_COLLATION, limit: MAX_AFFECTED },
      )
      .toArray();
    return rows.map((r) => r._id);
  }

  /**
   * RADIUS silence: a router with sessions open whose newest accounting update is older than silenceSecs has
   * stopped talking (routers send interim updates every few minutes and a Stop when a customer drops). The
   * incident ends when a newer packet arrives from it.
   */
  async nas(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    const routers = await this.db
      .collection<NasDeviceDoc>('nas_devices')
      .find(
        { tenantId: { $in: tenants }, status: 'active', ip: { $type: 'string' } },
        { projection: { tenantId: 1, name: 1, ip: 1 } },
      )
      .toArray();
    if (!routers.length) return { routers: 0 };
    const { rows } = await this.pool.query<{ ip: string; open: number; last: Date }>(
      `SELECT host(nasipaddress) AS ip, count(*)::int AS open, max(acctupdatetime) AS last
         FROM radacct
        WHERE acctstoptime IS NULL AND nasipaddress = ANY($1::inet[])
        GROUP BY nasipaddress`,
      [routers.map((r) => r.ip!)],
    );
    const liveOf = new Map(rows.map((r) => [r.ip, r]));
    const [open, health] = await Promise.all([
      incidents(this.db)
        .find({ tenantId: { $in: tenants }, kind: 'nas_down', status: 'open' })
        .toArray(),
      nasHealth(this.db)
        .find({ _id: { $in: routers.map((r) => r._id) } })
        .toArray(),
    ]);
    const incidentOf = new Map(open.map((i) => [i.nasId.toHexString(), i]));
    const healthOf = new Map(health.map((h) => [h._id.toHexString(), h]));
    // An ISP with a longer interim interval gets a longer silence (two missed updates plus slack, at least).
    const interims = await this.pool.query<{ external_id: string; interim_interval: number }>(
      'SELECT external_id, interim_interval FROM tenants WHERE external_id = ANY($1::text[])',
      [tenants.map((t) => t.toHexString())],
    );
    const silenceOf = new Map(
      interims.rows.map((t) => [
        t.external_id.trim(),
        Math.max(this.opts.silenceSecs, 2 * t.interim_interval + 120) * 1000,
      ]),
    );
    let opened = 0;
    let resolved = 0;

    for (const r of routers) {
      const key = r._id.toHexString();
      const live = liveOf.get(r.ip!);
      const inc = incidentOf.get(key);
      let status: NasHealthDoc['status'] = live ? 'up' : 'unknown';
      let incidentId: ObjectId | undefined;
      let since: Date | undefined;

      if (inc) {
        if (live && live.last.getTime() > inc.startedAt.getTime() + 1000) {
          await incidents(this.db).updateOne(
            { _id: inc._id, status: 'open' },
            { $set: { status: 'resolved', resolvedAt: now, updatedAt: now } },
          );
          await this.incidentEvent('nas.up', 'incident.resolved', {
            ...inc,
            status: 'resolved',
            resolvedAt: now,
          });
          resolved++;
          since = now;
        } else {
          status = 'likely_down';
          incidentId = inc._id;
        }
      } else if (
        live &&
        live.last.getTime() <
          now.getTime() - (silenceOf.get(r.tenantId.toHexString()) ?? this.opts.silenceSecs * 1000)
      ) {
        const names = (
          await this.pool.query<{ username: string }>(
            `SELECT DISTINCT username FROM radacct WHERE acctstoptime IS NULL AND nasipaddress = $1::inet`,
            [r.ip],
          )
        ).rows.map((x) => x.username);
        const affected = await this.subscriberIds(r.tenantId, names);
        const doc: IncidentDoc = {
          _id: new ObjectId(),
          tenantId: r.tenantId,
          kind: 'nas_down',
          status: 'open',
          nasId: r._id,
          nasName: r.name,
          nasIp: r.ip!,
          startedAt: live.last,
          detectedAt: now,
          affected: affected.slice(0, MAX_AFFECTED),
          affectedCount: Math.max(affected.length, live.open),
          createdAt: now,
          updatedAt: now,
        };
        await incidents(this.db).insertOne(doc);
        await this.incidentEvent('nas.down', 'incident.opened', doc);
        opened++;
        status = 'likely_down';
        incidentId = doc._id;
        since = live.last;
      }

      const prev = healthOf.get(key);
      await nasHealth(this.db).updateOne(
        { _id: r._id },
        {
          $set: {
            tenantId: r.tenantId,
            status,
            since: since ?? (prev && prev.status === status ? prev.since : now),
            checkedAt: now,
            openSessions: live?.open ?? 0,
            ...(live ? { lastPacketAt: live.last } : {}),
            ...(incidentId ? { incidentId } : {}),
          },
          ...(incidentId ? {} : { $unset: { incidentId: '' as const } }),
        },
        { upsert: true },
      );
    }
    return { routers: routers.length, opened, resolved };
  }

  private async incidentEvent(
    nasType: 'nas.down' | 'nas.up',
    incType: 'incident.opened' | 'incident.resolved',
    i: IncidentDoc,
  ) {
    const id = i._id.toHexString();
    const data = {
      incidentId: id,
      kind: i.kind,
      status: i.status,
      nas: { id: i.nasId.toHexString(), name: i.nasName, ip: i.nasIp },
      startedAt: i.startedAt.toISOString(),
      detectedAt: i.detectedAt.toISOString(),
      resolvedAt: i.resolvedAt?.toISOString() ?? null,
      affectedCount: i.affectedCount,
      affectedSubscriberIds: i.affected.map((a) => a.toHexString()),
    };
    await publishEvent(this.db, {
      tenantId: i.tenantId,
      type: nasType,
      key: `${nasType}:${id}`,
      subject: { type: 'nas', id: i.nasId.toHexString() },
      data,
    });
    await publishEvent(this.db, {
      tenantId: i.tenantId,
      type: incType,
      key: `${incType}:${id}`,
      subject: { type: 'incident', id },
      data,
    });
  }

  /** A customer refused again and again (wrong password, MAC lock, expired …): staff can call before they do. */
  async rejects(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    const pgT = await this.pool.query<{ id: number; external_id: string }>(
      'SELECT id, external_id FROM tenants WHERE external_id = ANY($1::text[])',
      [tenants.map((t) => t.toHexString())],
    );
    if (!pgT.rows.length) return { tenants: 0 };
    const mongoOf = new Map(pgT.rows.map((r) => [r.id, new ObjectId(r.external_id.trim())]));
    const { rows } = await this.pool.query<{
      tenant_id: number;
      username: string;
      n: number;
      last: Date;
      reasons: (string | null)[];
    }>(
      `SELECT tenant_id, lower(username) AS username, count(*)::int AS n, max(authdate) AS last,
              array_agg(DISTINCT reason) AS reasons
         FROM radpostauth
        WHERE tenant_id = ANY($1::int[]) AND reply <> 'Access-Accept'
          AND authdate > $2::timestamptz - make_interval(secs => $3::int) AND authdate <= $2::timestamptz
        GROUP BY tenant_id, lower(username)
       HAVING count(*) >= $4`,
      [pgT.rows.map((r) => r.id), now, this.opts.rejectWindowSecs, this.opts.rejectBurst],
    );
    let events = 0;
    for (const r of rows) {
      const tenantId = mongoOf.get(r.tenant_id)!;
      const [sid] = await this.subscriberIds(tenantId, [r.username]);
      if (!sid) continue;
      const bucket = Math.floor(r.last.getTime() / 1000 / this.opts.rejectWindowSecs);
      if (
        await publishEvent(this.db, {
          tenantId,
          type: 'auth.reject_burst',
          key: `auth.reject_burst:${sid.toHexString()}:${bucket}`,
          subject: { type: 'subscriber', id: sid.toHexString() },
          data: {
            subscriberId: sid.toHexString(),
            username: r.username,
            count: r.n,
            windowSecs: this.opts.rejectWindowSecs,
            lastAt: r.last.toISOString(),
            reasons: r.reasons.filter((x): x is string => !!x),
          },
        })
      )
        events++;
    }
    return { bursts: rows.length, events };
  }

  /**
   * customer.expiring: a prepaid customer's expiry has come within one of opts.expiringDays (7, 3, 1). Each
   * threshold is found when it is crossed (window since the last sweep), so a customer gets one event per expiry
   * per threshold (key), a renewal (new expiry) starts again, and nothing is rescanned every run.
   */
  async expiring(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    const from = await this.window('expiring', now);
    const days = [...this.opts.expiringDays].sort((a, b) => a - b);
    const subs = this.db.collection<SubscriberDoc>('subscribers');
    const base = { tenantId: { $in: tenants }, status: 'active' as const, billingType: 'prepaid' as const };
    const projection = { _id: 1, tenantId: 1, expiresAt: 1, planId: 1 };
    let events = 0;
    const publish = async (
      s: Pick<SubscriberDoc, '_id' | 'tenantId' | 'expiresAt' | 'planId'>,
      d: number,
    ) => {
      const at = s.expiresAt!.toISOString();
      if (
        await publishEvent(this.db, {
          tenantId: s.tenantId,
          type: 'customer.expiring',
          key: `customer.expiring:${s._id.toHexString()}:${at}:${d}`,
          subject: { type: 'subscriber', id: s._id.toHexString() },
          data: {
            subscriberId: s._id.toHexString(),
            expiresAt: at,
            withinDays: d,
            planId: s.planId?.toHexString() ?? null,
          },
        })
      )
        events++;
    };
    // Thresholds crossed since the last sweep.
    for (const d of days) {
      const lo = Math.max(now.getTime(), from.getTime() + d * DAY_MS);
      const crossed = subs.find(
        { ...base, expiresAt: { $gt: new Date(lo), $lte: new Date(now.getTime() + d * DAY_MS) } },
        { projection },
      );
      for await (const s of crossed) await publish(s, d);
    }
    // New or renewed customers whose expiry is already inside a threshold: the nearest one.
    const changed = subs.find(
      {
        ...base,
        updatedAt: { $gt: from },
        expiresAt: { $gt: now, $lte: new Date(now.getTime() + days.at(-1)! * DAY_MS) },
      },
      { projection },
    );
    for await (const s of changed) {
      const left = s.expiresAt!.getTime() - now.getTime();
      await publish(
        s,
        days.find((d) => left <= d * DAY_MS)!,
      );
    }
    await this.advance('expiring', now);
    return { events };
  }

  /**
   * Reseller wallets, top-up requests and suspensions: wallet.low_balance / wallet.frozen once per crossing (a
   * state flip only one sweeper wins), topup_request.created / .decided, reseller.suspended (from its audit entry).
   */
  async branch(now = new Date()): Promise<Record<string, number>> {
    const tenants = await integratedTenants(this.db);
    if (!tenants.length) return { tenants: 0 };
    let events = 0;
    const wallets = await this.db
      .collection<WalletDoc>('wallets')
      .find(
        { tenantId: { $in: tenants }, ownerType: 'reseller' },
        {
          projection: {
            tenantId: 1,
            ownerId: 1,
            walletType: 1,
            balancePaise: 1,
            lowBalanceThresholdPaise: 1,
            isActive: 1,
            frozen: 1,
          },
        },
      )
      .toArray();
    const state = integrationWalletState(this.db);
    for (const w of wallets) {
      const low = w.isActive && !isUnlimited(w) && w.balancePaise <= w.lowBalanceThresholdPaise;
      for (const [field, on, type] of [
        ['low', low, 'wallet.low_balance'],
        ['frozen', w.frozen, 'wallet.frozen'],
      ] as const) {
        // Flip the remembered state; only the sweep that flips it to true publishes.
        const r = await state
          .updateOne(
            { _id: w._id, [field]: { $ne: on } },
            { $set: { [field]: on, tenantId: w.tenantId, updatedAt: now } },
            { upsert: true },
          )
          .catch((err: unknown) => {
            if ((err as { code?: number }).code === 11000) return { modifiedCount: 0, upsertedCount: 0 };
            throw err;
          });
        if (!on || !(r.modifiedCount || r.upsertedCount)) continue;
        if (
          await publishEvent(this.db, {
            tenantId: w.tenantId,
            type,
            key: `${type}:${w._id.toHexString()}:${now.toISOString()}`,
            subject: { type: 'wallet', id: w._id.toHexString() },
            data: {
              walletId: w._id.toHexString(),
              resellerId: w.ownerId.toHexString(),
              ...(type === 'wallet.low_balance'
                ? { balancePaise: w.balancePaise, thresholdPaise: w.lowBalanceThresholdPaise }
                : {}),
            },
          })
        )
          events++;
      }
    }

    const from = await this.window('branch', now);
    const topups = this.db.collection<TopupRequestDoc>('topup_requests');
    const [created, decided] = await Promise.all([
      topups.find({ tenantId: { $in: tenants }, createdAt: { $gt: from } }, { limit: SWEEP_LIMIT }).toArray(),
      topups.find({ tenantId: { $in: tenants }, decidedAt: { $gt: from } }, { limit: SWEEP_LIMIT }).toArray(),
    ]);
    const topupData = (t: TopupRequestDoc) => ({
      topupRequestId: t._id.toHexString(),
      walletId: t.walletId.toHexString(),
      resellerId: t.resellerId.toHexString(),
      amountPaise: t.amountPaise,
      status: t.status,
    });
    for (const [list, type] of [
      [created, 'topup_request.created'],
      [decided, 'topup_request.decided'],
    ] as const)
      for (const t of list)
        if (
          await publishEvent(this.db, {
            tenantId: t.tenantId,
            type,
            key: `${type}:${t._id.toHexString()}`,
            subject: { type: 'topup_request', id: t._id.toHexString() },
            data: topupData(t),
          })
        )
          events++;

    const suspended = await this.db
      .collection<AuditLogDoc>('audit_logs')
      .find(
        {
          tenantId: { $in: tenants },
          action: 'reseller.suspend',
          _id: { $gt: ObjectId.createFromTime(from.getTime() / 1000) },
        },
        { limit: SWEEP_LIMIT, projection: { tenantId: 1, entity: 1, createdAt: 1 } },
      )
      .toArray();
    for (const a of suspended)
      if (
        a.tenantId &&
        a.entity.id &&
        (await publishEvent(this.db, {
          tenantId: a.tenantId,
          type: 'reseller.suspended',
          key: `reseller.suspended:${a._id.toHexString()}`,
          subject: { type: 'reseller', id: a.entity.id },
          data: { resellerId: a.entity.id, at: a.createdAt.toISOString() },
        }))
      )
        events++;
    await this.advance('branch', now);
    return {
      wallets: wallets.length,
      topups: created.length + decided.length,
      suspended: suspended.length,
      events,
    };
  }

  /** Queues new events per webhook, then sends what is due (signed, retried with backoff for 24 h). */
  async webhooks(now = new Date()): Promise<Record<string, number>> {
    const clients = await integrationClients(this.db)
      .find({ status: 'active', webhook: { $exists: true } })
      .toArray();
    let queued = 0;
    for (const c of clients) {
      const evs = await integrationEvents(this.db)
        .find(
          { tenantId: c.tenantId, ...(c.webhook!.cursor ? { _id: { $gt: c.webhook!.cursor } } : {}) },
          { sort: { _id: 1 }, limit: FANOUT_LIMIT, projection: { _id: 1, type: 1 } },
        )
        .toArray();
      if (!evs.length) continue;
      // The key's type filter (absent = all); the cursor still moves past the skipped ones.
      const want = c.webhook!.types?.length ? new Set(c.webhook!.types) : null;
      const send = want ? evs.filter((e) => want.has(e.type)) : evs;
      try {
        if (send.length)
          await webhookDeliveries(this.db).insertMany(
            send.map((e) => ({
              _id: new ObjectId(),
              tenantId: c.tenantId,
              clientId: c._id,
              eventId: e._id,
              status: 'pending' as const,
              attempts: 0,
              nextAttemptAt: now,
              createdAt: now,
            })),
            { ordered: false },
          );
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
      }
      queued += send.length;
      await integrationClients(this.db).updateOne(
        { _id: c._id },
        { $set: { 'webhook.cursor': evs.at(-1)!._id } },
      );
    }

    const due = await webhookDeliveries(this.db)
      .find(
        { status: 'pending', nextAttemptAt: { $lte: now } },
        { sort: { nextAttemptAt: 1 }, limit: SEND_LIMIT },
      )
      .toArray();
    if (!due.length) return { queued, sent: 0, failed: 0 };
    const clientOf = new Map(clients.map((c) => [c._id.toHexString(), c]));
    const events = await integrationEvents(this.db)
      .find({ _id: { $in: due.map((d) => d.eventId) } })
      .toArray();
    const eventOf = new Map(events.map((e) => [e._id.toHexString(), e]));
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < due.length; i += SEND_CONCURRENCY) {
      const batch = due.slice(i, i + SEND_CONCURRENCY);
      const results = await Promise.all(
        batch.map((d) =>
          this.deliver(clientOf.get(d.clientId.toHexString()), eventOf.get(d.eventId.toHexString())),
        ),
      );
      for (const [j, d] of batch.entries()) {
        const r = results[j]!;
        if (r.ok) {
          sent++;
          await webhookDeliveries(this.db).updateOne(
            { _id: d._id },
            {
              $set: { status: 'delivered', deliveredAt: new Date(), lastStatus: r.status ?? 0 },
              $inc: { attempts: 1 },
              $unset: { lastError: '' },
            },
          );
          continue;
        }
        const attempts = d.attempts + 1;
        const giveUp = r.final || now.getTime() - d.createdAt.getTime() >= RETRY_FOR_MS;
        if (giveUp) failed++;
        await webhookDeliveries(this.db).updateOne(
          { _id: d._id },
          {
            $set: {
              status: giveUp ? 'failed' : 'pending',
              attempts,
              nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)),
              lastError: r.error.slice(0, 300),
              ...(r.status ? { lastStatus: r.status } : {}),
            },
          },
        );
      }
    }
    if (failed)
      this.log.warn({ failed }, 'webhook deliveries given up (apps can replay from /integrations/events)');
    return { queued, sent, failed };
  }

  private async deliver(
    c: IntegrationClientDoc | undefined,
    e: IntegrationEventDoc | undefined,
  ): Promise<{ ok: true; status: number } | { ok: false; final: boolean; error: string; status?: number }> {
    if (!c?.webhook) return { ok: false, final: true, error: 'webhook removed or app disabled' };
    if (!e) return { ok: false, final: true, error: 'event expired' };
    let secret: string;
    try {
      secret = this.crypto.decrypt(c.webhook.secret, `integration.webhook:${c._id.toHexString()}`);
    } catch {
      return { ok: false, final: true, error: 'webhook secret unreadable' };
    }
    const body = JSON.stringify({
      id: e._id.toHexString(),
      type: e.type,
      createdAt: e.createdAt.toISOString(),
      tenantId: e.tenantId.toHexString(),
      subject: e.subject,
      data: e.data,
    });
    try {
      const res = await this.fetch(c.webhook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'BharatRadius-Webhooks/1',
          'x-bharatradius-event': e.type,
          'x-bharatradius-event-id': e._id.toHexString(),
          [SIGNATURE_HEADER]: signWebhook(secret, body),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
      return { ok: false, final: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, final: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
