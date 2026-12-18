import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { integrationClients, publishEvent, type AuditLogDoc, type IncidentDoc } from '@isp/db-mongo';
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
async function call(
  key: string | null,
  method: Method,
  url: string,
  body?: unknown,
  headers = {},
  remoteAddress = '127.0.0.1',
) {
  const res = await h.app.inject({
    method,
    url,
    remoteAddress,
    headers: { host: HOST, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return {
    status: res.statusCode,
    headers: res.headers,
    body: json && res.body ? JSON.parse(res.body) : {},
    raw: res.rawPayload,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'isp-int-'));
  // This file covers the opt-in lock (INTEGRATION_IP_ALLOW_ENFORCED=true); integration-ip-off covers the default.
  // These tests call one customer dozens of times (address tracking, sensitive limits); the per-customer layer
  // has its own tests (integration-limiter.int.test.ts).
  h = await startHarness({
    FILES_DIR: dir,
    INTEGRATION_IP_ALLOW_ENFORCED: 'true',
    INTEGRATION_CUSTOMER_BURST: '1000',
  });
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
      `/api/v1/integrations/resellers/${resellerA}`,
      '/api/v1/integrations/events',
    ])
      expect((await call(customerKey, 'GET', path, undefined, ACTOR)).status, path).toBe(403);
    // PR 156 Phase C (D6): one customer's billing is the customer app's.
    expect((await call(customerKey, 'GET', `/api/v1/integrations/customers/${subA}/payments`)).status).toBe(
      200,
    );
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

describe('keys without an IP lock (owner decision: any address, mitigated by audit, limits, alerts, expiry)', () => {
  // Documentation ranges (RFC 5737): "the internet", never the test runner's own loopback.
  const FAR = '198.51.100.9';
  const FAR2 = '198.51.100.10';
  const audits = (action: string, clientId: ObjectId, extra = {}) =>
    h.db
      .collection<AuditLogDoc>('audit_logs')
      .countDocuments({ action, 'entity.id': clientId.toHexString(), ...extra });
  const key = async (
    tenantId: ObjectId,
    scopes: ('staff' | 'customer')[],
    more: { ipAllow?: string[]; expiresAt?: Date; rateLimit?: { perSecond: number; burst: number } } = {},
  ) =>
    createIntegrationClient(h.db, h.crypto, { tenantId, name: 'Anywhere app', scopes, ipAllow: [], ...more });
  const seedKyc = async (subscriberId: ObjectId) => {
    const docId = new ObjectId();
    const storageKey = `kyc/${alpha.toHexString()}/${subscriberId.toHexString()}/${docId.toHexString()}.jpg`;
    await h.app.get(Files).put(storageKey, Buffer.from('fake-jpeg'));
    await h.db.collection('kyc_documents').insertOne({
      _id: docId,
      tenantId: alpha,
      subscriberId,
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
  };

  it('a staff key with no lock works from any address, on normal routes and on password and KYC', async () => {
    const k = await key(alpha, ['staff']);
    expect(k.client.ipAllow).toEqual([]);
    expect(
      (await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, FAR)).status,
    ).toBe(200);
    const pw = await call(
      k.key,
      'GET',
      `/api/v1/integrations/customers/${subA}/password`,
      undefined,
      ACTOR,
      FAR2,
    );
    expect(pw.status).toBe(200);
    expect(pw.body.pppoePassword).toBe('seeded-pw');
    const kyc = await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}/kyc`, undefined, ACTOR, FAR);
    expect(kyc.status).toBe(200);
    // The reveal is audited with key name, client address and subscriber; never the password.
    const a = await h.db.collection<AuditLogDoc>('audit_logs').findOne({
      action: 'subscriber.password_reveal',
      'actor.id': `${k.client._id.toHexString()}:agent-7`,
    });
    expect(a).toMatchObject({ entity: { id: subA.toHexString() }, ip: FAR2 });
    expect(a!.actor.name).toBe('Anywhere app · Ravi (support)');
    expect(JSON.stringify(a)).not.toContain('seeded-pw');
  });

  it('a customer key with no lock still gets 403 on password and KYC', async () => {
    const k = await key(alpha, ['customer']);
    for (const path of [`customers/${subA}/password`, `customers/${subA}/kyc`])
      expect(
        (await call(k.key, 'GET', `/api/v1/integrations/${path}`, undefined, ACTOR, FAR)).status,
        path,
      ).toBe(403);
    expect(
      (await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, FAR)).status,
    ).toBe(200);
  });

  it('with INTEGRATION_IP_ALLOW_ENFORCED=true a key with a lock is held to it on every route; X-Forwarded-For from outside is ignored', async () => {
    const locked = await key(alpha, ['staff'], { ipAllow: ['203.0.113.0/24'] });
    for (const path of [`customers/${subA}`, `customers/${subA}/password`, `customers/${subA}/kyc`]) {
      const url = `/api/v1/integrations/${path}`;
      expect((await call(locked.key, 'GET', url, undefined, ACTOR, '203.0.113.5')).status, path).toBe(200);
      expect((await call(locked.key, 'GET', url, undefined, ACTOR, FAR)).status, path).toBe(403);
      // A caller that is not the trusted proxy cannot claim an allowed address.
      const spoof = { ...ACTOR, 'x-forwarded-for': '203.0.113.5' };
      expect((await call(locked.key, 'GET', url, undefined, spoof, FAR)).status, path).toBe(403);
    }
  });

  it('another ISP’s unlocked key still gets 404 for every record of this ISP', async () => {
    const k = await key(bravo, ['staff']);
    for (const path of [
      `customers/${subA}`,
      `customers/${subA}/password`,
      `customers/${subA}/kyc`,
      `customers/${subA}/payments`,
      `nas/${nasA}/status`,
      `resellers/${resellerA}`,
    ])
      expect(
        (await call(k.key, 'GET', `/api/v1/integrations/${path}`, undefined, ACTOR, FAR)).status,
        path,
      ).toBe(404);
  });

  it('a new address is remembered, audited once, and alerted at most once an hour', async () => {
    const k = await key(alpha, ['customer']);
    const id = k.client._id;
    const get = (ip: string, headers = {}) =>
      call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, headers, ip);
    expect((await get(FAR)).status).toBe(200);
    expect((await get(FAR)).status).toBe(200);
    h.app.get(IntegrationAuth).forget();
    expect((await get(FAR)).status).toBe(200);
    expect(await audits('integration.new_address', id)).toBe(1);
    expect(await audits('integration.alert', id, { 'after.kind': 'new_address' })).toBe(1);
    // Spoofed X-Forwarded-For from outside: the real peer address is what counts.
    expect((await get(FAR2, { 'x-forwarded-for': '192.0.2.1' })).status).toBe(200);
    expect(await audits('integration.new_address', id)).toBe(2);
    expect(await audits('integration.alert', id)).toBe(1);
    const doc = await integrationClients(h.db).findOne({ _id: id });
    expect(doc!.seen!.map((s) => s.ip).sort()).toEqual([FAR, FAR2].sort());
    expect(doc!.alerts!.new_address).toBeInstanceOf(Date);
  });

  it('IPv6 addresses count by /64: one host rotating inside its /64 is one address', async () => {
    const k = await key(alpha, ['customer']);
    const get = (ip: string) =>
      call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, ip);
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::ffff', '2001:db8:1:2:aaaa:bbbb:cccc:9'])
      expect((await get(ip)).status, ip).toBe(200);
    expect(await audits('integration.new_address', k.client._id)).toBe(1);
    expect((await get('2001:db8:1:3::1')).status).toBe(200);
    const doc = await integrationClients(h.db).findOne({ _id: k.client._id });
    expect(doc!.seen!.map((s) => s.ip).sort()).toEqual(['2001:db8:1:2::/64', '2001:db8:1:3::/64']);
    expect(await audits('integration.new_address', k.client._id)).toBe(2);
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'integration.new_address', 'entity.id': k.client._id.toHexString() });
    expect(a!.after).toMatchObject({ ip: '2001:db8:1:2::1', network: '2001:db8:1:2::/64' });
  });

  it('new-address audit entries are capped at 10 an hour per key; the alert stays once an hour', async () => {
    const k = await key(alpha, ['customer']);
    for (let i = 1; i <= 12; i++)
      expect(
        (await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, `198.18.1.${i}`))
          .status,
      ).toBe(200);
    expect(await audits('integration.new_address', k.client._id)).toBe(10);
    expect(await audits('integration.alert', k.client._id, { 'after.kind': 'new_address' })).toBe(1);
    const doc = await integrationClients(h.db).findOne({ _id: k.client._id });
    expect(doc!.seen).toHaveLength(12);
  });

  it('keeps only the 50 most recently used addresses', async () => {
    const k = await key(alpha, ['customer']);
    for (let i = 1; i <= 52; i++)
      await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, `198.18.0.${i}`);
    const doc = await integrationClients(h.db).findOne({ _id: k.client._id });
    expect(doc!.seen).toHaveLength(50);
    expect(doc!.seen!.map((s) => s.ip)).not.toContain('198.18.0.1');
  });

  it('password/KYC calls: 30 a minute per key (429 + Retry-After), one bulk alert past 20 in 10 minutes', async () => {
    const k = await key(alpha, ['staff']);
    const id = k.client._id;
    const path = `/api/v1/integrations/customers/${subA}/password`;
    for (let i = 1; i <= 30; i++)
      expect((await call(k.key, 'GET', path, undefined, ACTOR, FAR)).status, `call ${i}`).toBe(200);
    const over = await call(k.key, 'GET', path, undefined, ACTOR, FAR);
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await call(k.key, 'GET', path, undefined, ACTOR, FAR)).status).toBe(429);
    expect(await audits('integration.sensitive_limited', id)).toBe(1);
    expect(await audits('integration.alert', id, { 'after.kind': 'bulk_sensitive' })).toBe(1);
    // Other routes are not held by the sensitive limit.
    expect(
      (await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, FAR)).status,
    ).toBe(200);
  });

  it('KYC file opens count as sensitive calls of the key the link was issued to', async () => {
    const sub = await seedSubscriber(h, alpha, 'kyc-limit-user');
    await seedKyc(sub);
    const k = await key(alpha, ['staff']);
    const r = await call(k.key, 'GET', `/api/v1/integrations/customers/${sub}/kyc`, undefined, ACTOR, FAR);
    const url = new URL(r.body.documents[0].url);
    const open = () => call(null, 'GET', url.pathname + url.search, undefined, {}, FAR2);
    const file = await open();
    expect(file.status).toBe(200);
    const view = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'kyc.view', 'actor.id': `${k.client._id.toHexString()}:agent-7` });
    expect(view).toMatchObject({ entity: { id: sub.toHexString() }, ip: FAR2 });
    expect(view!.actor.name).toBe('Anywhere app · Ravi (support)');
    // 1 link issue + 1 open so far; 28 more opens reach the limit of 30.
    for (let i = 0; i < 28; i++) expect((await open()).status).toBe(200);
    const over = await open();
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
  });

  it("every call counts toward the per-key limit (the key's rateLimit, in memory)", async () => {
    const k = await key(alpha, ['customer'], { rateLimit: { perSecond: 1, burst: 1 } });
    expect(
      (await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, FAR)).status,
    ).toBe(200);
    const r = await call(k.key, 'GET', `/api/v1/integrations/customers/${subA}`, undefined, {}, FAR);
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('an expired key is refused (audited once a minute), and so are KYC links it was given', async () => {
    const sub = await seedSubscriber(h, alpha, 'kyc-expiry-user');
    await seedKyc(sub);
    const k = await key(alpha, ['staff'], { expiresAt: new Date(Date.now() + 3600_000) });
    const r = await call(k.key, 'GET', `/api/v1/integrations/customers/${sub}/kyc`, undefined, ACTOR, FAR);
    expect(r.status).toBe(200);
    const url = new URL(r.body.documents[0].url);
    await integrationClients(h.db).updateOne(
      { _id: k.client._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    h.app.get(IntegrationAuth).forget();
    const res = await call(k.key, 'GET', `/api/v1/integrations/customers/${sub}`, undefined, {}, FAR);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/expired/);
    expect(
      (await call(k.key, 'GET', `/api/v1/integrations/customers/${sub}`, undefined, {}, FAR)).status,
    ).toBe(401);
    expect(await audits('integration.key_expired', k.client._id)).toBe(1);
    expect((await call(null, 'GET', url.pathname + url.search, undefined, {}, FAR2)).status).toBe(401);
  });
});
