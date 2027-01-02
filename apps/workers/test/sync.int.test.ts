import { randomBytes } from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  changePasswords,
  connectMongo,
  insertSubscriber,
  migrate,
  type ImportBatchDoc,
  type ImportRowDoc,
  type CoaLogDoc,
  type IpPoolDoc,
  type NasDeviceDoc,
  type OutboxDoc,
  type PlanDoc,
  type SubscriberDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { RadiusCoaClient } from '@isp/radius-client';
import { startFakeNas } from '@isp/radius-client/testing';
import { CoaSender } from '../src/coa.js';
import { UsageJob } from '../src/usage.js';
import { ImportJob } from '../src/imports.js';
import { OutboxWorker } from '../src/outbox-worker.js';
import { RadiusSync } from '../src/radius-sync.js';
import { PasswordLearnCopy } from '../src/password-learn.js';

let client: MongoClient;
let db: Db;
let pool: pg.Pool;
let crypto: FieldCrypto;
let worker: OutboxWorker;
const log = pino({ level: 'silent' });
const run = randomBytes(3).toString('hex');
const PW_KEY = 'test-pgcrypto-key-0123456789';
const now = () => new Date();
const std = () => ({ createdAt: now(), updatedAt: now(), createdBy: 'test', updatedBy: 'test' });

async function enqueue(tenantId: ObjectId, entity: OutboxDoc['entity'], entityId: ObjectId) {
  await db.collection<OutboxDoc>('outbox').insertOne({
    _id: new ObjectId(),
    tenantId,
    entity,
    entityId,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: now(),
    createdAt: now(),
  });
}

async function tenant(slug = `t${run}${randomBytes(2).toString('hex')}`): Promise<ObjectId> {
  const _id = new ObjectId();
  await db.collection<TenantDoc>('tenants').insertOne({
    _id,
    slug,
    name: slug,
    legalName: slug,
    status: 'active',
    stateCode: '07',
    address: { line1: 'x', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    radius: {
      expiredRate: '256k/256k',
      expiredAddressList: 'expired',
      expiredSessionSecs: 3600,
      interimInterval: 300,
    },
    version: 0,
    ...std(),
  });
  return _id;
}

async function nas(tenantId: ObjectId, ip: string, secret = 'Router-Secret-12345'): Promise<ObjectId> {
  const _id = new ObjectId();
  await db.collection<NasDeviceDoc>('nas_devices').insertOne({
    _id,
    tenantId,
    name: `r-${ip}`,
    ip,
    radiusSecret: crypto.encrypt(secret, `nas.secret:${_id.toHexString()}`),
    coaPort: 3799,
    status: 'active',
    version: 0,
    ...std(),
  });
  return _id;
}

async function plan(tenantId: ObjectId, name: string): Promise<ObjectId> {
  const _id = new ObjectId();
  await db.collection<PlanDoc>('plans').insertOne({
    _id,
    tenantId,
    name,
    downloadKbps: 50_000,
    uploadKbps: 20_000,
    rateLimit: '20M/50M',
    dataCapBytes: 200e9,
    fup: { downloadKbps: 2000, uploadKbps: 2000 },
    fupRate: '2M/2M',
    validityDays: 30,
    ipPool: 'pool-home',
    simUse: 1,
    billingTypes: ['prepaid'],
    pricePaise: 49_900,
    gstRatePercent: 18,
    hsnSac: '998422',
    extraAttributes: [{ attribute: 'Mikrotik-Group', op: ':=', value: 'home' }],
    status: 'active',
    version: 0,
    ...std(),
  });
  return _id;
}

const one = async <T extends pg.QueryResultRow>(sql: string, p: unknown[]) =>
  (await pool.query<T>(sql, p)).rows[0];
const ip = (n: number) => `198.51.${Number.parseInt(run.slice(0, 2), 16)}.${n}`;

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_wtest_${run}`;
  ({ client, db } = await connectMongo(url.toString(), 5));
  await migrate(db);
  pool = new pg.Pool({ connectionString: process.env.RADIUS_DB_URL, max: 4 });
  crypto = new FieldCrypto(randomBytes(32).toString('base64'));
  worker = new OutboxWorker(
    db,
    new RadiusSync(pool, db, crypto, PW_KEY),
    log,
    new CoaSender(pool, db, new RadiusCoaClient({ timeoutMs: 500, retries: 1 }), log),
  );
});
afterAll(async () => {
  await worker?.stop();
  await db?.dropDatabase();
  await client?.close();
  await pool?.end();
});

describe('outbox → RADIUS', () => {
  it('inactive logs in like active; new and terminated are rejected until activated', async () => {
    const admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    try {
      const t = await tenant();
      const nasIp = ip(77);
      const n = await nas(t, nasIp);
      const p = await plan(t, 'Status plan');
      const sub = async (status: 'new' | 'inactive' | 'terminated') => {
        const _id = new ObjectId();
        await db.collection<SubscriberDoc>('subscribers').insertOne({
          _id,
          tenantId: t,
          resellerId: null,
          ancestors: [],
          customerNo: `C9${{ new: 1, inactive: 2, terminated: 3 }[status]}`,
          username: `${status}${run}`,
          pppoePassword: crypto.encrypt('pppoe-pw', `subscribers.pppoe:${_id.toHexString()}`),
          name: 'Synthetic User',
          phone: '+919000000000',
          address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
          billingType: 'prepaid',
          ...(status !== 'new' ? { planId: p, expiresAt: new Date(Date.now() + 86_400_000) } : {}),
          status,
          network: {},
          kyc: { status: 'pending' },
          tags: [],
          search: [],
          syncStatus: 'pending',
          version: 0,
          ...std(),
        });
        await enqueue(t, 'subscriber', _id);
        return _id;
      };
      const fresh = await sub('new');
      await sub('inactive');
      const ended = await sub('terminated');
      await enqueue(t, 'nas', n);
      await worker.drain();
      const status = async (u: string) =>
        (await one<{ status: string }>('SELECT status FROM subscribers WHERE username = $1', [u]))?.status;
      expect(await status(`new${run}`)).toBe('new');
      expect(await status(`inactive${run}`)).toBe('inactive');

      const c = await admin.connect();
      try {
        await c.query(`SELECT set_config('app.pw_key', $1, false)`, [PW_KEY]);
        const check = async (u: string) =>
          (
            await c.query<{ attribute: string; value: string }>(
              `SELECT attribute, value FROM radius_check($1, $2, NULL)`,
              [nasIp, u],
            )
          ).rows;
        expect(await check(`new${run}`)).toEqual([
          { attribute: 'Auth-Type', value: 'Reject' },
          { attribute: 'Tmp-String-0', value: 'Account not activated' },
        ]);
        expect(await status(`terminated${run}`)).toBe('terminated');
        expect(await check(`terminated${run}`)).toEqual([
          { attribute: 'Auth-Type', value: 'Reject' },
          { attribute: 'Tmp-String-0', value: 'Account terminated' },
        ]);
        // Activated by staff: the next sync lets it log in.
        await db
          .collection<SubscriberDoc>('subscribers')
          .updateOne({ _id: ended }, { $set: { status: 'active' } });
        await enqueue(t, 'subscriber', ended);
        await worker.drain();
        expect(await check(`terminated${run}`)).toEqual([
          { attribute: 'Cleartext-Password', value: 'pppoe-pw' },
        ]);
        expect(await check(`inactive${run}`)).toEqual([
          { attribute: 'Cleartext-Password', value: 'pppoe-pw' },
        ]);
        // The reply (rate limit etc.) is given to inactive as to active.
        const reply = await c.query<{ attribute: string }>(`SELECT attribute FROM radius_reply($1, $2)`, [
          nasIp,
          `inactive${run}`,
        ]);
        expect(reply.rows.map((r) => r.attribute)).toContain('Mikrotik-Rate-Limit');
      } finally {
        c.release();
      }

      // A plan activates new (the API sets status active); the next sync lets it log in.
      await db
        .collection<SubscriberDoc>('subscribers')
        .updateOne(
          { _id: fresh },
          { $set: { status: 'active', planId: p, expiresAt: new Date(Date.now() + 86_400_000) } },
        );
      await enqueue(t, 'subscriber', fresh);
      await worker.drain();
      expect(await status(`new${run}`)).toBe('active');
    } finally {
      await admin.end();
    }
  });

  it('syncs tenant, router and plan (tenant pulled in on demand)', async () => {
    const t = await tenant();
    const n = await nas(t, ip(1));
    const p = await plan(t, 'Home 50');
    await enqueue(t, 'nas', n);
    await enqueue(t, 'plan', p);
    expect(await worker.drain()).toBe(2);

    const tRow = await one<{ id: number; status: string }>(
      'SELECT id, status FROM tenants WHERE external_id = $1',
      [t.toHexString()],
    );
    expect(tRow?.status).toBe('active');
    const nRow = await one<{ tenant_id: number; secret: string; nasname: string }>(
      'SELECT tenant_id, secret, host(nasname) AS nasname FROM nas WHERE external_id = $1',
      [n.toHexString()],
    );
    expect(nRow).toEqual({ tenant_id: tRow!.id, secret: 'Router-Secret-12345', nasname: ip(1) });
    const pRow = await one<{ id: number; rate_limit: string; fup_rate: string; ip_pool: string }>(
      'SELECT id, rate_limit, fup_rate, ip_pool FROM plans WHERE external_id = $1',
      [p.toHexString()],
    );
    expect(pRow).toMatchObject({ rate_limit: '20M/50M', fup_rate: '2M/2M', ip_pool: 'pool-home' });
    const attrs = await pool.query('SELECT attribute, op, value FROM plan_attributes WHERE plan_id = $1', [
      pRow!.id,
    ]);
    expect(attrs.rows).toEqual([{ attribute: 'Mikrotik-Group', op: ':=', value: 'home' }]);
    expect((await db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: n }))?.radiusId).toBeTypeOf(
      'number',
    );
    expect(await db.collection('outbox').countDocuments({ status: { $ne: 'done' } })).toBe(0);
  });

  it('updates, removes a disabled router, and re-adds it', async () => {
    const t = await tenant();
    const n = await nas(t, ip(2));
    await enqueue(t, 'nas', n);
    await worker.drain();
    const col = db.collection<NasDeviceDoc>('nas_devices');

    await col.updateOne({ _id: n }, { $set: { ip: ip(3), coaPort: 1700 } });
    await enqueue(t, 'nas', n);
    await worker.drain();
    expect(
      await one('SELECT host(nasname) AS ip, coa_port FROM nas WHERE external_id = $1', [n.toHexString()]),
    ).toEqual({
      ip: ip(3),
      coa_port: 1700,
    });

    await col.updateOne({ _id: n }, { $set: { status: 'disabled' } });
    await enqueue(t, 'nas', n);
    await worker.drain();
    expect(await one('SELECT 1 FROM nas WHERE external_id = $1', [n.toHexString()])).toBeUndefined();

    await col.updateOne({ _id: n }, { $set: { status: 'active' } });
    await enqueue(t, 'nas', n);
    await worker.drain();
    expect(await one('SELECT 1 AS ok FROM nas WHERE external_id = $1', [n.toHexString()])).toEqual({ ok: 1 });
  });

  it('adopts rows created before sync existed (Step 1 seeds) instead of duplicating them', async () => {
    const slug = `adopt${run}`;
    const pre = await one<{ id: number }>(
      "INSERT INTO tenants (slug, name) VALUES ($1, 'old') RETURNING id",
      [slug],
    );
    const t = await tenant(slug);
    await enqueue(t, 'tenant', t);
    await worker.drain();
    expect(await one('SELECT id, name FROM tenants WHERE external_id = $1', [t.toHexString()])).toEqual({
      id: pre!.id,
      name: slug,
    });
  });

  it('settles every queued row of an entity with one sync', async () => {
    const t = await tenant();
    const p = await plan(t, 'Burst');
    for (let i = 0; i < 3; i++) await enqueue(t, 'plan', p);
    expect(await worker.drain()).toBe(1);
    expect(await db.collection('outbox').countDocuments({ entityId: p, status: 'done' })).toBe(3);
  });

  it('a failing row backs off with the error recorded and does not block others', async () => {
    const orphanTenant = new ObjectId();
    const p = await plan(orphanTenant, 'Orphan');
    await enqueue(orphanTenant, 'plan', p);
    const t = await tenant();
    const ok = await plan(t, 'Fine');
    await enqueue(t, 'plan', ok);
    await worker.drain();
    const failed = await db.collection<OutboxDoc>('outbox').findOne({ entityId: p });
    expect(failed).toMatchObject({ status: 'pending', attempts: 1 });
    expect(failed!.lastError).toMatch(/missing in MongoDB/);
    expect(failed!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 3000);
    expect(await one('SELECT 1 AS ok FROM plans WHERE external_id = $1', [ok.toHexString()])).toEqual({
      ok: 1,
    });
  });

  it('subscriber: synced with encrypted password, kick reaches the live session (rows coalesced)', async () => {
    const admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    const nasDev = await startFakeNas('Router-Secret-12345', 'ack');
    try {
      const t = await tenant();
      const n = await nas(t, '127.0.0.1');
      await db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: n }, { $set: { coaPort: nasDev.port } });
      const p = await plan(t, 'Sub plan');
      const sid = new ObjectId();
      await db.collection<SubscriberDoc>('subscribers').insertOne({
        _id: sid,
        tenantId: t,
        resellerId: null,
        ancestors: [],
        customerNo: 'C000001',
        username: `u${run}`,
        pppoePassword: crypto.encrypt('pppoe-pw', `subscribers.pppoe:${sid.toHexString()}`),
        name: 'Test User',
        phone: '+919876543210',
        address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
        billingType: 'prepaid',
        planId: p,
        expiresAt: new Date(Date.now() + 86_400_000),
        status: 'active',
        network: {},
        kyc: { status: 'pending' },
        tags: [],
        search: [],
        syncStatus: 'pending',
        version: 0,
        ...std(),
      });
      await enqueue(t, 'nas', n);
      await enqueue(t, 'subscriber', sid);
      await worker.drain();
      const row = await one<{ id: number }>('SELECT id FROM subscribers WHERE external_id = $1', [
        sid.toHexString(),
      ]);
      expect(row).toBeDefined();
      // FreeRADIUS gets the key from its role setting (app.pw_key); set it for this session instead.
      const c = await admin.connect();
      let pw: pg.QueryResult<{ value: string }>;
      try {
        await c.query(`SELECT set_config('app.pw_key', $1, false)`, [PW_KEY]);
        pw = await c.query(
          `SELECT value FROM radius_check('127.0.0.1', $1, NULL) WHERE attribute = 'Cleartext-Password'`,
          [`u${run}`],
        );
      } finally {
        c.release();
      }
      expect(pw.rows[0]?.value).toBe('pppoe-pw');
      expect((await db.collection<SubscriberDoc>('subscribers').findOne({ _id: sid }))?.syncStatus).toBe(
        'synced',
      );

      const tid = (await one<{ id: number }>('SELECT id FROM tenants WHERE external_id = $1', [
        t.toHexString(),
      ]))!.id;
      await admin.query(
        `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
         VALUES ($1, 'sess-1', $2, $3, '127.0.0.1', now(), now())`,
        [tid, randomBytes(8).toString('hex'), `u${run}`],
      );
      await enqueue(t, 'subscriber', sid);
      await db.collection<OutboxDoc>('outbox').insertOne({
        _id: new ObjectId(),
        tenantId: t,
        entity: 'subscriber',
        entityId: sid,
        coa: { action: 'disconnect', reason: 'kick' },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now(),
        createdAt: now(),
      });
      expect(await worker.drain()).toBe(1);
      expect(nasDev.received.map((r) => r.code)).toEqual([40]);
      const log = await db.collection<CoaLogDoc>('coa_log').findOne({ subscriberId: sid });
      expect(log).toMatchObject({ type: 'disconnect', result: 'ack', trigger: { type: 'kick' } });

      // expired_mode = reject (default): login refused, and the sweep disconnects the live session.
      await admin.query(
        `UPDATE subscribers SET expires_at = now() - interval '1 hour' WHERE external_id = $1`,
        [sid.toHexString()],
      );
      const rej = await admin.query<{ attribute: string; value: string }>(
        `SELECT attribute, value FROM radius_check('127.0.0.1', $1, NULL)`,
        [`u${run}`],
      );
      expect(rej.rows).toContainEqual({ attribute: 'Tmp-String-0', value: 'Subscriber account expired' });
      const sweeper = new CoaSender(
        pool,
        db,
        new RadiusCoaClient({ timeoutMs: 500, retries: 1 }),
        pino({ level: 'silent' }),
      );
      // Confirm-mode learning window on the router: the old RADIUS let this customer in, so the sweep leaves them online.
      const rext = new ObjectId().toHexString();
      await admin.query(`UPDATE nas SET reseller_ext = $1 WHERE nasname = '127.0.0.1'`, [rext]);
      await admin.query(
        `INSERT INTO learn_windows (reseller_ext, tenant_id, mode, until) VALUES ($1, $2, 'confirm', now() + interval '1 day')`,
        [rext, tid],
      );
      const swept = () =>
        db.collection<CoaLogDoc>('coa_log').countDocuments({ subscriberId: sid, 'trigger.type': 'expired' });
      await sweeper.expiredSweep();
      expect(await swept()).toBe(0);
      await admin.query(`UPDATE learn_windows SET until = now() WHERE reseller_ext = $1`, [rext]);
      // The sweep is global: other tests' expired sessions may be swept too.
      expect(await sweeper.expiredSweep()).toBeGreaterThanOrEqual(1);
      expect(nasDev.received.filter((r) => r.code === 40).length).toBeGreaterThanOrEqual(2);
      expect(
        await db.collection<CoaLogDoc>('coa_log').findOne({ subscriberId: sid, 'trigger.type': 'expired' }),
      ).toMatchObject({ type: 'disconnect', result: 'ack' });

      await admin.query(`UPDATE tenants SET expired_mode = 'walled' WHERE id = $1`, [tid]);
      await sweeper.expiredSweep();
      expect(
        await db
          .collection<CoaLogDoc>('coa_log')
          .countDocuments({ subscriberId: sid, 'trigger.type': 'expired' }),
      ).toBe(1);
    } finally {
      await nasDev.close();
      await admin.end();
    }
  });

  it("address types: router defaults and plan type synced; RADIUS replies the router's pool; Reconnect disconnects only typed-plan users", async () => {
    const admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    // Its own loopback address: router IPs are unique.
    const nasDev = await startFakeNas('Router-Secret-12345', 'ack', '127.0.0.7');
    try {
      const t = await tenant();
      const n = await nas(t, '127.0.0.7');
      await db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: n }, { $set: { coaPort: nasDev.port } });
      const pool = (name: string, tag: 'private' | 'public', cidr: string, isDefault: boolean) => ({
        _id: new ObjectId(),
        tenantId: t,
        nasId: n,
        name,
        cidr,
        allIps: false,
        tag,
        status: 'active' as const,
        provisioning: true,
        ...(isDefault ? { default: true } : {}),
        ...std(),
      });
      await db
        .collection<IpPoolDoc>('ip_pools')
        .insertMany([
          pool('pp-priv', 'private', '100.64.70.0/24', true),
          pool('pp-pub', 'public', '203.0.113.64/28', true),
          pool('pp-other', 'public', '203.0.113.80/28', false),
        ]);
      const typed = await plan(t, 'Typed public');
      await db
        .collection<PlanDoc>('plans')
        .updateOne({ _id: typed }, { $set: { addressType: 'public_dynamic' }, $unset: { ipPool: '' } });
      const legacy = await plan(t, 'Legacy pool');
      const subs: Record<string, ObjectId> = {};
      for (const [k, planId] of [
        ['typed', typed],
        ['legacy', legacy],
      ] as const) {
        const sid = new ObjectId();
        subs[k] = sid;
        await db.collection<SubscriberDoc>('subscribers').insertOne({
          _id: sid,
          tenantId: t,
          resellerId: null,
          ancestors: [],
          customerNo: `CA${k}`,
          username: `at-${k}-${run}`,
          pppoePassword: crypto.encrypt('pppoe-pw', `subscribers.pppoe:${sid.toHexString()}`),
          name: 'Synthetic',
          phone: '+919000000000',
          address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
          billingType: 'prepaid',
          planId,
          expiresAt: new Date(Date.now() + 86_400_000),
          status: 'active',
          network: {},
          kyc: { status: 'pending' },
          tags: [],
          search: [],
          syncStatus: 'pending',
          version: 0,
          ...std(),
        });
        await enqueue(t, 'subscriber', sid);
      }
      await enqueue(t, 'nas', n);
      await enqueue(t, 'plan', typed);
      await enqueue(t, 'plan', legacy);
      await worker.drain();

      expect(
        await one('SELECT private_pool, public_pool FROM nas WHERE external_id = $1', [n.toHexString()]),
      ).toEqual({ private_pool: 'pp-priv', public_pool: 'pp-pub' });
      // Only a name the router was read back with: none yet, or still the old one after a rename.
      const live = async (name: string, set: object) => {
        await db.collection<IpPoolDoc>('ip_pools').updateOne({ nasId: n, name }, set);
        await enqueue(t, 'nas', n);
        await worker.drain();
        return one('SELECT private_pool, public_pool FROM nas WHERE external_id = $1', [n.toHexString()]);
      };
      expect(await live('pp-priv', { $set: { liveName: '' } })).toEqual({
        private_pool: null,
        public_pool: 'pp-pub',
      });
      expect(await live('pp-pub', { $set: { liveName: 'pp-old' } })).toMatchObject({ public_pool: 'pp-old' });
      await live('pp-priv', { $set: { liveName: 'pp-priv' } });
      expect(await live('pp-pub', { $unset: { liveName: '' } })).toEqual({
        private_pool: 'pp-priv',
        public_pool: 'pp-pub',
      });
      expect(
        await one('SELECT addr_type, ip_pool FROM plans WHERE external_id = $1', [typed.toHexString()]),
      ).toEqual({ addr_type: 'public_dynamic', ip_pool: null });
      const pool_ = async (u: string) =>
        (
          await admin.query<{ value: string }>(
            `SELECT value FROM radius_reply('127.0.0.7', $1) WHERE attribute = 'Framed-Pool'`,
            [u],
          )
        ).rows.map((r) => r.value);
      expect(await pool_(`at-typed-${run}`)).toEqual(['pp-pub']);
      // A pool-name plan replies with its own pool, as before address types.
      expect(await pool_(`at-legacy-${run}`)).toEqual(['pool-home']);

      const tid = (await one<{ id: number }>('SELECT id FROM tenants WHERE external_id = $1', [
        t.toHexString(),
      ]))!.id;
      for (const k of ['typed', 'legacy'])
        await admin.query(
          `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
           VALUES ($1, $2, $3, $4, '127.0.0.7', now(), now())`,
          [tid, `at-${k}`, randomBytes(8).toString('hex'), `at-${k}-${run}`],
        );
      await db.collection<OutboxDoc>('outbox').insertOne({
        _id: new ObjectId(),
        tenantId: t,
        entity: 'nas',
        entityId: n,
        coa: { action: 'disconnect', reason: 'network' },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now(),
        createdAt: now(),
      });
      expect(await worker.drain()).toBe(1);
      expect(nasDev.received.map((r) => r.code)).toEqual([40]);
      const logs = await db
        .collection<CoaLogDoc>('coa_log')
        .find({ subscriberId: { $in: Object.values(subs) } })
        .toArray();
      expect(logs.map((l) => l.subscriberId.toHexString())).toEqual([subs.typed!.toHexString()]);

      // Fixed public IP (part b): the router it is routed to reaches RADIUS with the address.
      await db.collection<SubscriberDoc>('subscribers').updateOne(
        { _id: subs.legacy! },
        {
          $set: {
            'network.staticIp': '203.0.113.90',
            'network.fixedNasId': n,
            'network.fixedPoolId': new ObjectId(),
          },
        },
      );
      await enqueue(t, 'subscriber', subs.legacy!);
      await worker.drain();
      expect(
        await one('SELECT host(static_ip) AS ip, fixed_nas_ext FROM subscribers WHERE external_id = $1', [
          subs.legacy!.toHexString(),
        ]),
      ).toEqual({ ip: '203.0.113.90', fixed_nas_ext: n.toHexString() });
    } finally {
      await nasDev.close();
      await admin.end();
    }
  });

  describe('reconnect from the same device', () => {
    const MAC = 'AA:BB:CC:00:11:22';
    const NAS_IP = '127.0.0.9';
    let admin: pg.Pool;
    let nasDev: Awaited<ReturnType<typeof startFakeNas>>;
    let sender: CoaSender;
    let t: ObjectId;
    let planId: ObjectId;
    let seq = 0;

    beforeAll(async () => {
      admin = new pg.Pool({
        connectionString: process.env.RADIUS_ADMIN_URL,
        options: `-c app.pw_key=${PW_KEY}`,
      });
      nasDev = await startFakeNas('Router-Secret-12345', 'ack', NAS_IP);
      sender = new CoaSender(pool, db, new RadiusCoaClient({ timeoutMs: 500, retries: 1 }), log);
      t = await tenant();
      const n = await nas(t, NAS_IP);
      await db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: n }, { $set: { coaPort: nasDev.port } });
      planId = await plan(t, 'Reconnect');
      await enqueue(t, 'nas', n);
      await worker.drain();
    });
    afterAll(async () => {
      await nasDev?.close();
      await admin?.end();
    });

    async function user(simUse: number): Promise<{ id: ObjectId; name: string }> {
      const id = new ObjectId();
      const name = `rc${++seq}-${run}`;
      await db.collection<SubscriberDoc>('subscribers').insertOne({
        _id: id,
        tenantId: t,
        resellerId: null,
        ancestors: [],
        customerNo: `CR${seq}`,
        username: name,
        pppoePassword: crypto.encrypt('pppoe-pw', `subscribers.pppoe:${id.toHexString()}`),
        name: 'Synthetic',
        phone: '+919000000000',
        address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
        billingType: 'prepaid',
        planId,
        expiresAt: new Date(Date.now() + 86_400_000),
        status: 'active',
        network: { simUse },
        kyc: { status: 'pending' },
        tags: [],
        search: [],
        syncStatus: 'pending',
        version: 0,
        ...std(),
      });
      await enqueue(t, 'subscriber', id);
      await worker.drain();
      return { id, name };
    }
    /** One accounting packet; `at` = seconds from now on the router's clock. */
    const acct = (
      type: 'start' | 'interim-update' | 'stop',
      name: string,
      sid: string,
      mac: string,
      o: { at?: number; delay?: number; secs?: number; cause?: string } = {},
    ) =>
      admin.query(
        `SELECT radius_acct($1, $2::inet, $3, $4, $5, $6, '0', $7, $8, '0', '0', '0', '0', '', '', '', '', '', $9,
                            '', '', '', '', '', '', '', $10)`,
        [
          type,
          NAS_IP,
          `${name}/${sid}`,
          sid,
          name,
          String(Math.floor(Date.now() / 1000) + (o.at ?? 0)),
          String(o.delay ?? 0),
          String(o.secs ?? 0),
          mac,
          o.cause ?? '',
        ],
      );
    const login = async (name: string, mac: string) =>
      (
        await admin.query<{ attribute: string }>('SELECT attribute FROM radius_check($1, $2, $3)', [
          NAS_IP,
          name,
          mac,
        ])
      ).rows[0]?.attribute === 'Cleartext-Password';
    const open = async (name: string) =>
      (
        await admin.query<{ acctsessionid: string }>(
          'SELECT acctsessionid FROM radacct WHERE username = $1 AND acctstoptime IS NULL ORDER BY 1',
          [name],
        )
      ).rows.map((r) => r.acctsessionid);
    /** Session IDs the router was asked to disconnect since the last call. */
    const disconnected = async () => {
      await sender.replacedSweep();
      return nasDev.received
        .splice(0)
        .filter((r) => r.code === 40)
        .map((r) => r.attributes.find((a) => a.type === 44)!.value.toString());
    };

    it('the old session does not block its own device; the new one replaces it and the router drops the old', async () => {
      const { id, name } = await user(1);
      await acct('start', name, 'old', MAC, { at: -60 });
      for (const same of [MAC, 'aa-bb-cc-00-11-22', 'aabbcc001122', 'aabb.cc00.1122'])
        expect(await login(name, same)).toBe(true);
      for (const other of ['AA:BB:CC:00:11:23', '', '10.0.0.1']) expect(await login(name, other)).toBe(false);
      await acct('start', name, 'new', 'aa-bb-cc-00-11-22');
      expect(await open(name)).toEqual(['new']);
      expect(await disconnected()).toEqual(['old']);
      expect(await disconnected()).toEqual([]);
      expect(await db.collection<CoaLogDoc>('coa_log').findOne({ subscriberId: id })).toMatchObject({
        type: 'disconnect',
        result: 'ack',
        trigger: { type: 'replaced' },
      });
    });

    it.each([503, 406])(
      'a router that no longer has the old session (NAK %i) leaves no log entry',
      async (cause) => {
        const ip2 = `127.0.1.${cause - 400}`;
        const gone = await startFakeNas('Router-Secret-12345', 'nak', ip2, cause);
        try {
          const n = await nas(t, ip2);
          await db
            .collection<NasDeviceDoc>('nas_devices')
            .updateOne({ _id: n }, { $set: { coaPort: gone.port } });
          await enqueue(t, 'nas', n);
          const { id, name } = await user(1);
          await acct('start', name, 'old', MAC, { at: -60 });
          await admin.query('UPDATE radacct SET nasipaddress = $1 WHERE username = $2', [ip2, name]);
          await acct('start', name, 'new', MAC);
          await sender.replacedSweep();
          expect(gone.received).toHaveLength(1);
          expect(await db.collection('coa_log').countDocuments({ subscriberId: id })).toBe(0);
        } finally {
          await gone.close();
        }
      },
    );

    it('an address in place of the MAC (L2TP and others) is not a device: same rule as before', async () => {
      const { name } = await user(1);
      await acct('start', name, 'vpn', '100.110.120.130', { at: -60 }); // 12 digits, still not a MAC
      expect(await login(name, '100.110.120.130')).toBe(false);
    });

    it('two devices, limit 2: a reconnect replaces only its own session and a third device stays out', async () => {
      const { name } = await user(2);
      await acct('start', name, 'a1', MAC, { at: -60 });
      await acct('start', name, 'b1', 'AA:BB:CC:00:11:33', { at: -50 });
      expect(await login(name, 'AA:BB:CC:00:11:44')).toBe(false);
      expect(await login(name, MAC)).toBe(true);
      await acct('start', name, 'a2', MAC);
      expect(await open(name)).toEqual(['a2', 'b1']);
      expect(await login(name, 'AA:BB:CC:00:11:44')).toBe(false);
      expect(await disconnected()).toEqual(['a1']);
    });

    it('a router that boots with an old clock: the new session still wins', async () => {
      const { name } = await user(1);
      await acct('start', name, 'old', MAC, { at: -60 });
      await acct('start', name, 'new', MAC, { at: -86_400 });
      expect(await open(name)).toEqual(['new']);
      expect(await disconnected()).toEqual(['old']);
    });

    it('a delayed Start of the older session never drops the newer one', async () => {
      const { name } = await user(1);
      await acct('start', name, 'new', MAC, { at: -5 });
      await acct('start', name, 'old', MAC, { at: -30, delay: 30 });
      expect(await open(name)).toContain('new');
      expect(await disconnected()).toEqual([]);
    });

    it('an Interim shows the old session is still alive: it stays closed and is disconnected again', async () => {
      const { name } = await user(1);
      await acct('start', name, 'old', MAC, { at: -600 });
      await acct('start', name, 'new', MAC, { at: -30 });
      expect(await disconnected()).toEqual(['old']);
      await acct('interim-update', name, 'old', MAC, { secs: 600 });
      expect(await open(name)).toEqual(['new']);
      expect(await disconnected()).toEqual(['old']);
      // Its own Stop then records how it really ended.
      await acct('stop', name, 'old', MAC, { secs: 601, cause: 'Admin-Reset' });
      const old = await admin.query('SELECT acctterminatecause AS c FROM radacct WHERE acctuniqueid = $1', [
        `${name}/old`,
      ]);
      expect(old.rows).toEqual([{ c: 'Admin-Reset' }]);
    });

    it('a silent session closed as stale does not come back beside the one that took its place', async () => {
      const { name } = await user(1);
      await acct('start', name, 'old', MAC, { at: -1200 });
      await admin.query('SELECT radius_close_stale_sessions()');
      expect(await open(name)).toEqual([]);
      await acct('start', name, 'new', MAC);
      await acct('interim-update', name, 'old', MAC, { secs: 1200 });
      expect(await open(name)).toEqual(['new']);
      expect(await disconnected()).toEqual(['old']);
    });

    it('a session ID the rebooted router gave out again is never disconnected', async () => {
      const { name } = await user(1);
      await acct('start', name, 'x1', MAC, { at: -60 });
      await admin.query(`UPDATE radacct SET acctuniqueid = acctuniqueid || '-before' WHERE username = $1`, [
        name,
      ]);
      await acct('start', name, 'x1', MAC);
      expect(await open(name)).toEqual(['x1']);
      expect(await disconnected()).toEqual([]);
    });

    /** Two dialers on one MAC: each new session cuts the other, which reports its own Stop, until the limit of 3. */
    const dialTwice = async (name: string) => {
      await acct('start', name, 's0', MAC);
      for (const i of [1, 2, 3]) {
        expect(await login(name, MAC)).toBe(true);
        await acct('start', name, `s${i}`, MAC);
        expect(await open(name)).toEqual([`s${i}`]);
        expect(await disconnected()).toEqual([`s${i - 1}`]);
        await acct('stop', name, `s${i - 1}`, MAC, { cause: 'NAS-Request' });
      }
    };
    const later = (name: string, hours: number) =>
      admin.query(
        `UPDATE session_replacements SET replaced_at = replaced_at - make_interval(hours => $2) WHERE username = $1`,
        [name, hours],
      );

    it('two dialers on one MAC: after 3 replacements the next login is refused and the live session stays', async () => {
      const { name } = await user(1);
      await dialTwice(name);
      expect(await login(name, MAC)).toBe(false);
      expect(await login(name, 'aabb.cc00.1122')).toBe(false);
      expect(await open(name)).toEqual(['s3']);
      expect(await disconnected()).toEqual([]);
      // Refused only while the old session is live.
      await acct('stop', name, 's3', MAC, { cause: 'User-Request' });
      expect(await login(name, MAC)).toBe(true);
    });

    it('24 hours after its replacements a device may replace its session again', async () => {
      const { name } = await user(1);
      await dialTwice(name);
      await later(name, 23);
      expect(await login(name, MAC)).toBe(false);
      await later(name, 1);
      expect(await login(name, MAC)).toBe(true);
      await acct('start', name, 's4', MAC);
      expect(await open(name)).toEqual(['s4']);
      expect(await disconnected()).toEqual(['s3']);
    });

    it("the limit is per account and device: another device's reconnect is not counted", async () => {
      const { name } = await user(2);
      await acct('start', name, 'b1', 'AA:BB:CC:00:11:33', { at: -60 });
      await acct('start', name, 's0', MAC);
      for (const i of [1, 2, 3]) await acct('start', name, `s${i}`, MAC);
      await disconnected();
      expect(await login(name, MAC)).toBe(false);
      expect(await login(name, 'AA:BB:CC:00:11:33')).toBe(true);
      await acct('start', name, 'b2', 'AA:BB:CC:00:11:33');
      expect(await open(name)).toEqual(['b2', 's3']);
      expect(await disconnected()).toEqual(['b1']);
    });

    it('after 3 replacements an account that allows 2 logins keeps both, also after an outage closed them as stale', async () => {
      const { name } = await user(2);
      await dialTwice(name);
      expect(await login(name, MAC)).toBe(true);
      await acct('start', name, 's4', MAC);
      expect(await open(name)).toEqual(['s3', 's4']);
      expect(await login(name, MAC)).toBe(false);
      await admin.query(
        `UPDATE radacct SET acctupdatetime = now() - interval '20 minutes' WHERE username = $1 AND acctstoptime IS NULL`,
        [name],
      );
      await admin.query('SELECT radius_close_stale_sessions()');
      for (const sid of ['s4', 's3']) await acct('interim-update', name, sid, MAC);
      expect(await open(name)).toEqual(['s3', 's4']);
      expect(await disconnected()).toEqual([]);
    });

    it('cutting a stale session that is still alive counts as a replacement, once', async () => {
      const { name } = await user(1);
      await acct('start', name, 'old', MAC, { at: -1200 });
      await admin.query('SELECT radius_close_stale_sessions()');
      await acct('start', name, 'new', MAC);
      for (const secs of [1200, 1201]) await acct('interim-update', name, 'old', MAC, { secs });
      const n = await admin.query('SELECT count(*)::int AS n FROM session_replacements WHERE username = $1', [
        name,
      ]);
      expect(n.rows).toEqual([{ n: 1 }]);
      expect(await disconnected()).toEqual(['old']);
    });
  });

  it('setup check: a test CoA reaches the router from the worker; result on the router (ack/nak = reachable)', async () => {
    // Its own loopback address: router IPs are unique and 127.0.0.1 belongs to another test's router.
    const nasDev = await startFakeNas('Router-Secret-12345', 'nak', '127.0.0.3');
    try {
      const t = await tenant();
      const n = await nas(t, '127.0.0.3');
      const col = db.collection<NasDeviceDoc>('nas_devices');
      await col.updateOne({ _id: n }, { $set: { coaPort: nasDev.port, coaProbe: { requestedAt: now() } } });
      await db.collection<OutboxDoc>('outbox').insertOne({
        _id: new ObjectId(),
        tenantId: t,
        entity: 'nas',
        entityId: n,
        coaProbe: true,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now(),
        createdAt: now(),
      });
      await worker.drain();
      expect(nasDev.received.map((r) => r.code)).toEqual([40]);
      const probe = (await col.findOne({ _id: n }))?.coaProbe;
      expect(probe).toMatchObject({ result: 'nak' });
      expect(probe?.at).toBeInstanceOf(Date);
      // No coa_log row: the test request is not a customer action.
      expect(
        await db
          .collection('coa_log')
          .countDocuments({ nasIp: '127.0.0.3', username: 'isp-radius-coa-check' }),
      ).toBe(0);

      // Stale guard: a result for an older request never overwrites a newer one (new attempt / Re-test, CHR-005).
      const newer = new Date(Date.now() + 1000);
      await col.updateOne({ _id: n }, { $set: { coaProbe: { requestedAt: newer, attemptId: 'b2' } } });
      await db.collection<OutboxDoc>('outbox').insertOne({
        _id: new ObjectId(),
        tenantId: t,
        entity: 'nas',
        entityId: n,
        coaProbe: true,
        coaProbeRequestedAt: new Date(newer.getTime() - 60_000),
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now(),
        createdAt: now(),
      });
      await worker.drain();
      expect((await col.findOne({ _id: n }))?.coaProbe).toEqual({ requestedAt: newer, attemptId: 'b2' });
      expect(nasDev.received).toHaveLength(1);
      // the matching request gets its result
      await db.collection<OutboxDoc>('outbox').insertOne({
        _id: new ObjectId(),
        tenantId: t,
        entity: 'nas',
        entityId: n,
        coaProbe: true,
        coaProbeRequestedAt: newer,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now(),
        createdAt: now(),
      });
      await worker.drain();
      expect((await col.findOne({ _id: n }))?.coaProbe).toMatchObject({ requestedAt: newer, result: 'nak' });
    } finally {
      await nasDev.close();
    }
  });

  it('usage roll-up → FUP on at the cap (synced to RADIUS with a disconnect) → off at the next cycle → off when the cap is removed', async () => {
    const admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    try {
      const t = await tenant();
      const p = await plan(t, 'Capped');
      await db
        .collection<PlanDoc>('plans')
        .updateOne({ _id: p }, { $set: { dataCapBytes: 1_000_000, fupCycle: 'calendar_month' } });
      const sid = new ObjectId();
      const uname = `fup${run}`;
      await db.collection<SubscriberDoc>('subscribers').insertOne({
        _id: sid,
        tenantId: t,
        resellerId: null,
        ancestors: [],
        customerNo: 'C000009',
        username: uname,
        pppoePassword: crypto.encrypt('pw', `subscribers.pppoe:${sid.toHexString()}`),
        name: 'Cap User',
        phone: '+919876543211',
        address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
        billingType: 'prepaid',
        planId: p,
        expiresAt: new Date(Date.now() + 86_400_000),
        status: 'active',
        network: {},
        kyc: { status: 'pending' },
        tags: [],
        search: [],
        syncStatus: 'pending',
        version: 0,
        ...std(),
      });
      await enqueue(t, 'subscriber', sid);
      await worker.drain();
      const tid = (await one<{ id: number }>('SELECT id FROM tenants WHERE external_id = $1', [
        t.toHexString(),
      ]))!.id;
      const acctId = randomBytes(8).toString('hex');
      await admin.query(
        `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime,
                              acctupdatetime, acctinputoctets, acctoutputoctets)
         VALUES ($1, 'cap', $2, $3, '192.0.2.1', now() - interval '1 hour', now(), 100000, 500000)`,
        [tid, acctId, uname],
      );
      const job = new UsageJob(pool, client, db, log);
      const r1 = await job.run();
      expect(r1.fupOn).toBe(0);
      expect((await db.collection<SubscriberDoc>('subscribers').findOne({ _id: sid }))?.fup).toMatchObject({
        active: false,
        usedBytes: 600_000,
      });

      await admin.query(
        `UPDATE radacct SET acctoutputoctets = 950000, acctupdatetime = now() WHERE acctuniqueid = $1`,
        [acctId],
      );
      const r2 = await job.run();
      expect(r2).toMatchObject({ fupOn: 1 });
      const sub = await db.collection<SubscriberDoc>('subscribers').findOne({ _id: sid });
      expect(sub).toMatchObject({
        fup: { active: true, usedBytes: 1_050_000 },
        syncStatus: 'pending',
        version: 1,
      });
      const queued = await db.collection<OutboxDoc>('outbox').findOne({ entityId: sid, status: 'pending' });
      expect(queued?.coa).toEqual({ action: 'disconnect', reason: 'fup' });
      await worker.drain();
      expect(
        await one('SELECT fup_active FROM subscribers WHERE external_id = $1', [sid.toHexString()]),
      ).toEqual({
        fup_active: true,
      });
      expect((await job.run()).fupOn).toBe(0);

      // A new cycle (1st of next month, noon IST) counts from zero: FUP is lifted in RADIUS.
      // Month taken in IST: in the first 5½ h of the 1st (IST) the UTC month is still the previous one.
      const ist = new Date(Date.now() + 5.5 * 3_600_000);
      const nextCycle = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1, 6, 30));
      expect(await job.checkCaps(nextCycle)).toMatchObject({ fupOff: 1, fupOn: 0 });
      expect((await db.collection<SubscriberDoc>('subscribers').findOne({ _id: sid }))?.fup).toMatchObject({
        active: false,
        usedBytes: 0,
      });
      expect(
        (await db.collection<OutboxDoc>('outbox').findOne({ entityId: sid, status: 'pending' }))?.coa,
      ).toEqual({ action: 'disconnect', reason: 'fup' });
      await worker.drain();
      expect(
        await one('SELECT fup_active FROM subscribers WHERE external_id = $1', [sid.toHexString()]),
      ).toEqual({ fup_active: false });

      // Back in this cycle the usage is still over the cap, so FUP comes back on.
      expect(await job.checkCaps()).toMatchObject({ fupOn: 1 });
      await worker.drain();

      await db.collection<PlanDoc>('plans').updateOne({ _id: p }, { $unset: { dataCapBytes: '' } });
      expect((await job.run()).fupOff).toBe(1);
      await worker.drain();
      expect(
        await one('SELECT fup_active FROM subscribers WHERE external_id = $1', [sid.toHexString()]),
      ).toEqual({
        fup_active: false,
      });
      const daily = await one<{ total: string }>(
        'SELECT sum(bytes_in + bytes_out)::text AS total FROM usage_daily WHERE tenant_id = $1 AND username = $2',
        [tid, uname],
      );
      expect(daily?.total).toBe('1050000');
    } finally {
      await admin.end();
    }
  });

  it('import job creates queued rows, reports races, and resumes after a crash without false errors', async () => {
    const t = await tenant();
    const batchId = new ObjectId();
    await db.collection<ImportBatchDoc>('import_batches').insertOne({
      _id: batchId,
      tenantId: t,
      source: 'excel',
      fileName: 'x.xlsx',
      status: 'queued',
      counts: { read: 3, valid: 3, created: 0, failed: 0 },
      errors: [],
      createdBy: 'tester',
      createdAt: now(),
    });
    const input = (username: string) => ({
      username,
      name: 'Imported',
      phone: '+919800000000',
      address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
      billingType: 'prepaid' as const,
      network: {},
      tags: [],
    });
    const rows = ['imp-a', 'imp-b', 'imp-c'].map((u, i) => {
      const _id = new ObjectId();
      return {
        _id,
        batchId,
        tenantId: t,
        row: i + 2,
        input: { ...input(u), pppoePassword: crypto.encrypt(`pw-${u}`, `import_rows:${_id.toHexString()}`) },
        status: 'pending' as const,
        createdAt: now(),
      };
    });
    await db.collection<ImportRowDoc>('import_rows').insertMany(rows);
    // imp-b taken meanwhile by someone else; imp-c already created by this batch before a crash.
    await insertSubscriber(
      client,
      db,
      crypto,
      { tenantId: t, actor: 'other' },
      { ...input('imp-b'), pppoePassword: 'x' },
    );
    await insertSubscriber(
      client,
      db,
      crypto,
      { tenantId: t, actor: 'tester', importBatchId: batchId },
      { ...input('imp-c'), pppoePassword: 'pw-imp-c' },
    );

    const job = new ImportJob(client, db, crypto, log);
    expect(await job.run()).toMatchObject({ batches: 1, created: 2, failed: 1 });
    const batch = await db.collection<ImportBatchDoc>('import_batches').findOne({ _id: batchId });
    expect(batch).toMatchObject({ status: 'done', counts: { created: 2, failed: 1 } });
    expect(batch!.errors).toEqual([
      { row: 3, column: 'username', message: 'Username was taken by another subscriber meanwhile' },
    ]);
    const a = await db.collection<SubscriberDoc>('subscribers').findOne({ tenantId: t, username: 'imp-a' });
    expect(a).toMatchObject({ importBatchId: batchId, syncStatus: 'pending', createdBy: 'tester' });
    expect(crypto.decrypt(a!.pppoePassword!, `subscribers.pppoe:${a!._id.toHexString()}`)).toBe('pw-imp-a');
    expect(await db.collection('outbox').countDocuments({ entityId: a!._id })).toBe(1);
    const left = await db.collection<ImportRowDoc>('import_rows').find({ batchId }).toArray();
    expect(left.every((r) => r.status !== 'pending' && !('input' in r))).toBe(true);
    expect((await job.run()).batches).toBe(0);
  });

  it('a reseller’s import makes the rows that reseller’s customers', async () => {
    const t = await tenant();
    const resellerId = new ObjectId();
    const batchId = new ObjectId();
    await db.collection<ImportBatchDoc>('import_batches').insertOne({
      _id: batchId,
      tenantId: t,
      resellerId,
      source: 'excel',
      fileName: 'r.xlsx',
      status: 'queued',
      counts: { read: 1, valid: 1, created: 0, failed: 0 },
      errors: [],
      createdBy: 'reseller-user',
      createdAt: now(),
    });
    const _id = new ObjectId();
    await db.collection<ImportRowDoc>('import_rows').insertOne({
      _id,
      batchId,
      tenantId: t,
      row: 2,
      input: {
        username: 'res-imp-a',
        name: 'Imported',
        phone: '+919800000001',
        address: {
          line1: 'x',
          city: 'Seppa',
          state: 'Arunachal Pradesh',
          stateCode: '12',
          pincode: '790102',
        },
        billingType: 'prepaid',
        network: {},
        tags: [],
        pppoePassword: crypto.encrypt('pw-res', `import_rows:${_id.toHexString()}`),
      },
      status: 'pending',
      createdAt: now(),
    });
    expect(await new ImportJob(client, db, crypto, log).run()).toMatchObject({ batches: 1, created: 1 });
    const s = await db
      .collection<SubscriberDoc>('subscribers')
      .findOne({ tenantId: t, username: 'res-imp-a' });
    expect(s).toMatchObject({ resellerId, ancestors: [resellerId], importBatchId: batchId });
  });

  it('a row’s own owner (reseller_code) wins over the batch', async () => {
    const t = await tenant();
    const [l1, l2] = [new ObjectId(), new ObjectId()];
    const batchId = new ObjectId();
    await db.collection<ImportBatchDoc>('import_batches').insertOne({
      _id: batchId,
      tenantId: t,
      resellerId: l1,
      source: 'excel',
      fileName: 'r.xlsx',
      status: 'queued',
      counts: { read: 1, valid: 1, created: 0, failed: 0 },
      errors: [],
      createdBy: 'reseller-user',
      createdAt: now(),
    });
    const _id = new ObjectId();
    await db.collection<ImportRowDoc>('import_rows').insertOne({
      _id,
      batchId,
      tenantId: t,
      row: 2,
      resellerId: l2,
      ancestors: [l1, l2],
      input: {
        username: 'sub-imp-a',
        name: 'Imported',
        phone: '+919800000002',
        address: {
          line1: 'x',
          city: 'Seppa',
          state: 'Arunachal Pradesh',
          stateCode: '12',
          pincode: '790102',
        },
        billingType: 'prepaid',
        network: {},
        tags: [],
        pppoePassword: crypto.encrypt('pw-sub', `import_rows:${_id.toHexString()}`),
      },
      status: 'pending',
      createdAt: now(),
    });
    expect(await new ImportJob(client, db, crypto, log).run()).toMatchObject({ batches: 1, created: 1 });
    const s = await db
      .collection<SubscriberDoc>('subscribers')
      .findOne({ tenantId: t, username: 'sub-imp-a' });
    expect(s).toMatchObject({ resellerId: l2, ancestors: [l1, l2], importBatchId: batchId });
  });

  it('only one worker leads', async () => {
    expect(await worker.holdLease()).toBe(true);
    const other = new OutboxWorker(db, new RadiusSync(pool, db, crypto, PW_KEY), log);
    expect(await other.holdLease()).toBe(false);
  });

  it('a change reaches PostgreSQL in under 2 s through the running loop (TRD §12)', async () => {
    const loop = worker.start();
    const t = await tenant();
    const n = await nas(t, ip(9));
    const t0 = Date.now();
    await enqueue(t, 'nas', n);
    let seen = false;
    while (Date.now() - t0 < 5000 && !seen) {
      seen = !!(await one('SELECT 1 AS ok FROM nas WHERE external_id = $1', [n.toHexString()]));
      if (!seen) await new Promise((r) => setTimeout(r, 50));
    }
    const ms = Date.now() - t0;
    await worker.stop();
    await loop;
    expect(seen).toBe(true);
    expect(ms).toBeLessThan(2000);
  });
});

describe('password learning (docs/design/password-learning.md)', () => {
  // Synthetic data only. The admin pool calls radius_learn as FreeRADIUS would (key from the session setting).
  let admin: pg.Pool;
  // Its own worker: an earlier test stops the shared one (drain is then a no-op).
  let lw: OutboxWorker;
  let t: ObjectId;
  let r: ObjectId;
  let p: ObjectId;
  const nasIp = ip(80);
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    lw = new OutboxWorker(db, new RadiusSync(pool, db, crypto, PW_KEY), log);
    t = await tenant();
    p = await plan(t, 'Learn plan');
    r = new ObjectId();
    await db.collection('resellers').insertOne({
      _id: r,
      tenantId: t,
      parentId: null,
      ancestors: [],
      level: 1,
      code: `R-${String(Number.parseInt(run, 16)).padStart(4, '0')}`,
      name: 'Learning reseller',
      ownerName: 'Owner',
      creditLimitPaise: 0,
      canCreateSubResellers: false,
      status: 'active',
      passwordLearning: {
        mode: 'trust_first',
        until: new Date(Date.now() + 14 * 86_400_000),
        openedBy: 'test',
        openedAt: new Date(),
      },
      version: 0,
      ...std(),
    });
    const n = await nas(t, nasIp);
    await db.collection<NasDeviceDoc>('nas_devices').updateOne({ _id: n }, { $set: { resellerId: r } });
    await enqueue(t, 'nas', n);
    await enqueue(t, 'learn_window', r);
    await lw.drain();
  });
  afterAll(async () => {
    await admin?.end();
  });

  const pendingSub = async (username: string) => {
    const _id = new ObjectId();
    await db.collection<SubscriberDoc>('subscribers').insertOne({
      _id,
      tenantId: t,
      resellerId: r,
      ancestors: [r],
      customerNo: `L-${username}`,
      username,
      passwordState: 'pending',
      learnEpoch: 0,
      name: 'Synthetic Learner',
      phone: '+919000000000',
      address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
      billingType: 'prepaid',
      planId: p,
      expiresAt: new Date(Date.now() + 86_400_000),
      status: 'active',
      network: {},
      kyc: { status: 'pending' },
      tags: [],
      search: [],
      syncStatus: 'pending',
      version: 0,
      ...std(),
    });
    await enqueue(t, 'subscriber', _id);
    await lw.drain();
    return _id;
  };
  /** One FreeRADIUS session: the key is a session setting, as on the FreeRADIUS role. */
  const withKey = async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
    const c = await admin.connect();
    try {
      await c.query(`SELECT set_config('app.pw_key', $1, false)`, [PW_KEY]);
      return await fn(c);
    } finally {
      c.release();
    }
  };
  const learn = (u: string, pw: string, mac = 'AA-BB-CC-00-00-0A') =>
    withKey(
      async (c) =>
        (
          await c.query<{ r: string }>('SELECT radius_learn($1, $2, $3, $4) AS r', [
            nasIp,
            u,
            Buffer.from(pw, 'utf8').toString('hex'),
            mac,
          ])
        ).rows[0]!.r,
    );
  const check = (u: string) =>
    withKey(
      async (c) =>
        (
          await c.query<{ attribute: string; value: string }>(
            'SELECT attribute, value FROM radius_check($1, $2, NULL)',
            [nasIp, u],
          )
        ).rows,
    );
  const setMode = async (mode: 'confirm' | 'trust_first') => {
    await db.collection('resellers').updateOne({ _id: r }, { $set: { 'passwordLearning.mode': mode } });
    await enqueue(t, 'learn_window', r);
    await lw.drain();
  };

  it('syncs the window, the router owner and the pending state; pending never gets a password', async () => {
    expect(
      await one<{ mode: string }>('SELECT mode FROM learn_windows WHERE reseller_ext = $1', [
        r.toHexString(),
      ]),
    ).toEqual({ mode: 'trust_first' });
    expect(
      await one<{ reseller_ext: string }>('SELECT reseller_ext FROM nas WHERE nasname = $1', [nasIp]),
    ).toEqual({ reseller_ext: r.toHexString() });
    const u = `lp${run}`;
    await pendingSub(u);
    expect(
      await one<{ pw_state: string; enc: boolean }>(
        'SELECT pw_state, password_enc IS NOT NULL AS enc FROM subscribers WHERE username = $1',
        [u],
      ),
    ).toEqual({ pw_state: 'pending', enc: false });
    const rows = await check(u);
    expect(rows).toEqual([{ attribute: 'Tmp-String-1', value: 'learn-trust' }]);
    expect(rows.some((x) => x.attribute === 'Cleartext-Password')).toBe(false);
  });

  it('trust_first: two attempts at once, exactly one learns; the sync keeps it until copied; the copy-back is audited without the value', async () => {
    const u = `lr${run}`;
    const id = await pendingSub(u);
    const results = await Promise.all([learn(u, 'Race-One-1'), learn(u, 'Race-Two-2')]);
    // The loser waits on the row lock ('taken'), or reads after the winner committed ('ineligible').
    expect(results.filter((x) => x === 'learned')).toHaveLength(1);
    expect(results.filter((x) => x !== 'learned')[0]).toMatch(/^(taken|ineligible)$/);
    const winner = await withKey(
      async (c) =>
        (
          await c.query<{ value: string }>(
            `SELECT value FROM radius_check($1, $2, NULL) WHERE attribute = 'Cleartext-Password'`,
            [nasIp, u],
          )
        ).rows[0]!.value,
    );
    expect(['Race-One-1', 'Race-Two-2']).toContain(winner);
    // MongoDB still says pending (not copied yet): a sync of this epoch keeps the learned password.
    await enqueue(t, 'subscriber', id);
    await lw.drain();
    expect(
      await one<{ pw_state: string }>('SELECT pw_state FROM subscribers WHERE username = $1', [u]),
    ).toEqual({ pw_state: 'learned' });
    const copy = new PasswordLearnCopy(pool, client, db, crypto, PW_KEY);
    expect((await copy.run()).copied).toBeGreaterThanOrEqual(1);
    const doc = await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id });
    expect(doc).toMatchObject({
      passwordState: 'learned',
      learned: { mode: 'trust_first', mac: 'AA:BB:CC:00:00:0A' },
    });
    expect(crypto.decrypt(doc!.pppoePassword!, `subscribers.pppoe:${id.toHexString()}`)).toBe(winner);
    const audit = await db
      .collection('audit_logs')
      .findOne({ action: 'subscriber.password_learned', 'entity.id': id.toHexString() });
    expect(audit?.after).toMatchObject({ mode: 'trust_first', mac: 'AA:BB:CC:00:00:0A' });
    expect(JSON.stringify(audit)).not.toMatch(/Race-One|Race-Two/);
    expect(
      await one<{ n: string }>(
        'SELECT count(*)::text AS n FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = $1 AND pl.pw_enc IS NOT NULL',
        [u],
      ),
    ).toEqual({ n: '0' });
  });

  it('a pending subscriber changed by the bulk password change is never overwritten by a later learn', async () => {
    const u = `lb${run}`;
    const id = await pendingSub(u);
    const cur = (await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id }))!;
    // The same writer the Excel bulk change (POST /subscribers/passwords/import) uses.
    await changePasswords(client, db, crypto, {
      tenantId: t,
      actor: { id: 'tester', type: 'staff', name: 'Tester' },
      items: [{ cur, password: 'Bulk-Pass-1' }],
    });
    const after = (await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id }))!;
    expect(after.passwordState).toBeUndefined();
    expect(after.learnEpoch).toBe(1);
    // Before the sync reaches RADIUS: a trust_first login still learns there (PostgreSQL says pending, epoch 0) …
    expect(await learn(u, 'Learned-Later-9')).toBe('learned');
    // … and a confirm candidate is confirmed for the old epoch; the copy-back refuses both (no longer pending).
    await admin.query(
      `INSERT INTO password_learn (tenant_id, subscriber_id, username, nas, mode, epoch, pw_enc, state, decided_at, external_id)
       SELECT tenant_id, id, username, $2, 'confirm', 0, radius_encrypt_password('Confirmed-Later-8', $3), 'confirmed',
              now(), external_id
         FROM subscribers WHERE username = $1`,
      [u, nasIp, PW_KEY],
    );
    await new PasswordLearnCopy(pool, client, db, crypto, PW_KEY).run();
    let doc = (await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id }))!;
    expect(crypto.decrypt(doc.pppoePassword!, `subscribers.pppoe:${id.toHexString()}`)).toBe('Bulk-Pass-1');
    expect(doc.passwordState).toBeUndefined();
    // The sync then writes the staff password and voids every learn row of the old epoch in the same transaction.
    await lw.drain();
    expect(
      await one<{ pw_state: string; learn_epoch: number }>(
        'SELECT pw_state, learn_epoch FROM subscribers WHERE username = $1',
        [u],
      ),
    ).toEqual({ pw_state: 'set', learn_epoch: 1 });
    const pass = await withKey(
      async (c) =>
        (
          await c.query<{ value: string }>(
            `SELECT value FROM radius_check($1, $2, NULL) WHERE attribute = 'Cleartext-Password'`,
            [nasIp, u],
          )
        ).rows[0]?.value,
    );
    expect(pass).toBe('Bulk-Pass-1');
    expect(
      await one<{ n: string }>(
        `SELECT count(*)::text AS n FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id
          WHERE s.username = $1 AND (pl.state NOT IN ('discarded') OR pl.pw_enc IS NOT NULL) AND pl.copied_at IS NULL`,
        [u],
      ),
    ).toEqual({ n: '0' });
    // Later logins never learn again, and nothing more is copied.
    expect(await learn(u, 'Learned-Even-Later-7')).toBe('ineligible');
    await new PasswordLearnCopy(pool, client, db, crypto, PW_KEY).run();
    doc = (await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id }))!;
    expect(crypto.decrypt(doc.pppoePassword!, `subscribers.pppoe:${id.toHexString()}`)).toBe('Bulk-Pass-1');
  });

  it('confirm: every printable ASCII character survives the hex hand-over; limits stop a fourth attempt a minute', async () => {
    await setMode('confirm');
    const printable = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join(
      '',
    );
    for (const [i, pw] of [printable.slice(0, 64), printable.slice(64)].entries()) {
      const u = `lh${i}${run}`;
      await pendingSub(u);
      expect(await learn(u, pw)).toBe('stored');
      const back = await one<{ pw: string }>(
        `SELECT pgp_sym_decrypt(pl.pw_enc, $2) AS pw FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id
          WHERE s.username = $1`,
        [u, PW_KEY],
      );
      expect(back).toEqual({ pw });
    }
    const u = `ll${run}`;
    await pendingSub(u);
    const got = [];
    for (let i = 1; i <= 4; i++) got.push(await learn(u, `Limit-Me-${i}`));
    expect(got).toEqual(['stored', 'stored', 'stored', 'limited']);
    expect(await learn(`ls${run}`, 'x y')).toBe('ineligible');
  });

  it('a confirmed candidate is copied only while MongoDB is still pending at that epoch', async () => {
    const u = `le${run}`;
    const id = await pendingSub(u);
    expect(await learn(u, 'Epoch-Pass-1')).toBe('stored');
    await admin.query(
      `UPDATE password_learn SET state = 'confirmed', decided_at = now()
        WHERE subscriber_id = (SELECT id FROM subscribers WHERE username = $1)`,
      [u],
    );
    await db.collection<SubscriberDoc>('subscribers').updateOne({ _id: id }, { $set: { learnEpoch: 1 } });
    await new PasswordLearnCopy(pool, client, db, crypto, PW_KEY).run();
    expect(await db.collection<SubscriberDoc>('subscribers').findOne({ _id: id })).toMatchObject({
      passwordState: 'pending',
    });
    expect(
      await one<{ reason: string }>(
        'SELECT pl.reason FROM password_learn pl JOIN subscribers s ON s.id = pl.subscriber_id WHERE s.username = $1',
        [u],
      ),
    ).toEqual({ reason: 'reset' });
  });

  it('a row this key cannot read (e.g. before a key rotation) is dropped alone; the others still copy', async () => {
    const u = `lk${run}`;
    await pendingSub(u);
    // The app role cannot insert here (only FreeRADIUS' radius_learn does): seed as admin.
    const { id } = (
      await admin.query<{ id: string }>(
        `INSERT INTO password_learn (tenant_id, subscriber_id, username, nas, mode, epoch, pw_enc, state, decided_at)
       SELECT tenant_id, id, username, $2, 'confirm', 0, radius_encrypt_password('Old-Key-Pass-1', 'another-key-123456'),
              'confirmed', now()
         FROM subscribers WHERE username = $1
       RETURNING id::text`,
        [u, nasIp],
      )
    ).rows[0]!;
    await new PasswordLearnCopy(pool, client, db, crypto, PW_KEY).run();
    expect(
      await one<{ state: string; reason: string; gone: boolean }>(
        'SELECT state, reason, pw_enc IS NULL AS gone FROM password_learn WHERE id = $1',
        [id],
      ),
    ).toEqual({ state: 'discarded', reason: 'undecryptable', gone: true });
  });

  it('after the window: pending is refused with "Password not set"', async () => {
    const u = `lw${run}`;
    await pendingSub(u);
    await db
      .collection('resellers')
      .updateOne({ _id: r }, { $set: { 'passwordLearning.endedAt': new Date() } });
    await enqueue(t, 'learn_window', r);
    await lw.drain();
    expect(
      await one('SELECT 1 AS x FROM learn_windows WHERE reseller_ext = $1', [r.toHexString()]),
    ).toBeUndefined();
    expect(await check(u)).toEqual([
      { attribute: 'Auth-Type', value: 'Reject' },
      { attribute: 'Tmp-String-0', value: 'Password not set' },
    ]);
  });
});
