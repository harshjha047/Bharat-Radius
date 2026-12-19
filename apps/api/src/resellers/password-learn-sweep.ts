import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ObjectId } from 'mongodb';
import type pg from 'pg';
import {
  learningOpen,
  type MongoHandle,
  type NasDeviceDoc,
  type ResellerDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { CONFIG, type Config } from '../config.js';
import { MONGO, RADIUS_DB } from '../infra/infra.module.js';
import { setLearnGauges } from '../metrics.js';
import { RouterLiveService } from '../network/router-live.js';
import { bindMac } from '../subscribers/mac-bind.js';

const TICK_MS = 5_000;
const GAUGE_MS = 60_000;
/** A candidate older than this without a matching session is discarded (confirm mode). */
export const CONFIRM_WINDOW_MS = 30_000;

export interface LearnCandidate {
  id: string;
  ageMs: number;
  /** hex hmac of the password (computed in PostgreSQL; the API never sees the password). */
  digest: string;
  calling: string | null;
}
export type LearnDecision =
  | { action: 'confirm'; id: string; discard: string[] }
  | { action: 'discard'; ids: string[]; reason: 'ambiguous' | 'expired' | 'router_api' | 'mac_mismatch' }
  | { action: 'wait'; ids: string[] };

/**
 * What to do with one subscriber's open candidates (confirm mode, docs/design/password-learning.md), given the
 * router's sessions for that username (`null`: the router API could not be asked).
 * - different passwords among them → discard all (ambiguous);
 * - a session from the candidate's device (Calling-Station-Id MAC = caller-id) → confirm the newest such candidate;
 * - otherwise wait, and discard once the oldest is past the window (no session, another device, or API down).
 */
export function decideLearn(
  cands: LearnCandidate[],
  sessions: { callerId: string | null }[] | null,
  windowMs = CONFIRM_WINDOW_MS,
): LearnDecision {
  const ids = cands.map((c) => c.id);
  if (new Set(cands.map((c) => c.digest)).size > 1) return { action: 'discard', ids, reason: 'ambiguous' };
  const late = Math.max(...cands.map((c) => c.ageMs)) >= windowMs;
  if (sessions === null)
    return late ? { action: 'discard', ids, reason: 'router_api' } : { action: 'wait', ids };
  const macs = new Set(sessions.map((s) => bindMac(s.callerId)).filter((m): m is string => !!m));
  const match = cands
    .filter((c) => {
      const m = bindMac(c.calling);
      return !!m && macs.has(m);
    })
    .sort((a, b) => a.ageMs - b.ageMs)[0];
  if (match) return { action: 'confirm', id: match.id, discard: ids.filter((i) => i !== match.id) };
  if (!late) return { action: 'wait', ids };
  return { action: 'discard', ids, reason: sessions.length ? 'mac_mismatch' : 'expired' };
}

interface ClaimedRow {
  id: string;
  subscriber_id: string;
  external_id: string | null;
  username: string;
  nas: string;
  epoch: number;
  digest: string | null;
  calling: string | null;
  age_ms: number;
}

/**
 * Confirm mode, API side: claims candidates (leased, SKIP LOCKED, safe on several instances), asks the reseller's
 * router whether that username is online from the candidate's device, and marks each `confirmed` or `discarded`.
 * The worker (it holds the RADIUS password key) copies confirmed passwords into MongoDB. Also refreshes the gauges.
 */
@Injectable()
export class PasswordLearnSweep implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('password-learn');
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(RADIUS_DB) private readonly radius: pg.Pool | null,
    @Inject(RouterLiveService) private readonly routers: RouterLiveService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    if (this.config.NODE_ENV === 'test' || !this.radius) return;
    this.timers.push(
      setInterval(() => void this.tick().catch((e: unknown) => this.log.warn({ err: e }, 'sweep')), TICK_MS),
      setInterval(
        () => void this.gauges().catch((e: unknown) => this.log.warn({ err: e }, 'gauges')),
        GAUGE_MS,
      ),
    );
  }

  onModuleDestroy() {
    for (const t of this.timers) clearInterval(t);
  }

  /** One sweep; returns how many candidates were decided. Exposed for tests. */
  async tick(): Promise<number> {
    if (this.running || !this.radius) return 0;
    this.running = true;
    try {
      // Claim every open candidate of subscribers with one that is due (3 s: time for the old RADIUS to answer).
      const { rows } = await this.radius.query<ClaimedRow>(
        `WITH due AS (
           SELECT DISTINCT subscriber_id FROM password_learn
            WHERE mode = 'confirm' AND created_at < now() - interval '3 seconds'
              AND (state = 'candidate' OR (state = 'checking' AND lease_until < now()))
            LIMIT 50)
         UPDATE password_learn p SET state = 'checking', lease_until = now() + interval '20 seconds'
           FROM due
          WHERE p.subscriber_id = due.subscriber_id
            AND (p.state = 'candidate' OR (p.state = 'checking' AND p.lease_until < now()))
         RETURNING p.id::text, p.subscriber_id::text, p.external_id, p.username, host(p.nas) AS nas, p.epoch,
                   encode(p.pw_digest, 'hex') AS digest, p.calling,
                   (extract(epoch FROM now() - p.created_at) * 1000)::float8 AS age_ms`,
      );
      const bySub = new Map<string, ClaimedRow[]>();
      for (const r of rows) bySub.set(r.subscriber_id, [...(bySub.get(r.subscriber_id) ?? []), r]);
      let decided = 0;
      for (const group of bySub.values()) decided += await this.decide(group);
      return decided;
    } finally {
      this.running = false;
    }
  }

  private async decide(group: ClaimedRow[]): Promise<number> {
    const first = group[0]!;
    const ids = group.map((r) => r.id);
    const sub = first.external_id
      ? await this.mongo.db
          .collection<SubscriberDoc>('subscribers')
          .findOne({ _id: new ObjectId(first.external_id) })
      : null;
    // Reset, set by staff, or learned meanwhile: the epoch or the state no longer matches.
    if (!sub || sub.passwordState !== 'pending' || (sub.learnEpoch ?? 0) !== first.epoch)
      return this.discard(ids, 'reset');
    const owner = sub.resellerId
      ? await this.mongo.db.collection<ResellerDoc>('resellers').findOne({ _id: sub.resellerId })
      : null;
    if (!owner || !learningOpen(owner.passwordLearning)) return this.discard(ids, 'window_closed');
    const nas = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .findOne({ tenantId: sub.tenantId, ip: first.nas, resellerId: owner._id, status: 'active' });
    let sessions: { callerId: string | null }[] | null = null;
    if (nas?.api?.enabled) {
      try {
        const r = await this.routers.command(
          nas,
          ['/ppp/active/print', `?name=${first.username}`, '=.proplist=name,caller-id'],
          5_000,
        );
        sessions = r.re
          .filter((x) => x.name?.toLowerCase() === first.username.toLowerCase())
          .map((x) => ({ callerId: x['caller-id'] ?? null }));
      } catch {
        sessions = null;
      }
    }
    const d = decideLearn(
      group.map((r) => ({ id: r.id, ageMs: r.age_ms, digest: r.digest ?? '', calling: r.calling })),
      sessions,
    );
    if (d.action === 'wait') {
      await this.radius!.query(
        `UPDATE password_learn SET state = 'candidate', lease_until = NULL WHERE id = ANY($1::bigint[])`,
        [d.ids],
      );
      return 0;
    }
    if (d.action === 'discard') return this.discard(d.ids, d.reason);
    await this.radius!.query(
      `UPDATE password_learn SET state = 'confirmed', decided_at = now(), lease_until = NULL WHERE id = $1`,
      [d.id],
    );
    if (d.discard.length) await this.discard(d.discard, 'superseded');
    return group.length;
  }

  private async discard(ids: string[], reason: string): Promise<number> {
    await this.radius!.query(
      `UPDATE password_learn SET state = 'discarded', reason = $2, decided_at = now(), lease_until = NULL,
                                 pw_enc = NULL, pw_digest = NULL
        WHERE id = ANY($1::bigint[])`,
      [ids, reason],
    );
    return ids.length;
  }

  /** Last hour by state and reason (all instances, from PostgreSQL) and pending subscribers now. */
  async gauges(): Promise<void> {
    if (!this.radius) return;
    const { rows } = await this.radius.query<{ state: string; reason: string; n: string }>(
      `SELECT state, coalesce(reason, '') AS reason, count(*)::text AS n
         FROM password_learn WHERE created_at > now() - interval '1 hour' GROUP BY 1, 2`,
    );
    const pending = await this.mongo.db
      .collection<SubscriberDoc>('subscribers')
      .countDocuments({ passwordState: 'pending', status: { $ne: 'deleted' } });
    setLearnGauges(
      rows.map((r) => ({ state: r.state, reason: r.reason, n: Number(r.n) })),
      pending,
    );
  }
}
