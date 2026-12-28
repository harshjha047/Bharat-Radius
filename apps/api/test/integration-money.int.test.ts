import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc, WalletDoc } from '@isp/db-mongo';
import { RESELLER_PERMISSIONS } from '@isp/shared';
import { API_PREFIX } from '../src/app.js';
import { listRoutes } from '../src/http/openapi.js';
import { createIntegrationClient, setIntegrationSetting, setMoneyCap } from '../src/integrations/clients.js';
import { createLogger } from '../src/logger.js';
import { MIRRORS, mirrorPath, panelRoute } from '../src/integrations/reseller-mirror.js';
import { Files } from '../src/storage/storage.js';
import {
  HOST,
  seedNas,
  roleId,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

// PR 156 Phase C: money routes (idempotency, concurrency, refund by level), customer billing and payment link,
// the reseller KYC file exception, and panel parity (mirrored panel handlers).
let h: Harness;
let gw: Server;
let dir: string;
let admin: Client;
let alpha: ObjectId;
let bravo: ObjectId;
const RS = 100;
const id = {} as Record<'plan' | 'r1' | 'r1a' | 'r1b' | 'r2' | 'c1' | 'c2' | 'recharge', string>;
let resellerKey: { key: string; id: string };
let staffKey: string;
let customerKey: string;
let bravoCustomer: string;
let bravoReseller: string;
let bravoR: ObjectId;
const logs: string[] = [];
const base = '/api/v1/integrations/reseller';
const cust = '/api/v1/integrations/customers';
let n = 0;
const K = () => ({ 'idempotency-key': `itest-${Date.now()}-${n++}` });
const H = (rid?: string | ObjectId): Record<string, string> => ({
  'x-actor-id': 'agent-9',
  'x-actor-name': 'Kiran (Drishyam)',
  ...(rid ? { 'x-reseller-id': String(rid) } : {}),
});

async function call(
  key: string,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  payload?: unknown,
) {
  const res = await h.app.inject({
    method: method as 'GET',
    url,
    headers: { host: HOST, authorization: `Bearer ${key}`, ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return {
    status: res.statusCode,
    headers: res.headers,
    raw: res.rawPayload,
    body: json && res.body ? JSON.parse(res.body) : {},
  };
}

const wallet = async (owner: string) =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: new ObjectId(owner) }))!;

beforeAll(async () => {
  gw = createServer((req, res) => {
    let body = '';
    req.on('data', (b: Buffer) => (body += b));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/payment_links') {
        const b = JSON.parse(body) as { reference_id: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({ id: `plink_${b.reference_id}`, short_url: `https://rzp.io/${b.reference_id}` }),
        );
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
  process.env.RAZORPAY_API_URL = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'isp-money-'));
  // The production logger (with its redaction), every level, into memory: the secret test reads it.
  const sink = { write: (s: string) => void logs.push(s) };
  h = await startHarness(
    { FILES_DIR: dir, RADIUS_PUBLIC_HOST: '198.51.100.20', ROUTER_API_SOURCE_IPS: '198.51.100.20' },
    createLogger({ LOG_LEVEL: 'trace', APP_VERSION: 'test' }, sink),
  );
  alpha = await seedTenant(h.db, 'monalpha', 'new.example.test');
  bravo = await seedTenant(h.db, 'monbravo');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: alpha,
      email: 'admin@mon.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'monalpha',
  );
  const plan = await admin.req('POST', '/api/v1/plans', {
    name: 'Home 100',
    downloadKbps: 100_000,
    uploadKbps: 50_000,
    validityDays: 30,
    pricePaise: 100 * RS,
    billingTypes: ['prepaid'],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  id.plan = plan.body.id;
  const reseller = async (name: string, parentId?: string) => {
    const r = await admin.req('POST', '/api/v1/resellers', {
      name,
      ownerName: 'Owner',
      ...(parentId ? { parentId } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  id.r1 = await reseller('Level one');
  id.r1a = await reseller('Level two', id.r1);
  id.r1b = await reseller('Level three', id.r1a);
  id.r2 = await reseller('Sibling one');
  await selectPlans(h.db, [id.r1, id.r1a, id.r1b, id.r2]);
  // Refund counts only when ticked, at each level.
  await h.db
    .collection('resellers')
    .updateOne({ _id: new ObjectId(id.r1) }, { $set: { permissions: [...RESELLER_PERMISSIONS] } });
  const s = await admin.req('PATCH', '/api/v1/billing/settings', {
    razorpay: {
      enabled: true,
      keyId: 'rzp_test_key',
      keySecret: 'rzp-secret-123',
      webhookSecret: 'hook-secret-123',
    },
  });
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  const t = await admin.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: (await wallet(id.r1))._id.toHexString(), amountPaise: 100_000 * RS },
    K(),
  );
  expect(t.status, JSON.stringify(t.body)).toBe(200);
  const customer = async (username: string, resellerId: string, phone: string) => {
    const r = await admin.req('POST', '/api/v1/subscribers', {
      username,
      pppoePassword: `pp-${username}-9`,
      name: 'Asha Verma',
      phone,
      address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
      planId: id.plan,
      resellerId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  id.c1 = await customer('mon-c1', id.r1a, '9876511111');
  id.c2 = await customer('mon-c2', id.r2, '9876522222');
  const mk = async (tenantId: ObjectId, name: string, scopes: ('staff' | 'customer' | 'reseller')[]) => {
    const r = await createIntegrationClient(h.db, h.crypto, { tenantId, name, scopes, ipAllow: [] });
    return { key: r.key, id: r.client._id.toHexString() };
  };
  resellerKey = await mk(alpha, 'Drishyam', ['reseller']);
  staffKey = (await mk(alpha, 'Drishyam staff', ['staff'])).key;
  customerKey = (await mk(alpha, 'Samadhan app', ['customer'])).key;
  bravoCustomer = (await mk(bravo, 'Other app', ['customer'])).key;
  bravoReseller = (await mk(bravo, 'Other reseller app', ['reseller'])).key;
  bravoR = new ObjectId();
  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: bravoR,
    tenantId: bravo,
    parentId: null,
    ancestors: [],
    level: 1,
    code: 'R-0901',
    name: 'Bravo reseller',
    ownerName: 'Owner',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    permissions: [...RESELLER_PERMISSIONS],
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
});
afterAll(async () => {
  await h?.close();
  gw?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('idempotency (money POSTs)', () => {
  it('same key and body: replayed, no second effect; same key, other body: 422; no key: 400', async () => {
    const to = (await wallet(id.r1a))._id.toHexString();
    const k = K();
    const body = { toWalletId: to, amountPaise: 1000 * RS };
    const a = await call(resellerKey.key, 'POST', `${base}/wallets/transfer`, { ...H(id.r1), ...k }, body);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const b = await call(resellerKey.key, 'POST', `${base}/wallets/transfer`, { ...H(id.r1), ...k }, body);
    expect(b.status).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toEqual(a.body);
    expect((await wallet(id.r1a)).balancePaise).toBe(1000 * RS);
    const c = await call(
      resellerKey.key,
      'POST',
      `${base}/wallets/transfer`,
      { ...H(id.r1), ...k },
      { ...body, amountPaise: 5 * RS },
    );
    expect(c.status).toBe(422);
    expect(c.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await call(resellerKey.key, 'POST', `${base}/wallets/transfer`, H(id.r1), body)).status).toBe(
      400,
    );
    expect((await wallet(id.r1a)).balancePaise).toBe(1000 * RS);
  });

  it('parallel identical requests: one effect', async () => {
    const to = (await wallet(id.r1a))._id.toHexString();
    const before = (await wallet(id.r1a)).balancePaise;
    const k = K();
    const rs = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(
          resellerKey.key,
          'POST',
          `${base}/wallets/transfer`,
          { ...H(id.r1), ...k },
          { toWalletId: to, amountPaise: 100 * RS },
        ),
      ),
    );
    expect(rs.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(rs.some((r) => r.status === 200)).toBe(true);
    expect((await wallet(id.r1a)).balancePaise).toBe(before + 100 * RS);
  });

  it('parallel different requests against one wallet: no overdraft, the ledger matches the balance', async () => {
    const from = await wallet(id.r1a);
    const to = (await wallet(id.r1b))._id.toHexString();
    const rs = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(
          resellerKey.key,
          'POST',
          `${base}/wallets/transfer`,
          { ...H(id.r1a), ...K() },
          { toWalletId: to, amountPaise: 300 * RS },
        ),
      ),
    );
    const ok = rs.filter((r) => r.status === 200).length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThanOrEqual(Math.floor(from.balancePaise / (300 * RS)));
    const after = await wallet(id.r1a);
    expect(after.balancePaise).toBe(from.balancePaise - ok * 300 * RS);
    expect(after.balancePaise).toBeGreaterThanOrEqual(0);
    const txns = await h.db.collection('wallet_txns').find({ walletId: after._id }).toArray();
    const sum = txns.reduce((s, t) => s + (t.direction === 'credit' ? t.amountPaise : -t.amountPaise), 0);
    expect(sum).toBe(after.balancePaise);
  });
});

describe('money routes', () => {
  it('recharge from the branch wallet; refund needs the reseller’s own tick', async () => {
    const before = (await wallet(id.r1a)).balancePaise;
    const r = await call(
      resellerKey.key,
      'POST',
      `${base}/recharges`,
      { ...H(id.r1a), ...K() },
      { subscriberId: id.c1 },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    id.recharge = r.body.id;
    expect((await wallet(id.r1a)).balancePaise).toBeLessThan(before);
    const reason = { reason: 'Wrong plan picked' };
    expect(
      (
        await call(
          resellerKey.key,
          'POST',
          `${base}/recharges/${id.recharge}/refund`,
          { ...H(id.r1a), ...K() },
          reason,
        )
      ).status,
    ).toBe(403);
    const ok = await call(
      resellerKey.key,
      'POST',
      `${base}/recharges/${id.recharge}/refund`,
      { ...H(id.r1), ...K() },
      reason,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ 'actor.id': `${resellerKey.id}:agent-9`, action: { $regex: '^recharge\\.' } });
    expect(a?.actor.name).toContain('(as ');
  });

  it('refund below level 1: ticked, within 24 hours; the list says which', async () => {
    const r1a = { _id: new ObjectId(id.r1a) };
    await h.db.collection('resellers').updateOne(r1a, { $set: { permissions: [...RESELLER_PERMISSIONS] } });
    const make = async () => {
      const r = await call(
        resellerKey.key,
        'POST',
        `${base}/recharges`,
        { ...H(id.r1a), ...K() },
        { subscriberId: id.c1 },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.id as string;
    };
    const refund = (rc: string, as: string) =>
      call(
        resellerKey.key,
        'POST',
        `${base}/recharges/${rc}/refund`,
        { ...H(as), ...K() },
        { reason: 'Wrong plan picked' },
      );
    const shown = async (rc: string, as: string) =>
      (await call(resellerKey.key, 'GET', `${base}/recharges/${rc}`, H(as))).body.canRefund;
    const before = (await wallet(id.r1a)).balancePaise;
    const fresh = await make();
    expect(await shown(fresh, id.r1a)).toBe(true);
    expect((await refund(fresh, id.r1a)).status).toBe(200);
    expect((await wallet(id.r1a)).balancePaise).toBe(before);
    const old = await make();
    await h.db
      .collection('recharges')
      .updateOne(
        { _id: new ObjectId(old) },
        { $set: { rechargeDate: new Date(Date.now() - 25 * 3_600_000) } },
      );
    expect(await shown(old, id.r1a)).toBe(false);
    expect((await refund(old, id.r1a)).status).toBe(409);
    expect(await shown(old, id.r1)).toBe(true);
    expect((await refund(old, id.r1)).status).toBe(200);
    await h.db.collection('resellers').updateOne(r1a, { $unset: { permissions: '' } });
  });

  it('top-up request: asked by the child, approved by the parent', async () => {
    const r = await call(
      resellerKey.key,
      'POST',
      `${base}/wallets/topup-requests`,
      { ...H(id.r1b), ...K() },
      { amountPaise: 50 * RS },
    );
    expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
    const before = (await wallet(id.r1b)).balancePaise;
    // The app user who asked cannot decide it, even naming the parent (one key, two X-Reseller-Id).
    const self = await call(
      resellerKey.key,
      'POST',
      `${base}/wallets/topup-requests/${r.body.id}/approve`,
      { ...H(id.r1a), ...K() },
      {},
    );
    expect(self.status).toBe(403);
    const ap = await call(
      resellerKey.key,
      'POST',
      `${base}/wallets/topup-requests/${r.body.id}/approve`,
      { ...H(id.r1a), 'x-actor-id': 'parent-owner', ...K() },
      {},
    );
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await wallet(id.r1b)).balancePaise).toBe(before + 50 * RS);
  });

  it('a staff key must name the reseller on money routes', async () => {
    expect(
      (await call(staffKey, 'POST', `${base}/recharges`, { ...H(), ...K() }, { subscriberId: id.c1 })).status,
    ).toBe(400);
  });
});

describe('customer billing (D6)', () => {
  it("customer keys read one customer's invoices, payments and recharges; never another customer's invoice", async () => {
    const inv = await h.db.collection('invoices').findOne({ subscriberId: new ObjectId(id.c1) });
    expect(inv).not.toBeNull();
    for (const p of ['invoices', 'payments-list', 'recharges', 'payments'])
      expect((await call(customerKey, 'GET', `${cust}/${id.c1}/${p}`)).status, p).toBe(200);
    expect((await call(customerKey, 'GET', `${cust}/${id.c1}/invoices/${inv!._id}`)).status).toBe(200);
    expect((await call(customerKey, 'GET', `${cust}/${id.c2}/invoices/${inv!._id}`)).status).toBe(404);
    expect((await call(customerKey, 'GET', `${cust}/${id.c2}/invoices/${inv!._id}/pdf`)).status).toBe(404);
    expect((await call(bravoCustomer, 'GET', `${cust}/${id.c1}/invoices`)).status).toBe(404);
    expect((await call(resellerKey.key, 'GET', `${cust}/${id.c1}/invoices`, H(id.r1a))).status).toBe(403);
  });
});

describe('payment link', () => {
  it('existing gateway link for this customer, 7-day expiry, replayed by its key; scoped to the customer', async () => {
    const k = K();
    const a = await call(customerKey, 'POST', `${cust}/${id.c1}/payment-link`, k, {});
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.linkUrl).toMatch(/^https:\/\/rzp\.io\//);
    expect(a.body.subscriber.id).toBe(id.c1);
    expect(new Date(a.body.linkExpiresAt).getTime() - new Date(a.body.createdAt).getTime()).toBe(
      7 * 86_400_000,
    );
    const b = await call(customerKey, 'POST', `${cust}/${id.c1}/payment-link`, k, {});
    expect(b.body.id).toBe(a.body.id);
    expect(
      (await call(customerKey, 'POST', `${cust}/${id.c1}/payment-link`, k, { planId: id.plan })).status,
    ).toBe(422);
    expect((await call(customerKey, 'POST', `${cust}/${id.c1}/payment-link`, {}, {})).status).toBe(400);
    expect((await call(bravoCustomer, 'POST', `${cust}/${id.c1}/payment-link`, K(), {})).status).toBe(404);
    expect(
      (await call(resellerKey.key, 'POST', `${cust}/${id.c1}/payment-link`, { ...H(id.r1a), ...K() }, {}))
        .status,
    ).toBe(403);
  });
});

describe('KYC file (reseller exception)', () => {
  const seedDoc = async (subscriberId: string, ancestors: string[]) => {
    const docId = new ObjectId();
    const storageKey = `kyc/${alpha}/${subscriberId}/${docId}.jpg`;
    await h.app.get(Files).put(storageKey, Buffer.from('fake-jpeg'));
    await h.db.collection('kyc_documents').insertOne({
      _id: docId,
      tenantId: alpha,
      subscriberId: new ObjectId(subscriberId),
      ancestors: ancestors.map((x) => new ObjectId(x)),
      kind: 'photo',
      storageKey,
      sha256: 'x',
      mimeType: 'image/jpeg',
      sizeBytes: 9,
      uploadedBy: 'test',
      uploadedVia: 'staff',
      createdAt: new Date(),
    });
    return docId.toHexString();
  };

  it('own branch only, audited and access-logged; another ISP and a sibling get 404; off gives 403', async () => {
    const d1 = await seedDoc(id.c1, [id.r1, id.r1a]);
    const d2 = await seedDoc(id.c2, [id.r2]);
    const url = (c: string, d: string) => `${base}/customers/${c}/kyc/documents/${d}/file`;
    const r = await call(resellerKey.key, 'GET', url(id.c1, d1), H(id.r1a));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/jpeg');
    expect(r.raw.toString()).toBe('fake-jpeg');
    expect((await call(resellerKey.key, 'GET', url(id.c1, d1), H(id.r1))).status).toBe(200); // parent
    expect((await call(resellerKey.key, 'GET', url(id.c1, d1), H(id.r2))).status).toBe(404); // sibling
    expect((await call(resellerKey.key, 'GET', url(id.c1, d2), H(id.r1a))).status).toBe(404); // not this customer's
    expect((await call(bravoReseller, 'GET', url(id.c1, d1), H(bravoR))).status).toBe(404); // another ISP
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'kyc.view', 'actor.id': `${resellerKey.id}:agent-9` });
    expect(a?.after).toMatchObject({ documentId: d1 });
    await expect
      .poll(() =>
        h.db.collection('access_logs').findOne({ 'entity.id': id.c1, route: { $regex: '/kyc/documents/' } }),
      )
      .toMatchObject({ reseller: { id: id.r1a } });
    expect(
      await h.db
        .collection('rate_limits')
        .findOne({ _id: `integration:sensitive:${resellerKey.id}` as never }),
    ).not.toBeNull();
    await setIntegrationSetting(h.db, alpha, 'resellerKycFiles', false);
    expect((await call(resellerKey.key, 'GET', url(id.c1, d1), H(id.r1a))).status).toBe(403);
    await setIntegrationSetting(h.db, alpha, 'resellerKycFiles', true);
    expect((await call(resellerKey.key, 'GET', url(id.c1, d1), H(id.r1a))).status).toBe(200);
  });
});

describe('panel parity', () => {
  it('every mirrored panel route answers under the reseller API with the same method', () => {
    const routes = new Set(listRoutes(API_PREFIX).map((r) => `${r.method} ${r.path}`));
    for (const m of MIRRORS) {
      const p = panelRoute(m.c, m.m);
      expect(routes, `${m.c.name}.${m.m}`).toContain(`${p.method} ${base}/${mirrorPath(p.path)}`);
    }
  });

  it('a mirrored read and write work for a reseller, inside its branch', async () => {
    const w = await call(resellerKey.key, 'GET', `${base}/wallets/mine`, H(id.r1a));
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    expect(w.body.id).toBe((await wallet(id.r1a))._id.toHexString());
    expect(
      (await call(resellerKey.key, 'GET', `${base}/wallets/${(await wallet(id.r2))._id}`, H(id.r1a))).status,
    ).toBe(404);
    const u = await call(resellerKey.key, 'GET', `${base}/users`, H(id.r1a));
    expect(u.status, JSON.stringify(u.body)).toBe(200);
  });
});

describe('money cap per key per hour (Phase D)', () => {
  it('counts what moved (from the result), refuses past the cap: 429, audited once, alerted; replays are free', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Capped app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const kid = k.client._id.toHexString();
    await setMoneyCap(h.db, kid, 1500 * RS);
    const to = (await wallet(id.r1a))._id.toHexString();
    const send = (key: Record<string, string>) =>
      call(
        k.key,
        'POST',
        `${base}/wallets/transfer`,
        { ...H(id.r1), ...key },
        { toWalletId: to, amountPaise: 1000 * RS },
      );
    const counter = async () =>
      (await h.db.collection('rate_limits').findOne({ _id: `integration:money:${kid}` as never }))?.count ??
      0;
    const first = K();
    expect((await send(first)).status).toBe(200);
    expect(await counter()).toBe(1000 * RS);
    expect((await send(K())).status).toBe(200); // 1000 < 1500: allowed, now 2000
    expect(await counter()).toBe(2000 * RS);
    const over = await send(K());
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('MONEY_CAP_EXCEEDED');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await send(K())).status).toBe(429);
    const replay = await send(first);
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(await counter()).toBe(2000 * RS);
    expect(
      await h.db
        .collection<AuditLogDoc>('audit_logs')
        .countDocuments({ action: 'integration.money_capped', 'entity.id': kid }),
    ).toBe(1);
    const doc = await h.db.collection('integration_clients').findOne({ _id: k.client._id });
    expect(doc?.alerts?.money_cap).toBeInstanceOf(Date);
    expect(doc?.alertDetail?.money_cap).toEqual({
      totalPaise: 2000 * RS,
      capPaise: 1500 * RS,
      windowSecs: 3600,
    });
  });

  it('a call that fails moves nothing and counts nothing', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Failing app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const to = (await wallet(id.r1b))._id.toHexString();
    const r = await call(
      k.key,
      'POST',
      `${base}/wallets/transfer`,
      { ...H(id.r1a), ...K() },
      { toWalletId: to, amountPaise: 10_000_000 * RS },
    );
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(
      await h.db.collection('rate_limits').findOne({ _id: `integration:money:${k.client._id}` as never }),
    ).toBeNull();
  });
});

describe('high-impact alert (Phase D)', () => {
  it('past INTEGRATION_HIGH_IMPACT_MAX in 10 minutes: alert with calls and window; other routes do not count', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Busy admin app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const kid = k.client._id.toHexString();
    await h.db.collection('rate_limits').insertOne({
      _id: `integration:high-impact:${kid}` as never,
      count: 30,
      expiresAt: new Date(Date.now() + 600_000),
    });
    await call(k.key, 'GET', `${base}/resellers/${id.r1}/router-enroll`, H(id.r1));
    const alert = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'integration.alert', 'entity.id': kid, 'after.kind': 'high_impact' });
    expect(alert?.after).toMatchObject({ kind: 'high_impact', calls: 31, windowSecs: 600 });
    expect(JSON.stringify(alert?.after)).not.toContain(id.c1);
    const doc = await h.db.collection('integration_clients').findOne({ _id: k.client._id });
    expect(doc?.alertDetail?.high_impact).toEqual({ calls: 31, windowSecs: 600 });
    await call(k.key, 'GET', `${base}/plans`, H(id.r1));
    expect(
      (await h.db.collection('rate_limits').findOne({ _id: `integration:high-impact:${kid}` as never }))
        ?.count,
    ).toBe(31);
  });
});

describe('secrets never stored or logged (Phase D)', () => {
  it('router setup push, router API login, PPPoE password and new user password: in no log or store', async () => {
    const nas = await seedNas(h, alpha, '127.0.0.31');
    await h.db
      .collection('nas_devices')
      .updateOne({ _id: nas }, { $set: { resellerId: new ObjectId(id.r1), ancestors: [] } });
    const S = {
      push: 'Push-Secret-Pw-7781',
      api: 'Api-Secret-Pw-8842',
      pppoe: 'Pppoe-Secret-9913',
      user: 'Field-Agent-Secret-4421',
    };
    const push = await call(resellerKey.key, 'POST', `${base}/nas/${nas}/setup/push`, H(id.r1), {
      username: 'admin',
      password: S.push,
      port: 1,
    });
    const api = await call(resellerKey.key, 'PUT', `${base}/nas/${nas}/api`, H(id.r1), {
      enabled: true,
      host: '127.0.0.31',
      port: 1,
      username: 'api',
      password: S.api,
    });
    const pppoe = await call(resellerKey.key, 'POST', `${base}/customers/${id.c1}/password`, H(id.r1a), {
      pppoePassword: S.pppoe,
    });
    expect(pppoe.status, JSON.stringify(pppoe.body)).toBe(200);
    const user = await call(resellerKey.key, 'POST', `${base}/users`, H(id.r1a), {
      name: 'Field Agent',
      phone: '9876533333',
      password: S.user,
      roleIds: [String(await roleId(h.db, 'Reseller Owner'))],
    });
    // Each reached its handler: the push tried the router with the password (nothing listens there), the API
    // login and the user were saved.
    expect(push.status, JSON.stringify(push.body)).toBe(424);
    expect(api.status, JSON.stringify(api.body)).toBe(200);
    expect(api.body.hasPassword).toBe(true);
    expect(user.status, JSON.stringify(user.body)).toBe(201);
    await new Promise((r) => setTimeout(r, 300)); // access-log writes are fire-and-forget
    const stores = await Promise.all(
      ['audit_logs', 'access_logs', 'integration_idempotency'].map((c) =>
        h.db.collection(c).find({}).toArray(),
      ),
    );
    const text = JSON.stringify(stores) + logs.join('');
    expect(logs.length).toBeGreaterThan(0);
    for (const [what, secret] of Object.entries(S)) expect(text.includes(secret), what).toBe(false);
  });
});
