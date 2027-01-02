import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectMongo,
  incidents,
  integrationClients,
  integrationEvents,
  migrate,
  nasHealth,
  webhookDeliveries,
  type NasDeviceDoc,
  type PaymentDoc,
  type SubscriberDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { IntegrationJobs, SIGNATURE_HEADER } from '../src/integrations.js';

let client: MongoClient;
let db: Db;
let pool: pg.Pool;
let admin: pg.Pool;
let jobs: IntegrationJobs;
let server: Server;
let pgTenant: number;
const crypto = new FieldCrypto(randomBytes(32).toString('base64'));
const log = pino({ level: 'silent' });
const run = randomBytes(3).toString('hex');
const tenantId = new ObjectId();
const subId = new ObjectId();
const nasId = new ObjectId();
const clientId = new ObjectId();
const username = `IntUser${run}`;
const nasIp = `198.18.${Number.parseInt(run.slice(0, 2), 16)}.${Number.parseInt(run.slice(2, 4), 16)}`;
const SECRET = 'whsec_test_secret';
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let failNext = 0;
const std = () => ({ createdAt: new Date(), updatedAt: new Date(), createdBy: 'test', updatedBy: 'test' });

const types = async () =>
  (
    await integrationEvents(db)
      .find({ tenantId }, { sort: { _id: 1 } })
      .toArray()
  ).map((e) => e.type);

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_wint_${run}`;
  ({ client, db } = await connectMongo(url.toString(), 5));
  await migrate(db);
  pool = new pg.Pool({ connectionString: process.env.RADIUS_DB_URL, max: 4 });
  admin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL, max: 2 });
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      if (failNext > 0) {
        failNext--;
        res.writeHead(500).end();
      } else res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  await db.collection<TenantDoc>('tenants').insertOne({
    _id: tenantId,
    slug: `int${run}`,
    name: 'Int ISP',
    legalName: 'Int ISP',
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
  pgTenant = (
    await admin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $3) RETURNING id',
      [tenantId.toHexString(), `int${run}`, 'Int ISP'],
    )
  ).rows[0]!.id;
  await db.collection<NasDeviceDoc>('nas_devices').insertOne({
    _id: nasId,
    tenantId,
    name: 'POP-1',
    ip: nasIp,
    radiusSecret: crypto.encrypt('Router-Secret-12345', `nas.secret:${nasId.toHexString()}`),
    coaPort: 3799,
    status: 'active',
    version: 0,
    ...std(),
  });
  await integrationClients(db).insertOne({
    _id: clientId,
    tenantId,
    name: 'Samadhan',
    keyId: randomBytes(8).toString('hex'),
    keyHash: 'a'.repeat(64),
    scopes: ['staff'],
    ipAllow: ['127.0.0.1'],
    webhook: {
      url: `http://127.0.0.1:${port}/hooks`,
      secret: crypto.encrypt(SECRET, `integration.webhook:${clientId.toHexString()}`),
    },
    status: 'active',
    ...std(),
  });
  jobs = new IntegrationJobs(pool, db, crypto, log, {
    silenceSecs: 720,
    rejectBurst: 5,
    rejectWindowSecs: 600,
    expiringDays: [7, 3, 1],
  });
});

afterAll(async () => {
  await admin?.query('DELETE FROM radacct WHERE tenant_id = $1', [pgTenant]).catch(() => {});
  await admin?.query('DELETE FROM radpostauth WHERE tenant_id = $1', [pgTenant]).catch(() => {});
  await admin?.query('DELETE FROM tenants WHERE id = $1', [pgTenant]).catch(() => {});
  await db?.dropDatabase();
  await client?.close();
  await pool?.end();
  await admin?.end();
  await new Promise((r) => server?.close(r));
});

describe('integration events', () => {
  it('subscriber changes: first sight, no-op, suspension, deletion', async () => {
    await db.collection<SubscriberDoc>('subscribers').insertOne({
      _id: subId,
      tenantId,
      resellerId: null,
      ancestors: [],
      customerNo: `C${run}`,
      username,
      pppoePassword: crypto.encrypt('pw', `subscribers.pppoe:${subId.toHexString()}`),
      name: 'Asha',
      phone: '+919812345678',
      address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
      billingType: 'prepaid',
      expiresAt: new Date(Date.now() + 86_400_000),
      status: 'active',
      network: {},
      kyc: { status: 'pending' },
      tags: [],
      search: [],
      syncStatus: 'synced',
      version: 0,
      ...std(),
    });
    await jobs.subscribers();
    expect(await types()).toEqual(['subscriber.updated']);
    await jobs.subscribers();
    expect(await types()).toEqual(['subscriber.updated']);

    await db.collection<SubscriberDoc>('subscribers').updateOne(
      { _id: subId },
      {
        $set: { status: 'suspended', suspendReason: 'manual', updatedAt: new Date() },
        $inc: { version: 1 },
      },
    );
    await jobs.subscribers();
    expect(await types()).toEqual(['subscriber.updated', 'subscriber.status_changed', 'subscriber.updated']);

    await db.collection<SubscriberDoc>('subscribers').updateOne(
      { _id: subId },
      {
        $set: { status: 'active', updatedAt: new Date() },
        $unset: { suspendReason: '' },
        $inc: { version: 1 },
      },
    );
    await jobs.subscribers();
    const e = await integrationEvents(db).findOne(
      { tenantId, type: 'subscriber.updated' },
      { sort: { _id: -1 } },
    );
    expect(e?.data.profile).toMatchObject({
      subscriberId: subId.toHexString(),
      status: 'active',
      phone: '+919812345678',
    });
    expect(JSON.stringify(e)).not.toContain('pppoePassword');
  });

  it('a router silent with customers online opens an incident; a new packet resolves it', async () => {
    const uid = randomBytes(8).toString('hex');
    await admin.query(
      `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
       VALUES ($1, 's1', $2, $3, $4::inet, now() - interval '2 hours', now() - interval '20 minutes')`,
      [pgTenant, uid, username.toLowerCase(), nasIp],
    );
    const r1 = await jobs.nas();
    expect(r1.opened).toBe(1);
    const inc = await incidents(db).findOne({ tenantId, nasId });
    expect(inc).toMatchObject({ status: 'open', affectedCount: 1, nasName: 'POP-1' });
    expect(inc!.affected.map(String)).toEqual([subId.toHexString()]);
    expect((await nasHealth(db).findOne({ _id: nasId }))?.status).toBe('likely_down');
    expect((await jobs.nas()).opened).toBe(0);

    await admin.query('UPDATE radacct SET acctupdatetime = now() WHERE acctuniqueid = $1', [uid]);
    const r2 = await jobs.nas();
    expect(r2.resolved).toBe(1);
    expect((await incidents(db).findOne({ _id: inc!._id }))?.status).toBe('resolved');
    expect((await nasHealth(db).findOne({ _id: nasId }))?.status).toBe('up');
    const t = await types();
    expect(t).toEqual(expect.arrayContaining(['nas.down', 'incident.opened', 'nas.up', 'incident.resolved']));
  });

  it('logins left to the old RADIUS (reply 0) are not refusals', async () => {
    for (let i = 0; i < 5; i++)
      await admin.query(
        `INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress)
         VALUES ($1, $2, '0', 'Wrong password - left to the old RADIUS', $3::inet)`,
        [pgTenant, username, nasIp],
      );
    expect((await jobs.rejects()).bursts).toBe(0);
  });

  it('repeated refused logins raise one auth.reject_burst per window', async () => {
    for (let i = 0; i < 5; i++)
      await admin.query(
        `INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress, authdate)
         VALUES ($1, $2, 'Access-Reject', 'wrong password', $3::inet, now() - make_interval(secs => $4::int))`,
        [pgTenant, username, nasIp, i * 10],
      );
    expect((await jobs.rejects()).events).toBe(1);
    expect((await jobs.rejects()).events).toBe(0);
    const e = await integrationEvents(db).findOne({ tenantId, type: 'auth.reject_burst' });
    expect(e?.data).toMatchObject({
      subscriberId: subId.toHexString(),
      count: 5,
      reasons: ['wrong password'],
    });
  });

  it('captured payments become events once', async () => {
    const now = new Date();
    await db.collection<PaymentDoc>('payments').insertOne({
      _id: new ObjectId(),
      tenantId,
      subscriberId: subId,
      ancestors: [],
      method: 'cash',
      amountPaise: 59_000,
      status: 'captured',
      purpose: { type: 'recharge' },
      receiptNo: 'R-1',
      capturedAt: now,
      createdAt: now,
      updatedAt: now,
      createdBy: 'test',
    });
    expect((await jobs.money()).events).toBe(1);
    expect((await jobs.money()).events).toBe(0);
  });

  it('delivers signed webhooks and retries failures with backoff', async () => {
    failNext = 1;
    const total = await integrationEvents(db).countDocuments({ tenantId });
    const r1 = await jobs.webhooks();
    expect(r1.queued).toBe(total);
    expect(r1.sent).toBe(total - 1);
    const pending = await webhookDeliveries(db).findOne({ status: 'pending' });
    expect(pending?.attempts).toBe(1);
    expect(pending?.lastStatus).toBe(500);

    const later = new Date(Date.now() + 60_000);
    const r2 = await jobs.webhooks(later);
    expect(r2).toMatchObject({ queued: 0, sent: 1, failed: 0 });
    expect(await webhookDeliveries(db).countDocuments({ status: 'delivered' })).toBe(total);

    for (const m of received) {
      const sig = String(m.headers[SIGNATURE_HEADER]);
      const [, ts, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)!;
      expect(createHmac('sha256', SECRET).update(`${ts}.${m.body}`).digest('hex')).toBe(v1);
      const body = JSON.parse(m.body);
      expect(m.headers['x-bharatradius-event-id']).toBe(body.id);
      expect(body.tenantId).toBe(tenantId.toHexString());
    }
  });
});
