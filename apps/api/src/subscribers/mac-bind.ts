import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { MongoHandle, SubscriberDoc } from '@isp/db-mongo';
import { AuditService } from '../audit/audit.js';
import { CONFIG, type Config } from '../config.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { Outbox } from '../sync/outbox.js';

const TICK_MS = 30_000;
const BATCH = 200;

/** AA:BB:CC:DD:EE:FF from a RADIUS Calling-Station-Id (- . : or none); null when it is not a MAC. */
export function bindMac(v: string | null | undefined): string | null {
  const hex = (v ?? '').trim().replace(/[-:.]/g, '').toUpperCase();
  return /^[0-9A-F]{12}$/.test(hex) ? hex.match(/../g)!.join(':') : null;
}

/**
 * Reset MAC ID: binds each waiting subscriber to the MAC of the first login RADIUS accepted after the reset
 * (radpostauth). Runs on every API instance; the write is guarded by the reset time, so a newer reset, an edit or a
 * delete of the MAC always wins and two instances never bind twice. The bound device is the one already logged in:
 * the change syncs to RADIUS without a disconnect.
 */
@Injectable()
export class MacBindService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('mac-bind');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    if (this.config.NODE_ENV !== 'test')
      this.timer = setInterval(
        () => void this.learnDue().catch((e: unknown) => this.log.warn({ err: e }, 'mac bind')),
        TICK_MS,
      );
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep; returns how many subscribers were bound. Exposed for tests. */
  async learnDue(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let bound = 0;
    try {
      const col = this.mongo.db.collection<SubscriberDoc>('subscribers');
      const waiting = await col
        .find(
          { 'network.macBindPending': { $exists: true }, status: { $ne: 'deleted' } },
          {
            projection: { tenantId: 1, username: 1, network: 1 },
            sort: { 'network.macBindPending.since': 1 },
          },
        )
        .limit(BATCH)
        .toArray();
      for (const s of waiting) if (await this.learnOne(s)) bound++;
    } finally {
      this.running = false;
    }
    return bound;
  }

  private async learnOne(s: Pick<SubscriberDoc, '_id' | 'tenantId' | 'username' | 'network'>) {
    const pending = s.network.macBindPending;
    if (!pending || !s.username) return false;
    const t = await this.sessions.pgTenant(s.tenantId).catch(() => null);
    if (!t) return false;
    const names = [...new Set([s.username, s.username.toLowerCase()])];
    const { rows } = await this.sessions.db().query<{ mac: string; at: Date }>(
      `SELECT callingstationid AS mac, authdate AS at
         FROM radpostauth
        WHERE tenant_id = $1 AND username = ANY($2::text[]) AND reply = 'Access-Accept'
          AND callingstationid <> '' AND authdate > $3
        ORDER BY authdate ASC LIMIT 5`,
      [t.id, names, pending.since],
    );
    const hit = rows.map((r) => ({ mac: bindMac(r.mac), at: r.at })).find((r) => r.mac);
    if (!hit?.mac) return false;
    const mac = hit.mac;
    const now = new Date();
    const u = await this.outbox.tx(async (session) => {
      const r = await this.mongo.db.collection<SubscriberDoc>('subscribers').findOneAndUpdate(
        {
          _id: s._id,
          'network.macBindPending.since': pending.since,
          'network.macLock': { $exists: false },
          status: { $ne: 'deleted' },
        },
        {
          $set: {
            'network.macLock': mac,
            updatedAt: now,
            updatedBy: 'system:mac-bind',
            syncStatus: 'pending',
          },
          $unset: { 'network.macBindPending': '' },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      // The device that just logged in is the one bound: sync only, no disconnect.
      if (r) await this.outbox.enqueue(session, r.tenantId, 'subscriber', r._id, undefined);
      return r;
    });
    if (!u) return false;
    await this.audit.record({
      tenantId: s.tenantId,
      actor: { id: 'system:mac-bind', type: 'system', name: 'MAC bind' },
      action: 'subscriber.mac_bound',
      entity: { type: 'subscriber', id: s._id.toHexString() },
      before: { macLock: null, macBindPendingSince: pending.since.toISOString() },
      after: { macLock: mac, loginAt: hit.at.toISOString() },
    });
    return true;
  }
}
