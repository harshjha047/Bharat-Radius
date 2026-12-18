import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS, integrationClients, type AuditLogDoc } from '@isp/db-mongo';
import { API_PREFIX } from '../src/app.js';
import { listRoutes } from '../src/http/openapi.js';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { HOST, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

// Phase B: the `ops` scope and its two actions (kick, mac-reset). No real router: kick only queues a disconnect.
let h: Harness;
let alpha: ObjectId;
let bravo: ObjectId;
let subA: ObjectId;
let ops: { key: string; id: string };
let staffOps: { key: string; id: string };
let staffKey: string;
let customerKey: string;
let bravoOps: string;
const ACTOR = { 'x-actor-id': 'noc-3', 'x-actor-name': 'Asha (NOC)' };
const base = '/api/v1/integrations/customers';

async function call(key: string, method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}) {
  const res = await h.app.inject({
    method,
    url,
    headers: { host: HOST, authorization: `Bearer ${key}`, ...headers },
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, headers: res.headers, body: json && res.body ? JSON.parse(res.body) : {} };
}

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'opsalpha');
  bravo = await seedTenant(h.db, 'opsbravo');
  subA = await seedSubscriber(h, alpha, 'ops-user');
  await h.db
    .collection('subscribers')
    .updateOne({ _id: subA }, { $set: { 'network.macLock': 'AA:BB:CC:DD:EE:01' } });
  const mk = async (tenantId: ObjectId, name: string, scopes: ('staff' | 'customer' | 'ops')[]) => {
    const r = await createIntegrationClient(h.db, h.crypto, { tenantId, name, scopes, ipAllow: [] });
    return { key: r.key, id: r.client._id.toHexString() };
  };
  ops = await mk(alpha, 'Drishyam ops', ['ops']);
  staffOps = await mk(alpha, 'Drishyam staff+ops', ['staff', 'ops']);
  staffKey = (await mk(alpha, 'Samadhan', ['staff'])).key;
  customerKey = (await mk(alpha, 'Samadhan app', ['customer'])).key;
  bravoOps = (await mk(bravo, 'Other ISP', ['ops'])).key;
});
afterAll(async () => {
  await h?.close();
});

describe('ops scope', () => {
  it('staff and customer keys get 403 on both actions', async () => {
    for (const key of [staffKey, customerKey])
      for (const a of ['kick', 'mac-reset'])
        expect((await call(key, 'POST', `${base}/${subA}/${a}`, ACTOR)).status, a).toBe(403);
  });

  it('an ops-only key gets 403 on every read route; ops widens nothing', async () => {
    const reads = listRoutes(API_PREFIX).filter(
      (r) =>
        r.method === 'GET' && r.path.startsWith('/api/v1/integrations/') && !r.path.endsWith('/kyc-file'),
    );
    expect(reads.length).toBeGreaterThan(15);
    for (const r of reads) {
      const url = r.path.replace(/:\w+/g, subA.toHexString());
      expect((await call(ops.key, 'GET', url, ACTOR)).status, r.path).toBe(403);
    }
    const verify = await h.app.inject({
      method: 'POST',
      url: '/api/v1/integrations/customers/verify',
      headers: { host: HOST, authorization: `Bearer ${ops.key}` },
      payload: { phone: '9812345678' },
    });
    expect(verify.statusCode).toBe(403);
    // A key holding staff and ops keeps its reads.
    expect((await call(staffOps.key, 'GET', `${base}/${subA}`)).status).toBe(200);
  });

  it('actions need the named app user: 400 without X-Actor-Id or X-Actor-Name', async () => {
    for (const a of ['kick', 'mac-reset']) {
      expect((await call(ops.key, 'POST', `${base}/${subA}/${a}`)).status, a).toBe(400);
      expect((await call(ops.key, 'POST', `${base}/${subA}/${a}`, { 'x-actor-id': 'noc-3' })).status, a).toBe(
        400,
      );
      expect(
        (await call(ops.key, 'POST', `${base}/${subA}/${a}`, { 'x-actor-name': 'Asha' })).status,
        a,
      ).toBe(400);
    }
  });

  it('another ISP’s ops key gets 404 on both actions and changes nothing', async () => {
    const before = await h.db.collection('subscribers').findOne({ _id: subA });
    for (const a of ['kick', 'mac-reset'])
      expect((await call(bravoOps, 'POST', `${base}/${subA}/${a}`, ACTOR)).status, a).toBe(404);
    expect(await h.db.collection('subscribers').findOne({ _id: subA })).toEqual(before);
  });
});

describe('actions', () => {
  it('kick: {ok:true}, a disconnect queued, audited with the app user and the key name', async () => {
    const r = await call(ops.key, 'POST', `${base}/${subA}/kick`, ACTOR);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'subscriber.kick', 'entity.id': subA.toHexString() });
    expect(a?.actor).toEqual({
      id: `${ops.id}:noc-3`,
      type: 'integration',
      name: 'Drishyam ops · Asha (NOC)',
    });
  });

  it('mac-reset: returns the integration profile (no internal fields), lock cleared, audited', async () => {
    const r = await call(staffOps.key, 'POST', `${base}/${subA}/mac-reset`, ACTOR);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ subscriberId: subA.toHexString(), macLock: null });
    for (const f of ['tags', 'notes', 'syncStatus', 'search', 'radiusId', 'pppoePassword', 'radiusState'])
      expect(r.body, f).not.toHaveProperty(f);
    const s = await h.db.collection('subscribers').findOne({ _id: subA });
    expect(s?.network.macBindPending).toBeDefined();
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'subscriber.mac_reset', 'entity.id': subA.toHexString() });
    expect(a?.actor.id).toBe(`${staffOps.id}:noc-3`);
  });

  it('30 a minute per key per action (429 + Retry-After); the other action keeps its own budget', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Busy ops',
      scopes: ['ops'],
      ipAllow: [],
    });
    // In memory (PR 156): 30 kicks on unknown customers (404, counted before the lookup), then 429.
    let n = 0;
    let over = await call(k.key, 'POST', `${base}/${new ObjectId().toHexString()}/kick`, ACTOR);
    while (over.status === 404 && n < 40) {
      n++;
      over = await call(k.key, 'POST', `${base}/${new ObjectId().toHexString()}/kick`, ACTOR);
    }
    expect(n).toBeGreaterThanOrEqual(30);
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await call(k.key, 'POST', `${base}/${subA}/mac-reset`, ACTOR)).status).toBe(200);
  });
});

describe('migration 028', () => {
  it('runs twice cleanly and lets keys hold ops', async () => {
    const m = MIGRATIONS.find((x) => x.id === '028_integration_customer_api')!;
    await m.up(h.db);
    await m.up(h.db);
    const [info] = await h.db.listCollections({ name: 'integration_clients' }).toArray();
    const schema = (
      info as unknown as { options: { validator: { $jsonSchema: { properties: { scopes: unknown } } } } }
    ).options.validator.$jsonSchema;
    expect(schema.properties.scopes).toEqual({
      bsonType: 'array',
      minItems: 1,
      items: { enum: ['customer', 'staff', 'ops'] },
    });
    const idx = await h.db.collection('invoices').indexes();
    expect(
      idx.some((i) => JSON.stringify(i.key) === JSON.stringify({ tenantId: 1, subscriberId: 1, _id: -1 })),
    ).toBe(true);
    expect(await integrationClients(h.db).countDocuments({ scopes: 'ops' })).toBeGreaterThan(0);
    // The validator still refuses an unknown scope.
    await expect(
      integrationClients(h.db).updateOne({ scopes: 'ops' }, { $set: { scopes: ['admin' as never] } }),
    ).rejects.toThrow();
  });
});
