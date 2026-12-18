import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuditLogDoc, IncidentDoc } from '@isp/db-mongo';
import { API_PREFIX } from '../src/app.js';
import { listRoutes } from '../src/http/openapi.js';
import { createIntegrationClient, setIntegrationStatus } from '../src/integrations/clients.js';
import { IntegrationAuth } from '../src/integrations/integration-auth.js';
import {
  HOST,
  seedNas,
  seedPlan,
  seedSubscriber,
  seedTenant,
  startHarness,
  type Harness,
} from './harness.js';

// Per-customer routes for Samadhan / Drishyam keys (PR #155). Addresses are RFC 2544 / 5737 test ranges.
let h: Harness;
let pgAdmin: pg.Pool;
let alpha: ObjectId;
let bravo: ObjectId;
let subA: ObjectId;
let subEmpty: ObjectId;
let invoiceA: ObjectId;
let invoiceOther: ObjectId;
let staffKey: string;
let customerKey: string;
let bravoKey: string;
let nasA: ObjectId;
const run = randomBytes(3).toString('hex');
const user = `icapi-${run}`;
const nasIp = `198.18.${Number.parseInt(run.slice(0, 2), 16)}.2`;
const ACTOR = { 'x-actor-id': 'agent-7', 'x-actor-name': 'Ravi (support)' };
const base = '/api/v1/integrations/customers';

async function call(key: string | null, path: string, headers = {}) {
  const res = await h.app.inject({
    method: 'GET',
    url: path,
    headers: { host: HOST, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, headers: res.headers, body: json && res.body ? JSON.parse(res.body) : {} };
}

beforeAll(async () => {
  // Many calls on one customer; the per-customer layer has its own tests (integration-limiter.int.test.ts).
  h = await startHarness({ INTEGRATION_CUSTOMER_BURST: '1000' });
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  alpha = await seedTenant(h.db, `icapia${run}`);
  bravo = await seedTenant(h.db, `icapib${run}`);
  subA = await seedSubscriber(h, alpha, user);
  subEmpty = await seedSubscriber(h, alpha, `${user}-new`);
  const planA = await seedPlan(h, alpha, 'Alpha 50M');
  nasA = await seedNas(h, alpha, nasIp);

  // What FreeRADIUS would have written for this customer: 3 sessions and 2 logins.
  const tid = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [alpha.toHexString(), `icapi${run}`],
    )
  ).rows[0]!.id;
  await pgAdmin.query(
    "INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-A', 'secret-1234567')",
    [tid, nasIp],
  );
  for (const [start, stop] of [
    ['1 hour', null],
    ['1 day', '20 hours'],
    ['2 days', '40 hours'],
  ])
    await pgAdmin.query(
      `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime,
                            acctupdatetime, acctstoptime, acctinputoctets, acctoutputoctets)
       VALUES ($1, 'x', $2, $3, $4, now() - $5::interval, now() - interval '1 minute',
               now() - $6::interval, 10, 20)`,
      [tid, randomBytes(8).toString('hex'), user, nasIp, start, stop],
    );
  await pgAdmin.query(
    `INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress, authdate)
     VALUES ($1, $2, 'Access-Reject', 'MAC address not allowed', $3, now() - interval '2 minutes'),
            ($1, $2, 'Access-Accept', NULL, $3, now() - interval '1 minute')`,
    [tid, user, nasIp],
  );

  const now = new Date();
  const party = { name: 'x', stateCode: '07', address: 'x' };
  const invoice = (subscriberId: ObjectId, n: string) => ({
    tenantId: alpha,
    subscriberId,
    ancestors: [],
    number: `INV/2627/${n}`,
    financialYear: '2026-27',
    type: 'prepaid_recharge',
    issueDate: now,
    dueDate: now,
    seller: party,
    buyer: party,
    placeOfSupply: '07',
    lines: [],
    taxablePaise: 100,
    cgstPaise: 9,
    sgstPaise: 9,
    igstPaise: 0,
    roundOffPaise: -18,
    totalPaise: 100,
    paidPaise: 0,
    creditedPaise: 0,
    balancePaise: 100,
    status: 'issued',
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  });
  invoiceA = (await h.db.collection('invoices').insertOne(invoice(subA, '00001'))).insertedId;
  invoiceOther = (await h.db.collection('invoices').insertOne(invoice(subEmpty, '00002'))).insertedId;
  await h.db.collection('payments').insertOne({
    tenantId: alpha,
    subscriberId: subA,
    ancestors: [],
    method: 'cash',
    amountPaise: 100,
    status: 'captured',
    purpose: { type: 'invoice', invoiceId: invoiceA },
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  });
  await h.db.collection('recharges').insertOne({
    tenantId: alpha,
    subscriberId: subA,
    planId: planA,
    siteResellerId: null,
    ancestors: [],
    walletId: null,
    walletTxnId: null,
    amountPaise: 0,
    customerPricePaise: 100,
    taxPaise: 18,
    channel: 'cash',
    status: 'SUCCESS',
    rechargeDate: now,
    oldExpiresAt: null,
    newExpiresAt: now,
    oldPlanId: null,
    actorId: 'test',
    idempotencyKey: `icapi-${run}`,
    createdAt: now,
  });
  await h.db.collection('coa_log').insertOne({
    tenantId: alpha,
    subscriberId: subA,
    username: user,
    nasIp,
    type: 'disconnect',
    result: 'ack',
    trigger: { type: 'kick' },
    createdAt: now,
  });
  await h.db.collection<IncidentDoc>('incidents').insertOne({
    _id: new ObjectId(),
    tenantId: alpha,
    kind: 'nas_down',
    status: 'resolved',
    nasId: new ObjectId(),
    nasName: 'POP-A',
    nasIp,
    startedAt: new Date(now.getTime() - 3600_000),
    detectedAt: new Date(now.getTime() - 3500_000),
    resolvedAt: now,
    affected: [subA],
    affectedCount: 1,
    createdAt: now,
    updatedAt: now,
  });

  const mk = (tenantId: ObjectId, scopes: ('staff' | 'customer')[]) =>
    createIntegrationClient(h.db, h.crypto, { tenantId, name: 'Samadhan', scopes, ipAllow: [] });
  staffKey = (await mk(alpha, ['staff'])).key;
  customerKey = (await mk(alpha, ['customer'])).key;
  bravoKey = (await mk(bravo, ['staff'])).key;
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

// PR 156 Phase C (D6): invoices, payments and recharges are customer routes now (one customer's billing).
const CUSTOMER_ROUTES = [
  'sessions',
  'usage',
  'device',
  'plans',
  'incidents',
  'invoices',
  'payments-list',
  'recharges',
];
const STAFF_ROUTES = ['auth-log', 'coa-log'];

describe('auth and scope', () => {
  it('no key 401, disabled key 401', async () => {
    expect((await call(null, `${base}/${subA}/sessions`)).status).toBe(401);
    const c = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Old app',
      scopes: ['staff'],
      ipAllow: [],
    });
    expect((await call(c.key, `${base}/${subA}/invoices`)).status).toBe(200);
    await setIntegrationStatus(h.db, c.client._id.toHexString(), 'disabled');
    h.app.get(IntegrationAuth).forget();
    expect((await call(c.key, `${base}/${subA}/invoices`)).status).toBe(401);
  });

  it('a customer key gets 403 on every staff route, 200 on every customer route', async () => {
    for (const r of STAFF_ROUTES)
      expect((await call(customerKey, `${base}/${subA}/${r}`)).status, r).toBe(403);
    expect((await call(customerKey, base)).status).toBe(403);
    for (const p of [`${base}/${subA}/invoices/${invoiceA}`, `${base}/${subA}/invoices/${invoiceA}/pdf`])
      expect((await call(customerKey, p)).status, p).toBe(200);
    for (const r of CUSTOMER_ROUTES)
      expect((await call(customerKey, `${base}/${subA}/${r}`)).status, r).toBe(200);
  });

  it('another ISP’s key gets 404 on every per-customer route (tenant isolation)', async () => {
    const routes = listRoutes(API_PREFIX)
      .filter((r) => r.method === 'GET' && r.path.startsWith(`${base}/:id`))
      .map((r) => r.path);
    // Every route added in this PR is among them.
    for (const r of [...CUSTOMER_ROUTES, ...STAFF_ROUTES]) expect(routes).toContain(`${base}/:id/${r}`);
    expect(routes).toContain(`${base}/:id/invoices/:invoiceId/pdf`);
    for (const path of routes) {
      const url = path.replace(':id', subA.toHexString()).replace(':invoiceId', invoiceA.toHexString());
      expect((await call(bravoKey, url, ACTOR)).status, path).toBe(404);
    }
    const search = await call(bravoKey, `${base}?q=${user}`);
    expect(search.body).toEqual({ items: [], nextCursor: null });
  });
});

describe('reads', () => {
  it('sessions: nasIp and nasName absent for a customer key, present for a staff key', async () => {
    const c = await call(customerKey, `${base}/${subA}/sessions`);
    expect(c.body.items).toHaveLength(3);
    for (const s of c.body.items) {
      expect(s).not.toHaveProperty('nasIp');
      expect(s).not.toHaveProperty('nasName');
      expect(s.username).toBe(user);
    }
    const s = await call(staffKey, `${base}/${subA}/sessions`);
    expect(s.body.items[0]).toMatchObject({ nasIp, nasName: 'POP-A' });
  });

  it('sessions page with a cursor; an empty customer gets an empty list', async () => {
    const p1 = await call(staffKey, `${base}/${subA}/sessions?limit=2`);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toEqual(expect.any(String));
    const p2 = await call(staffKey, `${base}/${subA}/sessions?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    expect((await call(staffKey, `${base}/${subA}/sessions?limit=101`)).status).toBe(400);
    expect((await call(staffKey, `${base}/${subEmpty}/sessions`)).body).toEqual({
      items: [],
      nextCursor: null,
    });
    expect((await call(staffKey, `${base}/${subEmpty}/payments-list`)).body).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('device, usage, plans, incidents, auth-log and coa-log in the list envelope where they are lists', async () => {
    expect((await call(customerKey, `${base}/${subA}/device`)).body).toMatchObject({
      online: expect.any(Boolean),
    });
    expect((await call(customerKey, `${base}/${subA}/usage`)).body).toHaveProperty('days');
    const plans = await call(customerKey, `${base}/${subA}/plans`);
    expect(plans.body).toMatchObject({ items: expect.any(Array), nextCursor: null });
    const inc = await call(customerKey, `${base}/${subA}/incidents?status=all`);
    expect(inc.body.items).toHaveLength(1);
    expect((await call(customerKey, `${base}/${subEmpty}/incidents?status=all`)).body.items).toEqual([]);
    const auth = await call(staffKey, `${base}/${subA}/auth-log`);
    expect(auth.body.items.map((x: { accepted: boolean }) => x.accepted)).toEqual([true, false]);
    const coa = await call(staffKey, `${base}/${subA}/coa-log`);
    expect(coa.body).toMatchObject({ items: [{ type: 'disconnect', result: 'ack' }], nextCursor: null });
  });

  it('billing: invoices, one invoice and its PDF, payments and recharges of this customer only', async () => {
    const inv = await call(staffKey, `${base}/${subA}/invoices`);
    expect(inv.body.items.map((x: { id: string }) => x.id)).toEqual([invoiceA.toHexString()]);
    const one = await call(staffKey, `${base}/${subA}/invoices/${invoiceA}`);
    expect(one.body).toMatchObject({ id: invoiceA.toHexString(), lines: [], creditNote: null });
    const pdf = await h.app.inject({
      method: 'GET',
      url: `${base}/${subA}/invoices/${invoiceA}/pdf`,
      headers: { host: HOST, authorization: `Bearer ${staffKey}` },
    });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    // Another customer's invoice through this customer's path: 404, JSON and PDF.
    expect((await call(staffKey, `${base}/${subA}/invoices/${invoiceOther}`)).status).toBe(404);
    expect((await call(staffKey, `${base}/${subA}/invoices/${invoiceOther}/pdf`)).status).toBe(404);
    const pays = await call(staffKey, `${base}/${subA}/payments-list`);
    expect(pays.body.items).toHaveLength(1);
    const rch = await call(staffKey, `${base}/${subA}/recharges`);
    expect(rch.body.items).toHaveLength(1);
  });

  it('search returns the customers/:id profile, filtered and paged, never internal fields', async () => {
    const r = await call(staffKey, `${base}?q=${user}&limit=1`);
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
    const profile = await call(staffKey, `${base}/${r.body.items[0].subscriberId}`);
    expect(r.body.items[0]).toEqual(profile.body);
    expect(r.body.nextCursor).toEqual(expect.any(String));
    const next = await call(staffKey, `${base}?q=${user}&limit=1&cursor=${r.body.nextCursor}`);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();
    expect((await call(staffKey, `${base}?status=suspended&q=${user}`)).body.items).toEqual([]);
    const text = JSON.stringify(r.body);
    for (const f of ['pppoePassword', 'notes', 'tags', 'search', 'syncStatus', 'radiusId', 'importBatchId'])
      expect(text).not.toContain(`"${f}"`);
  });

  it('new routes count toward the per-key limit (429 + Retry-After)', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Busy app',
      scopes: ['customer'],
      ipAllow: [],
      rateLimit: { perSecond: 1, burst: 1 },
    });
    expect((await call(k.key, `${base}/${subA}/sessions`)).status).toBe(200);
    const r = await call(k.key, `${base}/${subA}/sessions`);
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('review fixes', () => {
  it('topology (option A): customer keys get no router address or name on any route; staff keys do', async () => {
    const now = new Date();
    const open = new ObjectId();
    await h.db.collection<IncidentDoc>('incidents').insertOne({
      _id: open,
      tenantId: alpha,
      kind: 'nas_down',
      status: 'open',
      nasId: nasA,
      nasName: 'POP-A',
      nasIp,
      startedAt: now,
      detectedAt: now,
      affected: [subA],
      affectedCount: 1,
      createdAt: now,
      updatedAt: now,
    });
    const paths = [
      `${base}/${subA}/snapshot`,
      `${base}/${subA}/sessions`,
      `${base}/${subA}/incidents?status=all`,
      `/api/v1/integrations/incidents?status=all`,
      `/api/v1/integrations/incidents/${open}`,
      `/api/v1/integrations/nas/${nasA}/status`,
    ];
    for (const p of paths) {
      const c = await call(customerKey, p);
      expect(c.status, p).toBe(200);
      // No router address field (a router's display name is not masked: option A lists ip fields only).
      expect(JSON.stringify(c.body), p).not.toContain(`"ip":"${nasIp}"`);
      expect(JSON.stringify(c.body), p).not.toMatch(/"nasIp"|"nasName"/);
      const s = await call(staffKey, p);
      expect(JSON.stringify(s.body), p).toContain(nasIp);
    }
    const snap = await call(customerKey, `${base}/${subA}/snapshot`);
    expect(snap.body.lastSession).not.toHaveProperty('nasIp');
    expect(snap.body.nas).toMatchObject({ id: nasA.toHexString(), status: expect.any(String) });
    expect(snap.body.nas).not.toHaveProperty('ip');
    expect(snap.body.incident.nas).toEqual({ id: nasA.toHexString(), name: 'POP-A' });
    const nas = await call(customerKey, `/api/v1/integrations/nas/${nasA}/status`);
    expect(nas.body).not.toHaveProperty('ip');
  });

  it('search: one access-log row per customer returned, and its calls count toward the bulk window', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Search app',
      scopes: ['staff'],
      ipAllow: [],
    });
    const r = await call(k.key, `${base}?q=${user}`);
    expect(r.body.items).toHaveLength(2);
    const actor = k.client._id.toHexString();
    await vi.waitFor(async () =>
      expect(await h.db.collection('access_logs').countDocuments({ 'actor.id': actor })).toBe(2),
    );
    const rows = await h.db.collection('access_logs').find({ 'actor.id': actor }).toArray();
    expect(rows.map((x) => x.entity.id).sort()).toEqual(
      r.body.items.map((x: { subscriberId: string }) => x.subscriberId).sort(),
    );
    expect(rows[0]!.route).toBe('GET /api/v1/integrations/customers');
    // Searches have their own bulk window (PR 156): the password/KYC one is untouched.
    const bulk = await h.db
      .collection('rate_limits')
      .findOne({ _id: `integration:bulk-search:${actor}` as never });
    expect(bulk?.count).toBe(1);
    expect(
      await h.db.collection('rate_limits').findOne({ _id: `integration:bulk:${actor}` as never }),
    ).toBeNull();
  });

  it('search: 30 a minute per key (429 + Retry-After); other routes of the key keep working', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Harvester',
      scopes: ['staff'],
      ipAllow: [],
    });
    // Token bucket of 30 refilling at 0.5/s: 30 at once, a few more only if the loop itself took seconds.
    let ok = 0;
    let over = await call(k.key, `${base}?q=nobody`);
    while (over.status === 200 && ok < 40) {
      ok++;
      over = await call(k.key, `${base}?q=nobody`);
    }
    expect(ok).toBeGreaterThanOrEqual(30);
    expect(ok).toBeLessThan(40);
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await call(k.key, `${base}/${subA}`)).status).toBe(200);
    // Past 20 in 10 minutes: the bulk alert fired once for this key.
    const alert = await h.db.collection<AuditLogDoc>('audit_logs').countDocuments({
      action: 'integration.alert',
      'entity.id': k.client._id.toHexString(),
      'after.kind': 'bulk_search',
    });
    expect(alert).toBe(1);
  });
});
