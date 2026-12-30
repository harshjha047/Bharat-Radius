import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SubscriberDoc, WalletDoc } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
import {
  HOST,
  roleId,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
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
