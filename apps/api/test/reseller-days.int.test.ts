import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RechargeDoc, SubscriberDoc, WalletDoc } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
import {
  Client,
  HOST,
  roleId,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Harness,
} from './harness.js';

// Below level 1 a customer gets days only from a recharge: no first date by hand, no postpaid.
const RS = 100;
const DAY = 86_400_000;
const PRICE = 100 * RS;
const run = randomBytes(3).toString('hex');
const nasIp = `198.51.100.${1 + (randomBytes(1)[0]! % 250)}`;

let h: Harness;
let pgAdmin: pg.Pool;
let tenant: ObjectId;
let admin: Client;
let apiKey: string;
/** a1 → a2 → a3 is one branch; `poor` is a level 2 with an empty wallet. */
type Key = 'a1' | 'a2' | 'a3' | 'poor';
type Reply = { status: number; body: Record<string, any> };
type Call = (method: 'POST' | 'PATCH', path: string, body: object) => Promise<Reply>;
const id = {} as Record<'plan' | 'plan2' | Key, string>;
const as = {} as Record<Key, Client>;
let n = 0;

const oid = (s: string) => new ObjectId(s);
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();
const key = () => ({ 'idempotency-key': `days-test-${Date.now()}-${n++}` });
const subs = () => h.db.collection<SubscriberDoc>('subscribers');
const sub = async (s: string) => (await subs().findOne({ _id: oid(s) }))!;
const wallet = async (k: Key) =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(id[k]) }))!;
const txns = () => h.db.collection('wallet_txns').countDocuments({});

const panel =
  (c: Client, headers = {}): Call =>
  (method, path, body) =>
    c.req(method, `/api/v1/subscribers${path}`, body, headers);
const app =
  (k: Key): Call =>
  async (method, path, payload) => {
    const res = await h.app.inject({
      method,
      url: `/api/v1/integrations/reseller/customers${path}`,
      headers: {
        host: HOST,
        authorization: `Bearer ${apiKey}`,
        'x-actor-id': 'agent-1',
        'x-actor-name': 'Test Agent',
        'x-reseller-id': id[k],
      },
      payload,
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
/** Everyone the rules bind: levels 2 and 3, staff viewing the panel as level 3, and the integration API. */
const BOUND: [string, () => Call][] = [
  ['level 2', () => panel(as.a2)],
  ['level 3', () => panel(as.a3)],
  ['staff viewing as level 3', () => panel(admin, { 'x-view-as': id.a3 })],
  ['the integration API for level 3', () => app('a3')],
];
/** Everyone who works as before. */
const FREE: [string, () => Call][] = [
  ['ISP staff', () => panel(admin)],
  ['level 1', () => panel(as.a1)],
  ['the integration API for level 1', () => app('a1')],
];

const person = (extra: object = {}) => ({
  username: `days${run}${n++}`,
  name: 'Test Customer',
  phone: '9876543210',
  address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
  ...extra,
});
async function made(call: Call, extra: object = {}) {
  const r = await call('POST', '', person(extra));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
/** An existing customer of level 3, as ISP staff can make it. */
const existing = (extra: object = {}) => made(panel(admin), { resellerId: id.a3, ...extra });
const recharge = (by: Client, subscriberId: string) =>
  by.req('POST', '/api/v1/recharges', { subscriberId }, key());
/** One plain sentence, for the named field. */
function refusal(r: Reply, field: string, why: RegExp) {
  expect(r.status, JSON.stringify(r.body)).toBe(403);
  expect(r.body.error.message).toMatch(why);
  expect(r.body.error.details.issues[0].path).toBe(field);
}
/** Ended at the moment it was saved. */
function endedNow(s: SubscriberDoc) {
  expect(s.expiresAt).toBeInstanceOf(Date);
  expect(s.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  expect(s.expiresAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
}

const DATE = /cannot set an expiry date.*recharge/i;
const POSTPAID = /postpaid/i;
const NEW_PLAN = /^Choose the new plan in a recharge\.$/;

beforeAll(async () => {
  h = await startHarness();
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  tenant = await seedTenant(h.db, `days${run}`, HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@days.test',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  for (const [k, name] of [
    ['plan', 'Basic 100'],
    ['plan2', 'Basic 200'],
  ] as const) {
    const plan = await admin.req('POST', '/api/v1/plans', {
      name,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
      validityDays: 30,
      pricePaise: PRICE,
      billingTypes: ['prepaid', 'postpaid'],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    id[k] = plan.body.id;
  }
  const owner = await roleId(h.db, 'Reseller Owner');
  const mk = async (k: Key, parentId?: string) => {
    const r = await admin.req('POST', '/api/v1/resellers', {
      name: `Reseller ${k}`,
      ownerName: 'Owner',
      ...(parentId ? { parentId } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
    const u = await seedUser(h, {
      tenantId: tenant,
      email: `${k}@days.test`,
      type: 'reseller',
      roles: [owner],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: oid(id[k]) } });
    as[k] = await signIn(h, u);
  };
  await mk('a1');
  await mk('a2', id.a1);
  await mk('a3', id.a2);
  await mk('poor', id.a1);
  await selectPlans(h.db, [id.a1, id.a2, id.a3, id.poor]);
  for (const to of ['a2', 'a3'] as const) {
    const r = await as.a1.req(
      'POST',
      '/api/v1/wallets/transfer',
      { toWalletId: (await wallet(to))._id.toHexString(), amountPaise: 50_000 * RS },
      key(),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  apiKey = (
    await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Reseller app',
      scopes: ['reseller'],
      ipAllow: [],
    })
  ).key;
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

describe.each(BOUND)('below level 1: %s', (_who, by) => {
  it('a new customer with a plan is saved as already expired, and no money moves', async () => {
    const before = await txns();
    const s = await sub(await made(by(), { planId: id.plan }));
    expect(s).toMatchObject({ status: 'active', billingType: 'prepaid' });
    endedNow(s);
    expect(await txns()).toBe(before);
  });

  it('a new customer cannot be given a date or postpaid billing; nothing is saved', async () => {
    const before = await subs().countDocuments({});
    refusal(await by()('POST', '', person({ planId: id.plan, expiresAt: inDays(12) })), 'expiresAt', DATE);
    refusal(
      await by()('POST', '', person({ planId: id.plan, billingType: 'postpaid' })),
      'billingType',
      POSTPAID,
    );
    expect(await subs().countDocuments({})).toBe(before);
  });

  it('a plan given to a customer without plan and date ends at once', async () => {
    const s = await existing();
    expect((await sub(s)).expiresAt).toBeUndefined();
    const r = await by()('PATCH', `/${s}`, { planId: id.plan, expiresAt: null });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.radiusState).toBe('expired');
    endedNow(await sub(s));
  });

  it('a customer who already has a plan but no date keeps running when the plan changes', async () => {
    const s = await existing({ planId: id.plan });
    const r = await by()('PATCH', `/${s}`, { planId: id.plan2 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ planId: id.plan2, expiresAt: null, radiusState: 'active' });
  });

  it('the plan of a running prepaid period changes only in a recharge; other edits and the same plan are fine', async () => {
    const s = await existing({ planId: id.plan, expiresAt: inDays(10) });
    const before = await sub(s);
    refusal(await by()('PATCH', `/${s}`, { planId: id.plan2 }), 'planId', NEW_PLAN);
    refusal(await by()('PATCH', `/${s}`, { name: 'New Name', planId: id.plan2 }), 'planId', NEW_PLAN);
    expect(await sub(s)).toEqual(before);
    const same = await by()('PATCH', `/${s}`, { name: 'New Name', planId: id.plan });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    // Days left without a plan are not a way around it.
    const bare = await existing({ expiresAt: inDays(10) });
    refusal(await by()('PATCH', `/${bare}`, { planId: id.plan }), 'planId', NEW_PLAN);
  });

  it('an expired customer can still be given another plan, and stays expired', async () => {
    const s = await existing({ planId: id.plan, expiresAt: inDays(-1) });
    const old = (await sub(s)).expiresAt;
    const r = await by()('PATCH', `/${s}`, { planId: id.plan2 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ planId: id.plan2, radiusState: 'expired' });
    expect((await sub(s)).expiresAt).toEqual(old);
  });

  it('a prepaid customer cannot be switched to postpaid', async () => {
    const s = await existing({ planId: id.plan, expiresAt: inDays(10) });
    const before = await sub(s);
    refusal(await by()('PATCH', `/${s}`, { billingType: 'postpaid' }), 'billingType', POSTPAID);
    expect(await sub(s)).toEqual(before);
  });

  it('an existing postpaid customer stays postpaid and can be edited, also with a new plan', async () => {
    const s = await existing({ planId: id.plan, billingType: 'postpaid' });
    const r = await by()('PATCH', `/${s}`, { name: 'New Name', billingType: 'postpaid', planId: id.plan2 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ name: 'New Name', billingType: 'postpaid', expiresAt: null });
    // It cannot be recharged, so its first plan does not end it either.
    const bare = await existing({ billingType: 'postpaid' });
    expect((await by()('PATCH', `/${bare}`, { planId: id.plan })).body).toMatchObject({
      expiresAt: null,
      radiusState: 'active',
    });
  });

  it('a postpaid customer without a date switched to prepaid is saved as already expired', async () => {
    const s = await existing({ planId: id.plan, billingType: 'postpaid' });
    const r = await by()('PATCH', `/${s}`, { billingType: 'prepaid' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    endedNow(await sub(s));
  });

  it('a normal edit leaves a missing or running date alone', async () => {
    const none = await existing({ planId: id.plan });
    const dated = await existing({ planId: id.plan, expiresAt: inDays(10) });
    const old = (await sub(dated)).expiresAt;
    for (const s of [none, dated]) {
      const r = await by()('PATCH', `/${s}`, { name: 'New Name', billingType: 'prepaid', planId: id.plan });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    expect((await sub(none)).expiresAt).toBeUndefined();
    expect((await sub(dated)).expiresAt).toEqual(old);
  });
});

describe.each(FREE)('as before: %s', (_who, by) => {
  it('sets the first date, none, or postpaid, and switches both ways', async () => {
    const at = inDays(12);
    expect((await sub(await made(by(), { planId: id.plan, expiresAt: at }))).expiresAt).toEqual(new Date(at));
    expect((await sub(await made(by(), { planId: id.plan }))).expiresAt).toBeUndefined();
    const s = await made(by(), { billingType: 'postpaid' });
    for (const change of [{ planId: id.plan }, { billingType: 'prepaid' }, { billingType: 'postpaid' }]) {
      const r = await by()('PATCH', `/${s}`, change);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect((await sub(s)).expiresAt).toBeUndefined();
    }
  });
});

describe.each(FREE)('plan of a running period: %s', (_who, by) => {
  it('changes by hand as before', async () => {
    const s = await made(by(), { planId: id.plan, expiresAt: inDays(10) });
    const r = await by()('PATCH', `/${s}`, { planId: id.plan2 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ planId: id.plan2, radiusState: 'active' });
  });
});

describe('the first recharge', () => {
  /** What RADIUS answers this customer, from the same fields the sync copies. */
  async function login(s: SubscriberDoc) {
    await pgAdmin.query(
      `INSERT INTO subscribers (external_id, tenant_id, username, password_enc, plan_id, status, expires_at)
       SELECT $1, tenant_id, $2, radius_encrypt_password('x', 'k'), id, $3, $4 FROM plans WHERE external_id = $5
       ON CONFLICT (external_id) DO UPDATE SET status = excluded.status, expires_at = excluded.expires_at`,
      [s._id.toHexString(), s.username, s.status, s.expiresAt ?? null, id.plan],
    );
    const c = await pgAdmin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.pw_key', 'k', true)`);
      const r = await c.query<{ attribute: string; value: string }>(
        `SELECT attribute, value FROM radius_check($1, $2, '')`,
        [nasIp, s.username],
      );
      return Object.fromEntries(r.rows.map((x) => [x.attribute, x.value]));
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }
  beforeAll(async () => {
    const t = await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [tenant.toHexString(), `days${run}`],
    );
    await pgAdmin.query(
      `INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-A', 'secret-1234567')`,
      [t.rows[0]!.id, nasIp],
    );
    await pgAdmin.query(
      `INSERT INTO plans (external_id, tenant_id, name, rate_limit) VALUES ($1, $2, 'Basic 100', '1M/1M')`,
      [id.plan, t.rows[0]!.id],
    );
  });

  it('login is refused before it and accepted after it; the wallet pays exactly once', async () => {
    const s = await made(panel(as.a3), { planId: id.plan });
    expect(await login(await sub(s))).toMatchObject({
      'Auth-Type': 'Reject',
      'Tmp-String-0': 'Subscriber account expired',
    });
    const before = (await wallet('a3')).balancePaise;
    const k = key();
    // The same key twice (a double click) is one recharge.
    for (let i = 0; i < 2; i++)
      expect((await as.a3.req('POST', '/api/v1/recharges', { subscriberId: s }, k)).status).toBe(200);
    expect(before - (await wallet('a3')).balancePaise).toBe(PRICE);
    expect(await h.db.collection('recharges').countDocuments({ subscriberId: oid(s) })).toBe(1);
    const after = await sub(s);
    expect(after.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 28 * DAY);
    const reply = await login(after);
    expect(reply).not.toHaveProperty('Auth-Type');
    expect(reply).toHaveProperty('Cleartext-Password');
  });

  it('a recharge with another plan changes the plan of a running period', async () => {
    const s = await existing({ planId: id.plan, expiresAt: inDays(10) });
    const r = await as.a3.req('POST', '/api/v1/recharges', { subscriberId: s, planId: id.plan2 }, key());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await sub(s)).planId!.toHexString()).toBe(id.plan2);
  });

  it('a short wallet: the customer is saved, the recharge is refused and nothing changes', async () => {
    const s = await made(panel(as.poor), { planId: id.plan });
    const before = await sub(s);
    endedNow(before);
    expect((await recharge(as.poor, s)).status).toBe(409);
    expect(await sub(s)).toEqual(before);
    expect((await wallet('poor')).balancePaise).toBe(0);
  });

  it('without the recharge permission the customer can be added, and stays expired', async () => {
    const all = (await admin.req('GET', `/api/v1/resellers/${id.a3}`)).body.permissions as string[];
    const set = async (permissions: string[]) =>
      expect((await admin.req('PATCH', `/api/v1/resellers/${id.a3}`, { permissions })).status).toBe(200);
    await set(all.filter((p) => p !== 'recharges.create'));
    try {
      const s = await made(panel(as.a3), { planId: id.plan });
      expect((await recharge(as.a3, s)).status).toBe(403);
      endedNow(await sub(s));
    } finally {
      await set(all);
    }
  });
});

describe('a recharge with another plan while days are left', () => {
  let day: string;
  let gw: Server;
  const amounts = new Map<string, number>();
  /** 23:59:59 IST today: the end of one day that starts now. */
  const tonight = () => {
    const ist = new Date(Date.now() + 5.5 * 3_600_000);
    return new Date(
      Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 18, 29, 59),
    ).toISOString();
  };
  const daysOn = (iso: string, d: number) => new Date(Date.parse(iso) + d * DAY).toISOString();
  type Buy = (body: { subscriberId: string } & Record<string, unknown>) => Promise<Reply>;
  const buy =
    (c: () => Client, extra: object = {}, headers = {}): Buy =>
    (b) =>
      c().req('POST', '/api/v1/recharges', { ...b, ...extra }, { ...key(), ...headers });
  const viaApi =
    (k: Key): Buy =>
    async (b) => {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/integrations/reseller/recharges',
        headers: {
          host: HOST,
          authorization: `Bearer ${apiKey}`,
          'x-actor-id': 'agent-1',
          'x-actor-name': 'Test Agent',
          'x-reseller-id': id[k],
          ...key(),
        },
        payload: b,
      });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
  const staff = buy(() => admin, { payment: 'cash' });
  const ok = async (r: Promise<Reply>) => {
    const x = await r;
    expect(x.status, JSON.stringify(x.body)).toBe(200);
    return x.body;
  };
  /** Three cheap months bought today: 90 days, today included. */
  async function cheapMonths(resellerId: string | null = id.a3, extra: object = {}) {
    const s = await made(panel(admin), {
      ...(resellerId ? { resellerId } : {}),
      planId: id.plan,
      expiresAt: new Date(Date.now() - DAY).toISOString(),
      ...extra,
    });
    const r = await ok(staff({ subscriberId: s, quantity: 3 }));
    expect(r.newExpiresAt).toBe(daysOn(tonight(), 89));
    return s;
  }
  const quote = (c: Client, s: string, planId: string, quantity = 1) =>
    ok(c.req('GET', `/api/v1/recharges/quote?subscriberId=${s}&planId=${planId}&quantity=${quantity}`));

  beforeAll(async () => {
    const r = await admin.req('POST', '/api/v1/plans', {
      name: 'Fast 1 day',
      downloadKbps: 200_000,
      uploadKbps: 100_000,
      validityDays: 1,
      pricePaise: PRICE,
      billingTypes: ['prepaid'],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    day = r.body.id;
    await selectPlans(h.db, [id.a1, id.a2, id.a3]);
    gw = createServer((req, res) => {
      let body = '';
      req.on('data', (b: Buffer) => (body += b));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        // Asked for a link's state only once a test says it is paid.
        if (req.method === 'GET') {
          const lid = req.url!.split('/').pop()!;
          const payments = [{ payment_id: `pay_${lid}`, status: 'captured', method: 'upi' }];
          return res.end(JSON.stringify({ status: 'paid', amount_paid: amounts.get(lid), payments }));
        }
        const b = JSON.parse(body) as { amount: number; reference_id: string };
        const lid = `plink_${b.reference_id}`;
        amounts.set(lid, b.amount);
        res.end(JSON.stringify({ id: lid, short_url: `https://rzp.io/${lid}` }));
      });
    });
    await new Promise<void>((done) => gw.listen(0, '127.0.0.1', done));
    process.env.RAZORPAY_API_URL = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
    const g = await admin.req('PATCH', '/api/v1/billing/settings', {
      razorpay: {
        enabled: true,
        keyId: 'rzp_test_key',
        keySecret: 'rzp-secret-123',
        webhookSecret: 'hook-secret-123',
      },
    });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
  });
  afterAll(() => {
    delete process.env.RAZORPAY_API_URL;
    gw?.close();
  });

  const WAYS: [string, Buy][] = [
    ['its reseller', buy(() => as.a3)],
    ['the reseller above', buy(() => as.a2)],
    ['level 1', buy(() => as.a1)],
    ['ISP staff, cash', staff],
    ['ISP staff, complimentary', buy(() => admin, { payment: 'none' })],
    ['staff viewing as the reseller', (b) => buy(() => admin, {}, { 'x-view-as': id.a3 })(b)],
    ['the integration API', (b) => viaApi('a3')(b)],
  ];
  it.each(WAYS)('3 cheap months, then 1 day of a fast plan is 1 day, not 91: by %s', async (_who, by) => {
    const s = await cheapMonths();
    const r = await ok(by({ subscriberId: s, planId: day }));
    expect(r.newExpiresAt).toBe(tonight());
    expect(Date.now() - Date.parse(r.periodStart)).toBeLessThan(60_000);
    const after = await sub(s);
    expect(after.planId!.toHexString()).toBe(day);
    expect(after.expiresAt!.toISOString()).toBe(tonight());
  });

  it('an earlier end date reconnects the customer, whose session still has the old time limit', async () => {
    const coa = async (s: string) =>
      (
        await h.db
          .collection('outbox')
          .find({ entityId: oid(s) }, { sort: { _id: -1 } })
          .limit(1)
          .next()
      )?.coa;
    const s = await cheapMonths();
    await ok(buy(() => as.a3)({ subscriberId: s, planId: day }));
    expect(await coa(s)).toMatchObject({ action: 'disconnect', reason: 'plan_change' });
    // Days kept, the end date is later: only the speed changes, as before.
    const kept = await cheapMonths(id.a1);
    await ok(buy(() => as.a1)({ subscriberId: kept, planId: day }));
    expect(await coa(kept)).toMatchObject({ action: 'update', reason: 'plan_change' });
  });

  it('the same plan adds its days, chosen or not, also in a bulk renewal', async () => {
    const s = await cheapMonths();
    expect((await ok(buy(() => as.a3)({ subscriberId: s }))).newExpiresAt).toBe(daysOn(tonight(), 119));
    expect((await ok(buy(() => as.a3)({ subscriberId: s, planId: id.plan }))).newExpiresAt).toBe(
      daysOn(tonight(), 149),
    );
    const ids = { subscriberIds: [s] };
    const p = await ok(as.a3.req('POST', '/api/v1/recharges/bulk/preview', ids));
    expect(p.items[0].newExpiresAt).toBe(daysOn(tonight(), 179));
    await ok(
      as.a3.req(
        'POST',
        '/api/v1/recharges/bulk',
        { ...ids, previewHash: p.previewHash, previewTotalPaise: p.totalPaise },
        key(),
      ),
    );
    expect((await sub(s)).expiresAt!.toISOString()).toBe(daysOn(tonight(), 179));
  });

  it('customers of level 1 and of the ISP keep their days, whoever recharges', async () => {
    for (const [owner, by] of [
      [id.a1, buy(() => as.a1)],
      [id.a1, staff],
      [null, staff],
    ] as const) {
      const s = await cheapMonths(owner);
      const q = await quote(admin, s, day);
      expect(q).toMatchObject({ newExpiresAt: daysOn(tonight(), 90), unusedDaysEnding: 0 });
      expect((await ok(by({ subscriberId: s, planId: day }))).newExpiresAt).toBe(daysOn(tonight(), 90));
    }
  });

  it('a customer left without a plan has no days to carry into a new one', async () => {
    const s = await cheapMonths();
    await subs().updateOne({ _id: oid(s) }, { $unset: { planId: '' } });
    const r = await ok(buy(() => as.a3)({ subscriberId: s, planId: day }));
    expect(r.newExpiresAt).toBe(tonight());
    await ok(admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong plan' }));
    const back = await sub(s);
    expect(back.planId).toBeUndefined();
    expect(back.expiresAt!.toISOString()).toBe(daysOn(tonight(), 89));
  });

  it('the quote and the longest allowed date say the same as the recharge', async () => {
    const s = await cheapMonths();
    const q = await quote(as.a3, s, day, 2);
    expect(q).toMatchObject({
      newExpiresAt: daysOn(tonight(), 1),
      maxExpiresAt: daysOn(tonight(), 1),
      unusedDaysEnding: 90,
      currentPlanName: 'Basic 100',
    });
    expect(await quote(as.a3, s, id.plan)).toMatchObject({
      newExpiresAt: daysOn(tonight(), 119),
      unusedDaysEnding: 0,
    });
    const on = (d: number) => ({
      expiresOn: new Date(Date.parse(daysOn(tonight(), d)) + 5.5 * 3_600_000).toISOString().slice(0, 10),
      reason: 'by hand',
    });
    const late = await buy(() => as.a3)({ subscriberId: s, planId: day, quantity: 2, override: on(2) });
    expect(late.status).toBe(400);
    expect(late.body.error.message).toMatch(/at most/);
    const fine = await ok(buy(() => as.a3)({ subscriberId: s, planId: day, quantity: 2, override: on(0) }));
    expect(fine.newExpiresAt).toBe(tonight());
  });

  it('a refund puts back the old plan and the old date', async () => {
    const s = await cheapMonths();
    const before = (await wallet('a3')).balancePaise;
    const r = await ok(buy(() => as.a3)({ subscriberId: s, planId: day }));
    await ok(admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong plan' }));
    const back = await sub(s);
    expect(back.planId!.toHexString()).toBe(id.plan);
    expect(back.expiresAt!.toISOString()).toBe(daysOn(tonight(), 89));
    expect((await wallet('a3')).balancePaise).toBe(before);
  });

  it('two changes on one day end on the same date: only the latest is rolled back', async () => {
    const s = await cheapMonths();
    const by = buy(() => as.a3);
    const first = await ok(by({ subscriberId: s, planId: id.plan2 }));
    const second = await ok(by({ subscriberId: s, planId: id.plan }));
    const third = await ok(by({ subscriberId: s, planId: id.plan2 }));
    expect(new Set([first, second, third].map((x) => x.newExpiresAt)).size).toBe(1);
    // The permission passes down the chain, and is taken back from the bottom up.
    const chain = [id.a1, id.a2, id.a3];
    const had = new Map<string, string[]>();
    const set = (r: string, permissions: string[]) =>
      ok(admin.req('PATCH', `/api/v1/resellers/${r}`, { permissions }));
    for (const r of chain) {
      had.set(r, (await admin.req('GET', `/api/v1/resellers/${r}`)).body.permissions);
      await set(r, [...new Set([...had.get(r)!, 'wallets.refund'])]);
    }
    try {
      const list = await ok(as.a3.req('GET', `/api/v1/recharges?subscriberId=${s}`));
      const can = Object.fromEntries(
        list.items.map((x: { id: string; canRefund: boolean }) => [x.id, x.canRefund]),
      );
      expect([can[first.id], can[second.id], can[third.id]]).toEqual([false, false, true]);
      const no = await as.a3.req('POST', `/api/v1/recharges/${first.id}/refund`, { reason: 'wrong plan' });
      expect(no.status).toBe(409);
    } finally {
      for (const r of chain.toReversed()) await set(r, had.get(r)!);
    }
    // ISP staff can refund an older one, which leaves the plan and date of the latest.
    await ok(admin.req('POST', `/api/v1/recharges/${first.id}/refund`, { reason: 'wrong plan' }));
    const now = await sub(s);
    expect(now.planId!.toHexString()).toBe(id.plan2);
    expect(now.expiresAt!.toISOString()).toBe(third.newExpiresAt);
  });

  describe('refunds in another order than the recharges', () => {
    const undo = (r: Record<string, any>) =>
      ok(admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong plan' }));
    const at = async (s: string) => {
      const d = await sub(s);
      return [d.planId?.toHexString(), d.expiresAt!.toISOString()];
    };
    const by = buy(() => as.a3);

    it('the older one first, then the newer: neither its days nor its plan come back', async () => {
      const s = await cheapMonths();
      const before = (await wallet('a3')).balancePaise;
      const first = await ok(by({ subscriberId: s, planId: id.plan2 }));
      const second = await ok(by({ subscriberId: s, planId: day }));
      await undo(first);
      expect(await at(s)).toEqual([day, tonight()]);
      await undo(second);
      expect(await at(s)).toEqual([id.plan, daysOn(tonight(), 89)]);
      expect((await wallet('a3')).balancePaise).toBe(before);
    });

    it('the same for days that were added (customers of the ISP)', async () => {
      const s = await cheapMonths(null);
      const first = await ok(staff({ subscriberId: s }));
      const second = await ok(staff({ subscriberId: s, planId: day }));
      await undo(first);
      await undo(second);
      expect(await at(s)).toEqual([id.plan, daysOn(tonight(), 89)]);
    });

    it('the middle one of three first, then the newest: the first stays as it was', async () => {
      const s = await cheapMonths();
      const first = await ok(by({ subscriberId: s }));
      const second = await ok(by({ subscriberId: s, planId: id.plan2 }));
      const third = await ok(by({ subscriberId: s, planId: day }));
      await undo(second);
      await undo(third);
      expect(await at(s)).toEqual([id.plan, daysOn(tonight(), 119)]);
      await undo(first);
      expect(await at(s)).toEqual([id.plan, daysOn(tonight(), 89)]);
    });

    it('one that was already rolled back in between does not hide the older one', async () => {
      const s = await cheapMonths();
      const first = await ok(by({ subscriberId: s }));
      await undo(await ok(by({ subscriberId: s, planId: id.plan2 })));
      const last = await ok(by({ subscriberId: s, planId: day }));
      await undo(first);
      await undo(last);
      expect(await at(s)).toEqual([id.plan, daysOn(tonight(), 89)]);
    });
  });

  describe('paid online', () => {
    const portal = async (username: string) => {
      const c = new Client(h);
      expect(
        (await c.req('POST', '/api/v1/portal/auth/login', { login: username, password: 'pp-days-test-9' }))
          .status,
      ).toBe(200);
      return c;
    };
    const paid = (p: Reply['body']) => {
      const raw = JSON.stringify({
        event: 'payment_link.paid',
        payload: {
          payment_link: { entity: { id: `plink_${p.id}`, reference_id: p.id } },
          payment: { entity: { id: `pay_${p.id}`, amount: p.amountPaise, method: 'upi' } },
        },
      });
      return h.app.inject({
        method: 'POST',
        url: `/api/v1/webhooks/razorpay/${tenant.toHexString()}`,
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': createHmac('sha256', 'hook-secret-123').update(raw).digest('hex'),
        },
        payload: raw,
      });
    };
    const online = (s: string) =>
      h.db
        .collection<RechargeDoc>('recharges')
        .find({ subscriberId: oid(s), channel: 'online' })
        .toArray();

    it('the portal says how many days end, and a payment for another plan starts it today', async () => {
      const s = await cheapMonths(id.a3, { pppoePassword: 'pp-days-test-9' });
      const c = await portal((await sub(s)).username!);
      expect((await ok(c.req('GET', '/api/v1/portal/me'))).unusedDaysEnding).toBe(90);
      const p = await ok(c.req('POST', '/api/v1/portal/pay', { planId: day }));
      expect((await paid(p)).statusCode).toBe(200);
      expect((await sub(s)).expiresAt!.toISOString()).toBe(tonight());
      const mine = await cheapMonths(id.a1, { pppoePassword: 'pp-days-test-9' });
      const d = await portal((await sub(mine)).username!);
      expect((await ok(d.req('GET', '/api/v1/portal/me'))).unusedDaysEnding).toBe(0);
    });

    it('a link opened before the plan changed follows the rule when it is paid, once', async () => {
      const s = await cheapMonths();
      const link = await ok(
        as.a3.req('POST', '/api/v1/payments/link', {
          subscriberId: s,
          gateway: 'razorpay',
          planId: id.plan,
        }),
      );
      // The link was for the plan the customer had; by the time it is paid that is another plan.
      await ok(buy(() => as.a3)({ subscriberId: s, planId: id.plan2 }));
      const replies = await Promise.all([paid(link), paid(link)]);
      replies.push(await paid(link));
      expect(replies.some((r) => r.statusCode === 200)).toBe(true);
      expect(await online(s)).toHaveLength(1);
      const after = await sub(s);
      expect(after.planId!.toHexString()).toBe(id.plan);
      expect(after.expiresAt!.toISOString()).toBe(daysOn(tonight(), 29));
    });
  });
});
