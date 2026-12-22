import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  connectMongo,
  insertSubscriber,
  migrate,
  type AuditLogDoc,
  type CoaLogDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { RadiusCoaClient } from '@isp/radius-client';
import { CoaSender } from '../src/coa.js';
import { OutboxWorker } from '../src/outbox-worker.js';
import { RadiusSync } from '../src/radius-sync.js';

/** The real CLI (built) and the real worker: what an operator runs, down to the RADIUS rows. */
const CLI = fileURLToPath(new URL('../../api/dist/cli.js', import.meta.url));
const run = randomBytes(3).toString('hex');
const log = pino({ level: 'silent' });
const std = () => ({ createdAt: new Date(), updatedAt: new Date(), createdBy: 'test', updatedBy: 'test' });

let client: MongoClient;
let db: Db;
let pool: pg.Pool;
let mongoUrl: string;
let worker: OutboxWorker;
const crypto = new FieldCrypto(randomBytes(32).toString('base64'));

let slug: string;
let t: ObjectId;
let r1: ObjectId;
let r2: ObjectId;
let sub: ObjectId;
const batchA = new ObjectId();
const batchB = new ObjectId();

const subs = () => db.collection<SubscriberDoc>('subscribers');
const live = (f: object = {}) => subs().countDocuments({ tenantId: t, status: { $ne: 'deleted' }, ...f });
const radiusUsers = async () =>
  (
    await pool.query<{ username: string }>(
      `SELECT s.username FROM subscribers s JOIN tenants t ON t.id = s.tenant_id
        WHERE t.external_id = $1 ORDER BY 1`,
      [t.toHexString()],
    )
  ).rows.map((r) => r.username);

const cli = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) => {
    const p = execFile(
      process.execPath,
      [CLI, 'subscribers-delete', '--tenant', slug, ...args],
      { env: { ...process.env, MONGO_URL: mongoUrl }, encoding: 'utf8' },
      (_e, stdout, stderr) => done({ code: p.exitCode ?? -1, out: stdout + stderr }),
    );
  });

async function reseller(code: string, ancestors: ObjectId[] = []): Promise<ObjectId> {
  const _id = new ObjectId();
  await db.collection('resellers').insertOne({
    _id,
    tenantId: t,
    parentId: ancestors.at(-1) ?? null,
    ancestors,
    level: ancestors.length + 1,
    code,
    name: `Reseller ${code}`,
    ownerName: 'Synthetic Owner',
    phone: '+919000000001',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    version: 0,
    ...std(),
  });
  return _id;
}

const add = (
  username: string,
  resellerId: ObjectId,
  importBatchId?: ObjectId,
  network: SubscriberDoc['network'] = {},
) =>
  insertSubscriber(
    client,
    db,
    crypto,
    {
      tenantId: t,
      actor: 'test',
      resellerId,
      ancestors: [resellerId],
      ...(importBatchId ? { importBatchId } : {}),
    },
    {
      username,
      pppoePassword: 'synthetic-pw',
      name: 'Synthetic Person',
      phone: '+919000000000',
      address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
      billingType: 'prepaid',
      network,
      tags: [],
    },
  );

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_deltest_${run}`;
  mongoUrl = url.toString();
  ({ client, db } = await connectMongo(mongoUrl, 5));
  await migrate(db);
  pool = new pg.Pool({ connectionString: process.env.RADIUS_DB_URL, max: 4 });
  worker = new OutboxWorker(
    db,
    new RadiusSync(pool, db, crypto, 'test-pgcrypto-key-0123456789'),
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

/** r1: two in batch A, one in batch B; its sub-reseller and r2 have one each in batch A. */
beforeEach(async () => {
  slug = `d${run}${randomBytes(2).toString('hex')}`;
  t = new ObjectId();
  await db.collection('tenants').insertOne({
    _id: t,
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
  r1 = await reseller('R-0001');
  r2 = await reseller('R-0002');
  sub = await reseller('R-0003', [r1]);
  await add('own-a1', r1, batchA, { staticIp: '100.64.9.1' });
  await add('own-a2', r1, batchA);
  await add('own-b1', r1, batchB);
  await add('sub-a1', sub, batchA);
  await add('other-a1', r2, batchA);
  await worker.drain();
  expect(await radiusUsers()).toEqual(['other-a1', 'own-a1', 'own-a2', 'own-b1', 'sub-a1']);
});

const audits = () =>
  db.collection<AuditLogDoc>('audit_logs').find({ tenantId: t, action: 'subscriber.delete' }).toArray();

describe('cli subscribers-delete', () => {
  it('dry run: counts by status and batch, nothing changed, no personal data printed', async () => {
    const before = await subs().find({ tenantId: t }).toArray();
    const r = await cli('--reseller', 'R-0001');
    expect(r.code).toBe(0);
    expect(r.out).toContain('selected: 3 subscribers of R-0001');
    expect(r.out).toContain('status active: 3');
    expect(r.out).toContain(`batch ${batchA.toHexString()}: 2`);
    expect(r.out).toContain(`batch ${batchB.toHexString()}: 1`);
    expect(r.out).not.toMatch(/own-|Synthetic|90000|synthetic-pw/);
    expect(await subs().find({ tenantId: t }).toArray()).toEqual(before);
    expect(await audits()).toEqual([]);
  });

  it('--apply refuses without --expect or with another count; bad input never widens the run', async () => {
    const bad = [
      ['R-0001', '--apply'],
      ['R-0001', '--apply', '--expect', '2'],
      ['R-0001', '--apply', '--expect', '3x'],
      ['R-0001', '--apply', '--expect', '3', '--import-batch', ''],
      ['R-0001', '--apply', '--expect', '3', batchA.toHexString()],
      ['R-9999', '--apply', '--expect', '0'],
    ];
    const codes = await Promise.all(bad.map(async (args) => (await cli('--reseller', ...args)).code));
    expect(codes).toEqual(bad.map(() => 1));
    expect(await live()).toBe(5);
    expect(await audits()).toEqual([]);
  });

  it('--apply deletes only that reseller and batch, clears RADIUS, frees names and IPs, audits; re-run is a no-op', async () => {
    await subs().updateOne(
      { tenantId: t, username: 'own-a1' },
      { $set: { 'network.fixedPoolId': new ObjectId(), 'network.fixedNasId': new ObjectId() } },
    );
    const args = ['--reseller', 'R-0001', '--import-batch', batchA.toHexString(), '--apply'];
    const r = await cli(...args, '--expect', '2');
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('done: 2 deleted');
    expect(r.out).not.toMatch(/own-|Synthetic|90000|synthetic-pw/);

    const gone = await subs().find({ tenantId: t, status: 'deleted' }).sort({ customerNo: 1 }).toArray();
    expect(gone.map((s) => s.deletedUsername)).toEqual(['own-a1', 'own-a2']);
    for (const s of gone) {
      expect(s.username).toBeUndefined();
      expect(s.network).toEqual({});
      expect(s.deletedAt).toBeInstanceOf(Date);
    }

    await worker.drain();
    expect(await radiusUsers()).toEqual(['other-a1', 'own-b1', 'sub-a1']);
    const coa = await db
      .collection<CoaLogDoc>('coa_log')
      .find({ tenantId: t, 'trigger.type': 'delete' })
      .toArray();
    expect(coa.map((c) => [c.type, c.username]).sort()).toEqual([
      ['disconnect', 'own-a1'],
      ['disconnect', 'own-a2'],
    ]);

    const log = await audits();
    expect(log.map((a) => a.entity.id).sort()).toEqual(gone.map((s) => s._id.toHexString()).sort());
    expect(log.every((a) => a.actor.id === 'cli')).toBe(true);
    expect(log[0]!.after).toMatchObject({ status: 'deleted' });

    // Re-run: the old count is refused, the new one (0) does nothing.
    expect((await cli(...args, '--expect', '2')).code).toBe(1);
    expect((await cli(...args, '--expect', '0')).code).toBe(0);
    expect(await audits()).toHaveLength(2);
    expect(await live()).toBe(3);

    // The same username and static IP can be imported again.
    await add('own-a1', r1, new ObjectId(), { staticIp: '100.64.9.1' });
    await worker.drain();
    expect(await radiusUsers()).toContain('own-a1');
  });

  it('more than one batch of 50', async () => {
    const big = new ObjectId();
    for (let i = 0; i < 53; i++) await add(`big-${i}`, r2, big);
    const r = await cli(
      '--reseller',
      'r-0002',
      '--import-batch',
      big.toHexString(),
      '--expect',
      '53',
      '--apply',
    );
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('50 of 53 deleted');
    expect(await live({ resellerId: r2 })).toBe(1);
  });

  it.each(['recharges', 'payments', 'invoices'])(
    'a subscriber with %s refuses the whole run, dry or not',
    async (name) => {
      const s = await subs().findOne({ tenantId: t, username: 'own-b1' });
      // Only the link matters here; the full billing documents have their own tests.
      await db
        .collection(name)
        .insertOne({ tenantId: t, subscriberId: s!._id }, { bypassDocumentValidation: true });
      for (const args of [[], ['--apply', '--expect', '3']]) {
        const r = await cli('--reseller', 'R-0001', ...args);
        expect(r.code).toBe(1);
        expect(r.out).toContain(`billing history exists: 1 with ${name}`);
      }
      expect(await live()).toBe(5);
      // Outside the selected batch it does not block.
      expect((await cli('--reseller', 'R-0001', '--import-batch', batchA.toHexString())).code).toBe(0);
    },
  );
});
