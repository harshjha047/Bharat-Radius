import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type pg from 'pg';
import type { AuditLogDoc, OutboxDoc, PasswordLearningMode, SubscriberDoc } from '@isp/db-mongo';
import type { FieldCrypto } from '@isp/shared';

/** AA:BB:CC:DD:EE:FF from a Calling-Station-Id, or undefined when it is not a MAC. */
export const learnMac = (v: string | null): string | undefined => {
  const hex = (v ?? '').replace(/[-:.]/g, '').toUpperCase();
  return /^[0-9A-F]{12}$/.test(hex) ? hex.match(/../g)!.join(':') : undefined;
};

interface Row {
  id: string;
  external_id: string | null;
  epoch: number;
  mode: PasswordLearningMode;
  calling: string | null;
  nas: string;
  decided_at: Date | null;
}

/**
 * Password learning, worker side (docs/design/password-learning.md): this process holds the RADIUS password key, so
 * it copies passwords the API confirmed (confirm mode) or PostgreSQL learned (trust_first) into MongoDB, the source
 * of truth: encrypted with FieldCrypto, guarded by "still pending at that epoch", with the RADIUS sync row and an
 * audit entry (never the value) in one transaction. Then it wipes the PostgreSQL ciphertext, and expires candidates
 * the API never decided.
 */
export class PasswordLearnCopy {
  constructor(
    private readonly pool: pg.Pool,
    private readonly client: MongoClient,
    private readonly db: Db,
    private readonly crypto: FieldCrypto,
    private readonly pwKey: string,
  ) {}

  async run(): Promise<{ copied: number; stale: number; expired: number }> {
    const { rows } = await this.pool.query<Row>(
      `SELECT id::text, external_id, epoch, mode, calling, host(nas) AS nas, decided_at
         FROM password_learn
        WHERE state IN ('confirmed', 'learned') AND copied_at IS NULL AND pw_enc IS NOT NULL
        ORDER BY id LIMIT 200`,
    );
    let copied = 0;
    let stale = 0;
    for (const r of rows) {
      // One row at a time: a row this key cannot read (e.g. written before a key rotation) is dropped alone.
      let pw: string;
      try {
        pw = (
          await this.pool.query<{ pw: string }>(
            'SELECT pgp_sym_decrypt(pw_enc, $2) AS pw FROM password_learn WHERE id = $1',
            [r.id, this.pwKey],
          )
        ).rows[0]!.pw;
      } catch {
        await this.pool.query(
          `UPDATE password_learn SET state = 'discarded', reason = 'undecryptable', copied_at = now(),
                                     pw_enc = NULL, pw_digest = NULL
            WHERE id = $1`,
          [r.id],
        );
        stale++;
        continue;
      }
      const ok = r.external_id ? await this.copy(r, pw) : false;
      if (ok) copied++;
      else stale++;
      await this.pool.query(
        `UPDATE password_learn SET copied_at = now(), pw_enc = NULL, pw_digest = NULL,
                                   reason = CASE WHEN $2 THEN reason ELSE 'reset' END
          WHERE id = $1`,
        [r.id, ok],
      );
    }
    // Candidates the API never decided (no API instance, or it lost them): gone after 60 s, ciphertext with them.
    const expired = await this.pool.query(
      `UPDATE password_learn SET state = 'discarded', reason = 'expired', decided_at = now(), lease_until = NULL,
                                 pw_enc = NULL, pw_digest = NULL
        WHERE state IN ('candidate', 'checking') AND created_at < now() - interval '60 seconds'`,
    );
    await this.pool.query(
      `UPDATE password_learn SET pw_enc = NULL, pw_digest = NULL
        WHERE pw_enc IS NOT NULL AND state IN ('discarded', 'limited')`,
    );
    return { copied, stale, expired: expired.rowCount ?? 0 };
  }

  private async copy(r: Row, pw: string): Promise<boolean> {
    const id = new ObjectId(r.external_id!);
    const now = new Date();
    const mac = learnMac(r.calling);
    return this.client.withSession((s) =>
      s.withTransaction(async () => {
        const u = await this.db.collection<SubscriberDoc>('subscribers').findOneAndUpdate(
          {
            _id: id,
            passwordState: 'pending',
            ...(r.epoch === 0
              ? { $or: [{ learnEpoch: 0 }, { learnEpoch: { $exists: false } }] }
              : { learnEpoch: r.epoch }),
          },
          {
            $set: {
              pppoePassword: this.crypto.encrypt(pw, `subscribers.pppoe:${id.toHexString()}`),
              passwordState: 'learned',
              learned: { at: r.decided_at ?? now, ...(mac ? { mac } : {}), mode: r.mode, nas: r.nas },
              syncStatus: 'pending',
              updatedAt: now,
              updatedBy: 'password-learning',
            },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session: s },
        );
        if (!u) return false;
        await this.db.collection<OutboxDoc>('outbox').insertOne(
          {
            _id: new ObjectId(),
            tenantId: u.tenantId,
            entity: 'subscriber',
            entityId: u._id,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: now,
            createdAt: now,
          },
          { session: s },
        );
        await this.db.collection<AuditLogDoc>('audit_logs').insertOne(
          {
            _id: new ObjectId(),
            tenantId: u.tenantId,
            actor: { id: 'system', type: 'system', name: 'Password learning' },
            action: 'subscriber.password_learned',
            entity: { type: 'subscriber', id: u._id.toHexString() },
            after: { change: 'password learned at login', mode: r.mode, router: r.nas, mac: mac ?? null },
            createdAt: now,
          },
          { session: s },
        );
        return true;
      }),
    );
  }
}
