import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publishEvent, type AuditLogDoc, type IncidentDoc } from '@isp/db-mongo';
import { createIntegrationClient, setIntegrationStatus } from '../src/integrations/clients.js';
import { IntegrationAuth } from '../src/integrations/integration-auth.js';
import { Files } from '../src/storage/storage.js';
import { HOST, seedNas, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

let h: Harness;
let dir: string;
let alpha: ObjectId;
let bravo: ObjectId;
let subA: ObjectId;
let subR: ObjectId;
let resellerA: ObjectId;
let nasA: ObjectId;
let staffKey: string;
let staffClientId: ObjectId;
let customerKey: string;
let bravoKey: string;
let farKey: string;
const ACTOR = { 'x-actor-id': 'agent-7', 'x-actor-name': 'Ravi (support)' };

type Method = 'GET' | 'POST';
async function call(key: string | null, method: Method, url: string, body?: unknown, headers = {}) {
  const res = await h.app.inject({
    method,
    url,
    headers: { host: HOST, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, body: json && res.body ? JSON.parse(res.body) : {}, raw: res.rawPayload };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'isp-int-'));
  h = await startHarness({ FILES_DIR: dir });
  alpha = await seedTenant(h.db, 'alpha');
  bravo = await seedTenant(h.db, 'bravo');
  subA = await seedSubscriber(h, alpha, 'alpha-user');
  nasA = await seedNas(h, alpha, '10.20.0.1');
  resellerA = new ObjectId();
  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: resellerA,
    tenantId: alpha,
    parentId: null,
    ancestors: [],
    level: 1,
    code: 'R-0001',
    name: 'Alpha reseller',
    ownerName: 'A',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
  subR = await seedSubscriber(h, alpha, 'branch-user');
  await h.db
    .collection('subscribers')
    .updateOne(
      { _id: subR },
      { $set: { resellerId: resellerA, ancestors: [resellerA], phone: '+919800000001' } },
    );

  const mk = (tenantId: ObjectId, scopes: ('staff' | 'customer')[], ipAllow = ['127.0.0.1']) =>
    createIntegrationClient(h.db, h.crypto, { tenantId, name: 'Samadhan', scopes, ipAllow });
  const s = await mk(alpha, ['staff']);
  staffKey = s.key;
  staffClientId = s.client._id;
  customerKey = (await mk(alpha, ['customer'])).key;
  bravoKey = (await mk(bravo, ['staff'])).key;
  farKey = (await mk(alpha, ['staff'], ['203.0.113.0/24'])).key;
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('integration keys', () => {
  it('needs a valid key from an allowed address', async () => {
    expect((await call(null, 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(401);
    expect((await call('brk_nope', 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(401);
    const forged = `${staffKey.slice(0, -4)}AAAA`;
    expect((await call(forged, 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(401);
    expect((await call(farKey, 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(403);
  });

  it('a staff session cookie is not a key, and a key opens no panel route', async () => {
    const r = await call(staffKey, 'GET', '/api/v1/subscribers');
    expect(r.status).toBe(401);
  });

  it('customer keys stay out of staff-only data', async () => {
    for (const path of [
      `/api/v1/integrations/customers/${subA}/password`,
      `/api/v1/integrations/customers/${subA}/kyc`,
      `/api/v1/integrations/customers/${subA}/payments`,
      `/api/v1/integrations/resellers/${resellerA}`,
      '/api/v1/integrations/events',
    ])
      expect((await call(customerKey, 'GET', path, undefined, ACTOR)).status, path).toBe(403);
    const snap = await call(customerKey, 'GET', `/api/v1/integrations/customers/${subA}/snapshot`);
    expect(snap.status).toBe(200);
    expect(snap.body.rejects).toEqual([]);
  });

  it('another ISP’s key gets 404 for every record of this ISP', async () => {
    for (const path of [
      `/api/v1/integrations/customers/${subA}`,
      `/api/v1/integrations/customers/${subA}/snapshot`,
      `/api/v1/integrations/customers/${subA}/password`,
      `/api/v1/integrations/customers/${subA}/kyc`,
      `/api/v1/integrations/customers/${subA}/payments`,
      `/api/v1/integrations/nas/${nasA}/status`,
      `/api/v1/integrations/resellers/${resellerA}`,
      `/api/v1/integrations/resellers/${resellerA}/subscribers`,
    ])
      expect((await call(bravoKey, 'GET', path, undefined, ACTOR)).status, path).toBe(404);
    const v = await call(bravoKey, 'POST', '/api/v1/integrations/customers/verify', { phone: '9812345678' });
    expect(v.body.match).toBeNull();
  });

  it('a disabled key stops working', async () => {
    const c = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Old app',
      scopes: ['customer'],
      ipAllow: ['127.0.0.1'],
    });
    expect((await call(c.key, 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(200);
    await setIntegrationStatus(h.db, c.client._id.toHexString(), 'disabled');
    h.app.get(IntegrationAuth).forget();
    expect((await call(c.key, 'GET', `/api/v1/integrations/customers/${subA}`)).status).toBe(401);
  });
});

describe('customer sign-in by phone', () => {
  it('returns the full profile for a registered phone, null otherwise, with low assurance', async () => {
    const ok = await call(customerKey, 'POST', '/api/v1/integrations/customers/verify', {
      phone: '98123 45678',
      deviceId: 'device-0001',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.assurance).toBe('low');
    expect(ok.body.match).toMatchObject({
      subscriberId: subA.toHexString(),
      phone: '+919812345678',
      username: 'alpha-user',
      status: 'active',
      kyc: { status: 'pending', aadhaar: null },
    });
    expect(JSON.stringify(ok.body)).not.toContain('seeded-pw');
    const none = await call(customerKey, 'POST', '/api/v1/integrations/customers/verify', {
      phone: '9700000000',
    });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ match: null, assurance: 'low' });
    const audit = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'subscriber.profile_release', 'entity.id': subA.toHexString() });
    expect(audit?.actor.type).toBe('integration');
    expect(JSON.stringify(audit)).not.toContain('9812345678');
  });

  it('rate limits attempts per phone number', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++)
      last = (
        await call(customerKey, 'POST', '/api/v1/integrations/customers/verify', { phone: '9600000000' })
      ).status;
    expect(last).toBe(429);
  });
});

describe('staff data', () => {
  it('reveals the PPPoE password only to a named user, audited with that user', async () => {
    const path = `/api/v1/integrations/customers/${subA}/password`;
    expect((await call(staffKey, 'GET', path)).status).toBe(400);
    const r = await call(staffKey, 'GET', path, undefined, ACTOR);
    expect(r.status).toBe(200);
    expect(r.body.pppoePassword).toBe('seeded-pw');
    const audit = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'subscriber.password_reveal', 'entity.id': subA.toHexString() });
    expect(audit?.actor).toEqual({
      id: `${staffClientId.toHexString()}:agent-7`,
      type: 'integration',
      name: 'Samadhan · Ravi (support)',
    });
  });

  it('hands out short-lived KYC links; each open is audited; tampered links are refused', async () => {
    const docId = new ObjectId();
    const storageKey = `kyc/${alpha.toHexString()}/${subA.toHexString()}/${docId.toHexString()}.jpg`;
    await h.app.get(Files).put(storageKey, Buffer.from('fake-jpeg'));
    await h.db.collection('kyc_documents').insertOne({
      _id: docId,
      tenantId: alpha,
      subscriberId: subA,
      ancestors: [],
      kind: 'photo',
      storageKey,
      sha256: 'x',
      mimeType: 'image/jpeg',
      sizeBytes: 9,
      uploadedBy: 'test',
      uploadedVia: 'staff',
      createdAt: new Date(),
    });
    const r = await call(staffKey, 'GET', `/api/v1/integrations/customers/${subA}/kyc`, undefined, ACTOR);
    expect(r.status).toBe(200);
    expect(r.body.documents).toHaveLength(1);
    const url = new URL(r.body.documents[0].url);
    const file = await call(null, 'GET', url.pathname + url.search);
    expect(file.status).toBe(200);
    expect(file.raw.toString()).toBe('fake-jpeg');
    const views = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .countDocuments({ action: 'kyc.view', 'actor.id': `${staffClientId.toHexString()}:agent-7` });
    expect(views).toBe(1);
    const t = url.searchParams.get('t')!;
    const tampered = `${url.pathname}?t=${t[0] === 'e' ? 'f' : 'e'}${t.slice(1)}`;
    expect((await call(null, 'GET', tampered)).status).toBe(410);
  });

  it('lists a reseller’s branch customers only', async () => {
    const r = await call(staffKey, 'GET', `/api/v1/integrations/resellers/${resellerA}/subscribers`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((x: { subscriberId: string }) => x.subscriberId)).toEqual([subR.toHexString()]);
    const one = await call(staffKey, 'GET', `/api/v1/integrations/resellers/${resellerA}`);
    expect(one.body).toMatchObject({ code: 'R-0001', level: 1 });
  });

  it('payments history (empty is fine)', async () => {
    const r = await call(staffKey, 'GET', `/api/v1/integrations/customers/${subA}/payments`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ invoices: [], payments: [], recharges: [] });
  });
});

describe('outages and events', () => {
  it('shows an open outage on the snapshot and in the incident list', async () => {
    const now = new Date();
    const inc: IncidentDoc = {
      _id: new ObjectId(),
      tenantId: alpha,
      kind: 'nas_down',
      status: 'open',
      nasId: nasA,
      nasName: 'router-10.20.0.1',
      nasIp: '10.20.0.1',
      startedAt: new Date(now.getTime() - 15 * 60_000),
      detectedAt: now,
      affected: [subR],
      affectedCount: 1,
      createdAt: now,
      updatedAt: now,
    };
    await h.db.collection<IncidentDoc>('incidents').insertOne(inc);
    const snap = await call(staffKey, 'GET', `/api/v1/integrations/customers/${subR}/snapshot`);
    expect(snap.body.incident).toMatchObject({ id: inc._id.toHexString(), status: 'open' });
    const list = await call(customerKey, 'GET', '/api/v1/integrations/incidents');
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(inc._id.toHexString());
    const one = await call(customerKey, 'GET', `/api/v1/integrations/incidents/${inc._id}`);
    expect(one.body.affectedSubscriberIds).toEqual([subR.toHexString()]);
    expect((await call(bravoKey, 'GET', `/api/v1/integrations/incidents/${inc._id}`)).status).toBe(404);
    const nas = await call(customerKey, 'GET', `/api/v1/integrations/nas/${nasA}/status`);
    expect(nas.body).toMatchObject({ id: nasA.toHexString(), status: 'unknown' });
  });

  it('replays events after a cursor, only for the key’s own ISP', async () => {
    for (const [tenantId, n] of [
      [alpha, 1],
      [alpha, 2],
      [bravo, 3],
    ] as const)
      await publishEvent(h.db, {
        tenantId,
        type: 'subscriber.updated',
        key: `test:${n}`,
        subject: { type: 'subscriber', id: subA.toHexString() },
        data: { n },
      });
    const all = await call(staffKey, 'GET', '/api/v1/integrations/events');
    expect(all.body.items.map((e: { data: { n: number } }) => e.data.n)).toEqual([1, 2]);
    const after = await call(staffKey, 'GET', `/api/v1/integrations/events?after=${all.body.items[0].id}`);
    expect(after.body.items.map((e: { data: { n: number } }) => e.data.n)).toEqual([2]);
    const typed = await call(staffKey, 'GET', '/api/v1/integrations/events?types=payment.captured');
    expect(typed.body.items).toEqual([]);
  });
});
