import type { Db, ObjectId } from 'mongodb';
import type pg from 'pg';
import {
  liveNameOf,
  type IpPoolDoc,
  type NasDeviceDoc,
  type PlanDoc,
  type ResellerDoc,
  type SubscriberDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import type { FieldCrypto } from '@isp/shared';

type Tx = pg.PoolClient;

/** Tries each statement in order until one touches a row: update by sync key → adopt a pre-existing row → insert. */
async function upsert(tx: Tx, steps: { sql: string; params: unknown[] }[]): Promise<number> {
  for (const s of steps) {
    // bigserial ids come back as strings from node-postgres; RADIUS ids stay far below 2^53.
    const r = await tx.query<{ id: number | string }>(s.sql, s.params);
    if (r.rowCount) return Number(r.rows[0]!.id);
  }
  throw new Error('upsert touched no row');
}

async function inTx<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const r = await fn(tx);
    await tx.query('COMMIT');
    return r;
  } catch (e) {
    await tx.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    tx.release();
  }
}

/**
 * Writes the current MongoDB state of one entity into the RADIUS database (BACKEND_SCHEMA §2.1).
 * Idempotent: replaying any number of times converges to the same rows. Rows created before sync existed
 * (Step 1 installer, manual seeds) are adopted by their natural key when they have no external_id yet.
 */
export class RadiusSync {
  constructor(
    private readonly pool: pg.Pool,
    private readonly db: Db,
    private readonly crypto: FieldCrypto,
    /** pgcrypto key for subscribers.password_enc (TRD §5.5); never stored in the database. */
    private readonly pwKey: string,
  ) {}

  private async tenantPgId(tx: Tx, tenantId: ObjectId): Promise<number> {
    const r = await tx.query<{ id: number }>('SELECT id FROM tenants WHERE external_id = $1', [
      tenantId.toHexString(),
    ]);
    if (r.rowCount) return r.rows[0]!.id;
    const t = await this.db.collection<TenantDoc>('tenants').findOne({ _id: tenantId });
    if (!t) throw new Error(`tenant ${tenantId.toHexString()} missing in MongoDB`);
    return this.writeTenant(tx, t);
  }

  private async writeTenant(tx: Tx, t: TenantDoc): Promise<number> {
    const p = [
      t._id.toHexString(),
      t.slug,
      t.name,
      t.status === 'active' ? 'active' : 'suspended',
      t.radius.expiredRate,
      t.radius.expiredAddressList,
      t.radius.expiredSessionSecs,
      t.radius.interimInterval,
      t.radius.expiredMode ?? 'reject',
    ];
    const cols = `slug = $2, name = $3, status = $4, expired_rate = $5, expired_address_list = $6,
                  expired_session_secs = $7, interim_interval = $8, expired_mode = $9, updated_at = now()`;
    return upsert(tx, [
      { sql: `UPDATE tenants SET ${cols} WHERE external_id = $1 RETURNING id`, params: p },
      {
        sql: `UPDATE tenants SET external_id = $1, ${cols} WHERE slug = $2 AND external_id IS NULL RETURNING id`,
        params: p,
      },
      {
        sql: `INSERT INTO tenants (external_id, slug, name, status, expired_rate, expired_address_list,
                                   expired_session_secs, interim_interval, expired_mode)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        params: p,
      },
    ]);
  }

  async tenant(id: ObjectId): Promise<'synced' | 'gone'> {
    const t = await this.db.collection<TenantDoc>('tenants').findOne({ _id: id });
    if (!t) return 'gone';
    const pgId = await inTx(this.pool, (tx) => this.writeTenant(tx, t));
    await this.db.collection<TenantDoc>('tenants').updateOne({ _id: id }, { $set: { radiusId: pgId } });
    return 'synced';
  }

  async nas(id: ObjectId): Promise<'synced' | 'gone'> {
    const col = this.db.collection<NasDeviceDoc>('nas_devices');
    const n = await col.findOne({ _id: id });
    const ext = id.toHexString();
    if (!n || n.status !== 'active' || !n.ip) {
      await this.pool.query('DELETE FROM nas WHERE external_id = $1', [ext]);
      if (n?.radiusId !== undefined) await col.updateOne({ _id: id }, { $unset: { radiusId: '' } });
      return 'gone';
    }
    const secret = this.crypto.decrypt(n.radiusSecret, `nas.secret:${ext}`);
    const defaults = await this.db
      .collection<IpPoolDoc>('ip_pools')
      .find({ nasId: id, default: true, status: 'active', provisioning: true })
      .project<Pick<IpPoolDoc, 'name' | 'liveName' | 'tag'>>({ name: 1, liveName: 1, tag: 1 })
      .toArray();
    // Only a pool the router was read back with.
    const poolOf = (tag: IpPoolDoc['tag']) => {
      const d = defaults.find((x) => x.tag === tag);
      return (d && liveNameOf(d)) || null;
    };
    const pgId = await inTx(this.pool, async (tx) => {
      const p = [
        ext,
        await this.tenantPgId(tx, n.tenantId),
        n.ip,
        n.name.slice(0, 64),
        secret,
        n.coaPort,
        n.location?.popName ?? n.description ?? null,
        n.resellerId?.toHexString() ?? null,
        poolOf('private'),
        poolOf('public'),
      ];
      const cols = `tenant_id = $2, nasname = $3::inet, shortname = $4, secret = $5, coa_port = $6, description = $7,
                    reseller_ext = $8, private_pool = $9, public_pool = $10, updated_at = now()`;
      return upsert(tx, [
        { sql: `UPDATE nas SET ${cols} WHERE external_id = $1 RETURNING id`, params: p },
        {
          sql: `UPDATE nas SET external_id = $1, ${cols} WHERE nasname = $3::inet AND external_id IS NULL RETURNING id`,
          params: p,
        },
        {
          sql: `INSERT INTO nas (external_id, tenant_id, nasname, shortname, secret, coa_port, description, reseller_ext,
                                 private_pool, public_pool)
                VALUES ($1, $2, $3::inet, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          params: p,
        },
      ]);
    });
    await col.updateOne({ _id: id }, { $set: { radiusId: pgId } });
    return 'synced';
  }

  async plan(id: ObjectId): Promise<'synced' | 'gone'> {
    const col = this.db.collection<PlanDoc>('plans');
    const plan = await col.findOne({ _id: id });
    if (!plan) return 'gone';
    const ext = id.toHexString();
    const pgId = await inTx(this.pool, async (tx) => {
      const p = [
        ext,
        await this.tenantPgId(tx, plan.tenantId),
        plan.name,
        plan.rateLimit,
        plan.fupRate ?? null,
        plan.ipPool ?? null,
        plan.simUse,
        plan.status,
        plan.addressType ?? null,
      ];
      const cols = `tenant_id = $2, name = $3, rate_limit = $4, fup_rate = $5, ip_pool = $6, sim_use = $7, status = $8,
                    addr_type = $9, updated_at = now()`;
      const planId = await upsert(tx, [
        { sql: `UPDATE plans SET ${cols} WHERE external_id = $1 RETURNING id`, params: p },
        {
          sql: `UPDATE plans SET external_id = $1, ${cols} WHERE tenant_id = $2 AND name = $3 AND external_id IS NULL RETURNING id`,
          params: p,
        },
        {
          sql: `INSERT INTO plans (external_id, tenant_id, name, rate_limit, fup_rate, ip_pool, sim_use, status, addr_type)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          params: p,
        },
      ]);
      await tx.query('DELETE FROM plan_attributes WHERE plan_id = $1', [planId]);
      if (plan.extraAttributes.length) {
        await tx.query(
          `INSERT INTO plan_attributes (plan_id, attribute, op, value)
           SELECT $1, a, o, v FROM unnest($2::text[], $3::text[], $4::text[]) AS t(a, o, v)`,
          [
            planId,
            plan.extraAttributes.map((a) => a.attribute),
            plan.extraAttributes.map((a) => a.op),
            plan.extraAttributes.map((a) => a.value),
          ],
        );
      }
      return planId;
    });
    await col.updateOne({ _id: id }, { $set: { radiusId: pgId } });
    return 'synced';
  }

  /**
   * Subscriber row for radius_check/radius_reply. Returns the RADIUS username the change applies to (for CoA),
   * also when the subscriber was deleted and its row removed.
   */
  async subscriber(
    id: ObjectId,
  ): Promise<{ result: 'synced' | 'gone'; username?: string; doc?: SubscriberDoc }> {
    const col = this.db.collection<SubscriberDoc>('subscribers');
    const s = await col.findOne({ _id: id });
    const ext = id.toHexString();
    if (!s || s.status === 'deleted' || !s.username) {
      await this.pool.query('DELETE FROM subscribers WHERE external_id = $1', [ext]);
      if (s)
        await col.updateOne(
          { _id: id, version: s.version },
          { $set: { syncStatus: 'synced' }, $unset: { radiusId: '' } },
        );
      const username = s?.username ?? s?.deletedUsername;
      return { result: 'gone', ...(username ? { username } : {}), ...(s ? { doc: s } : {}) };
    }
    let planPgId: number | null = null;
    if (s.planId) {
      const planExt = s.planId.toHexString();
      const find = () =>
        this.pool.query<{ id: number }>('SELECT id FROM plans WHERE external_id = $1', [planExt]);
      let r = await find();
      if (!r.rowCount) {
        await this.plan(s.planId);
        r = await find();
      }
      planPgId = r.rows[0]?.id ?? null;
    }
    // Pending (password learning): no password yet. The UPDATE keeps a password PostgreSQL learned for this same
    // epoch (trust_first learns there first) until the worker has copied it into MongoDB; a reset (newer epoch) wins.
    const pending = s.passwordState === 'pending';
    const password = s.pppoePassword
      ? this.crypto.decrypt(s.pppoePassword, `subscribers.pppoe:${ext}`)
      : null;
    const pwState = pending ? 'pending' : s.passwordState === 'learned' ? 'learned' : 'set';
    const pgId = await inTx(this.pool, async (tx) => {
      const p = [
        ext,
        await this.tenantPgId(tx, s.tenantId),
        s.username,
        password,
        this.pwKey,
        planPgId,
        s.status,
        s.expiresAt ?? null,
        s.network.staticIp ?? null,
        s.network.macLock ?? null,
        s.network.simUse ?? null,
        s.fup?.active === true,
        s.connectionType ?? 'pppoe',
        pwState,
        s.learnEpoch ?? 0,
        s.resellerId?.toHexString() ?? null,
        s.network.fixedNasId?.toHexString() ?? null,
      ];
      const keep = `subscribers.pw_state = 'learned' AND subscribers.learn_epoch = $15 AND $14 = 'pending'`;
      const cols = `tenant_id = $2, username = $3,
                    password_enc = CASE WHEN ${keep} THEN subscribers.password_enc
                                        ELSE radius_encrypt_password($4, $5) END,
                    pw_state = CASE WHEN ${keep} THEN 'learned' ELSE $14 END,
                    plan_id = $6, status = $7, expires_at = $8, static_ip = $9::inet, mac_lock = $10, sim_use = $11,
                    fup_active = $12, conn_type = $13, learn_epoch = $15, reseller_ext = $16, fixed_nas_ext = $17,
                    updated_at = now()`;
      const pgId = await upsert(tx, [
        { sql: `UPDATE subscribers SET ${cols} WHERE external_id = $1 RETURNING id`, params: p },
        {
          sql: `UPDATE subscribers SET external_id = $1, ${cols}
                 WHERE tenant_id = $2 AND username = $3 AND external_id IS NULL RETURNING id`,
          params: p,
        },
        {
          sql: `INSERT INTO subscribers (external_id, tenant_id, username, password_enc, plan_id, status, expires_at,
                                         static_ip, mac_lock, sim_use, fup_active, conn_type, pw_state, learn_epoch,
                                         reseller_ext, fixed_nas_ext)
                VALUES ($1, $2, $3, radius_encrypt_password($4, $5), $6, $7, $8, $9::inet, $10, $11, $12, $13, $14,
                        $15, $16, $17)
                RETURNING id`,
          params: p,
        },
      ]);
      // Same transaction: learn rows not applied yet are void once the password is set by staff (state no longer
      // pending) or reset (newer epoch), so a candidate or a trust_first learn can never overwrite it later.
      await tx.query(
        `UPDATE password_learn SET state = 'discarded', reason = 'reset', decided_at = now(), lease_until = NULL,
                                   pw_enc = NULL, pw_digest = NULL
          WHERE subscriber_id = $1 AND copied_at IS NULL
            AND state IN ('candidate', 'checking', 'confirmed', 'learned')
            AND (epoch <> $2 OR $3 <> 'pending')`,
        [pgId, s.learnEpoch ?? 0, pwState],
      );
      return pgId;
    });
    // Only the version we wrote is marked synced; a newer edit keeps "pending" until its own row runs.
    await col.updateOne({ _id: id, version: s.version }, { $set: { syncStatus: 'synced', radiusId: pgId } });
    return { result: 'synced', username: s.username, doc: s };
  }

  /** A reseller's password learning window (docs/design/password-learning.md): open → row, else no row. */
  async learnWindow(resellerId: ObjectId): Promise<'synced' | 'gone'> {
    const r = await this.db.collection<ResellerDoc>('resellers').findOne({ _id: resellerId });
    const w = r?.passwordLearning;
    const ext = resellerId.toHexString();
    if (!r || r.status === 'deleted' || !w || w.endedAt || w.until <= new Date()) {
      await this.pool.query('DELETE FROM learn_windows WHERE reseller_ext = $1', [ext]);
      return 'gone';
    }
    await inTx(this.pool, async (tx) => {
      await tx.query(
        `INSERT INTO learn_windows (reseller_ext, tenant_id, mode, until) VALUES ($1, $2, $3, $4)
         ON CONFLICT (reseller_ext) DO UPDATE SET tenant_id = $2, mode = $3, until = $4`,
        [ext, await this.tenantPgId(tx, r.tenantId), w.mode, w.until],
      );
    });
    return 'synced';
  }
}
