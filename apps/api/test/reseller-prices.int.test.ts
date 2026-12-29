import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  settlePayment,
  type InvoiceDoc,
  type PaymentDoc,
  type ResellerDoc,
  type ResellerRateDoc,
  type WalletDoc,
} from '@isp/db-mongo';
import { L1_ONLY_PERMISSIONS, RESELLER_PERMISSIONS, type Permission } from '@isp/shared';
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

// Resellers sell assigned plans at their own customer price, and nobody below level 1 sells below its own cost.
const RS = 100;
const gross = (paise: number) => Math.round((paise * 118) / 100 / RS) * RS;

let h: Harness;
let tenant: ObjectId;
let admin: Client;
let gateway: Server;
const who = {} as Record<'l1' | 'l2' | 'l3' | 'other', Client>;
const id = {} as Record<'l1' | 'l2' | 'l3' | 'other' | 'plan' | 'second', string>;
let n = 0;
const key = () => ({ 'idempotency-key': `prices-test-${Date.now()}-${n++}` });
const oid = (s: string) => new ObjectId(s);
const ratesUrl = (r: string) => `/api/v1/resellers/${r}/rates`;

interface Rate {
  planId: string;
  walletPricePaise: number;
  customerPricePaise: number;
  yourCostPaise: number | null;
  active: boolean;
}
const put = (by: Client, r: string, body: object) => by.req('PUT', ratesUrl(r), body);
const wallet$ = (by: Client, r: string, rupees: number, planId = id.plan) =>
  put(by, r, { rates: [{ planId, walletPricePaise: Math.round(rupees * RS) }] });
const ownPrice = (by: Client, r: string, rupees: number, planId = id.plan) =>
  put(by, r, { rates: [{ planId, customerPricePaise: rupees * RS }] });
const rateOf = async (by: Client, r: string, planId = id.plan) =>
  ((await by.req('GET', ratesUrl(r))).body.items as Rate[]).find((x) => x.planId === planId)!;
const row = (r: string, planId = id.plan) =>
  h.db.collection<ResellerRateDoc>('reseller_rates').findOne({ buyerId: oid(r), planId: oid(planId) });
const setRow = (r: string, set: Partial<ResellerRateDoc>, planId = id.plan) =>
  h.db
    .collection<ResellerRateDoc>('reseller_rates')
    .updateOne({ buyerId: oid(r), planId: oid(planId) }, { $set: set });
const reseller = (r: string) => h.db.collection<ResellerDoc>('resellers').findOne({ _id: oid(r) });
const wallet = async (r: string) =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(r) }))!;
const ok = (r: { status: number; body: unknown }, status = 200) =>
  expect(r.status, JSON.stringify(r.body)).toBe(status);
const allow = async (r: string, permissions: readonly Permission[]) =>
  ok(await admin.req('PATCH', `/api/v1/resellers/${r}`, { permissions }));
const FULL = RESELLER_PERMISSIONS.filter(
  (p) => !L1_ONLY_PERMISSIONS.includes(p) && p !== 'wallets.refund' && p !== 'subscribers.cancel_plan',
);

async function customer(owner: string) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username: `prices${n++}`,
    name: 'Test Customer',
    phone: '9876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.plan,
    resellerId: owner,
  });
  ok(r, 201);
  return r.body.id as string;
}
const invoiceOf = async (rechargeId: string) =>
  (await h.db.collection<InvoiceDoc>('invoices').findOne({ rechargeId: oid(rechargeId) }))!;
const taxable = (i: InvoiceDoc) => i.lines.reduce((a, l) => a + l.taxablePaise, 0);

beforeAll(async () => {
  gateway = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      const ref = (JSON.parse(body || '{}') as { reference_id?: string }).reference_id ?? 'x';
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: `plink_${ref}`, short_url: `https://pay.test/${ref}` }));
    });
  });
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  process.env.RAZORPAY_API_URL = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

  h = await startHarness();
  tenant = await seedTenant(h.db, 'prices', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@prices.test',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  ok(
    await admin.req('PATCH', '/api/v1/billing/settings', {
      razorpay: {
        enabled: true,
        keyId: 'rzp_test_key',
        keySecret: 'test-value',
        webhookSecret: 'test-value',
      },
    }),
  );
  const plan = async (name: string) => {
    const r = await admin.req('POST', '/api/v1/plans', {
      name,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
      validityDays: 30,
      pricePaise: 100 * RS,
    });
    ok(r, 201);
    return r.body.id as string;
  };
  id.plan = await plan('Basic 100');
  id.second = await plan('Second 100');
  const mk = async (k: keyof typeof who, parentId?: string) => {
    const r = await admin.req('POST', '/api/v1/resellers', {
      name: `Reseller ${k}`,
      ownerName: 'Owner',
      ...(parentId ? { parentId } : {}),
    });
    ok(r, 201);
    id[k] = r.body.id;
    const u = await seedUser(h, {
      tenantId: tenant,
      email: `${k}@prices.test`,
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: oid(id[k]) } });
    who[k] = await signIn(h, u);
  };
  await mk('l1');
  await mk('l2', id.l1);
  await mk('l3', id.l2);
  await mk('other');
  await selectPlans(h.db, [id.l1, id.l2, id.l3, id.other], ['Basic 100']);
  for (const [from, to] of [
    ['l1', 'l2'],
    ['l2', 'l3'],
  ] as const)
    ok(
      await who[from].req(
        'POST',
        '/api/v1/wallets/transfer',
        {
          toWalletId: (await wallet(id[to]))._id.toHexString(),
          amountPaise: (to === 'l2' ? 9000 : 3000) * RS,
        },
        key(),
      ),
    );
  // MRP 100. Level 1 pays 50, level 2 pays 70, level 3 pays 80; customers pay 110, 120 and 130.
  ok(await wallet$(admin, id.l1, 50));
  ok(await wallet$(who.l1, id.l2, 70));
  ok(await wallet$(who.l2, id.l3, 80));
  ok(await ownPrice(who.l1, id.l1, 110));
  ok(await ownPrice(who.l2, id.l2, 120));
  ok(await ownPrice(who.l3, id.l3, 130));
});
afterAll(async () => {
  await h?.close();
  gateway?.close();
});

describe('each level pays its own wallet price and sells at its own customer price', () => {
  it.each([
    ['l1', 50, 0, 110],
    ['l2', 70, 70, 120],
    ['l3', 80, 80, 130],
  ] as const)('%s: recorded %i, debited %i, invoiced %i', async (k, pays, debited, sells) => {
    const c = await customer(id[k]);
    const before = (await wallet(id[k])).balancePaise;
    const q = await who[k].req('GET', `/api/v1/recharges/quote?subscriberId=${c}`);
    expect(q.body).toMatchObject({ walletPricePaise: pays * RS, customerPricePaise: sells * RS });
    const r = await who[k].req('POST', '/api/v1/recharges', { subscriberId: c }, key());
    ok(r);
    expect(r.body).toMatchObject({ amountPaise: pays * RS, customerPricePaise: sells * RS });
    expect((await wallet(id[k])).balancePaise).toBe(before - debited * RS);
    const inv = await invoiceOf(r.body.id);
    expect(taxable(inv)).toBe(sells * RS);
    expect(inv.totalPaise).toBe(gross(sells * RS));
  });

  it('bulk renewal uses the same two prices', async () => {
    const b = { subscriberIds: [await customer(id.l3)] };
    const p = await who.l3.req('POST', '/api/v1/recharges/bulk/preview', b);
    expect(p.body.items[0]).toMatchObject({ walletPricePaise: 80 * RS, customerPricePaise: 130 * RS });
    const r = await who.l3.req(
      'POST',
      '/api/v1/recharges/bulk',
      { ...b, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash },
      key(),
    );
    ok(r);
    const rc = (await h.db.collection('recharges').findOne({ subscriberId: oid(b.subscriberIds[0]!) }))!;
    expect(rc).toMatchObject({ amountPaise: 80 * RS, customerPricePaise: 130 * RS });
    expect(taxable(await invoiceOf(String(rc._id)))).toBe(130 * RS);
  });

  it('an online payment asks for the customer price with GST and debits the wallet price', async () => {
    const c = await customer(id.l3);
    const link = await admin.req(
      'POST',
      '/api/v1/payments/link',
      { subscriberId: c, gateway: 'razorpay', planId: id.plan },
      key(),
    );
    ok(link);
    const p = (await h.db.collection<PaymentDoc>('payments').findOne({ subscriberId: oid(c) }))!;
    expect(p.amountPaise).toBe(gross(130 * RS));
    const before = (await wallet(id.l3)).balancePaise;
    const s = await settlePayment(h.client, h.db, {
      paymentId: p._id,
      gatewayPaymentId: 'pay_test_1',
      amountPaise: p.amountPaise,
      event: 'test',
    });
    expect(s.settled).toBe(true);
    expect((await wallet(id.l3)).balancePaise).toBe(before + p.amountPaise - 80 * RS);
    expect(taxable(await invoiceOf(s.payment!.rechargeId!.toHexString()))).toBe(130 * RS);
  });
});

describe('own customer price: Manage sub-resellers or Price override', () => {
  const without = (...no: Permission[]) => FULL.filter((p) => !no.includes(p));
  afterAll(() => allow(id.l3, FULL));

  it.each([
    ['only Manage sub-resellers', ['recharges.override'], 131],
    ['only Price override', ['resellers.write'], 132],
  ] as const)('%s: may set it', async (_, no, price) => {
    await allow(id.l3, without(...no));
    expect((await who.l3.req('GET', ratesUrl(id.l3))).body.canSetCustomerPrices).toBe(true);
    ok(await ownPrice(who.l3, id.l3, price));
    expect((await rateOf(who.l3, id.l3)).customerPricePaise).toBe(price * RS);
  });

  it('neither: refused, and nothing changes', async () => {
    await allow(id.l3, without('resellers.write', 'recharges.override'));
    const before = await row(id.l3);
    expect((await who.l3.req('GET', ratesUrl(id.l3))).body.canSetCustomerPrices).toBe(false);
    ok(await ownPrice(who.l3, id.l3, 140), 403);
    expect(await row(id.l3)).toEqual(before);
  });

  it('Price override alone gives nothing over a sub-reseller', async () => {
    const all = (await reseller(id.l2))!.permissions;
    await allow(id.l2, without('resellers.write'));
    ok(await wallet$(who.l2, id.l3, 90), 403);
    ok(await ownPrice(who.l2, id.l3, 90), 403);
    ok(await put(who.l2, id.l3, { model: { walletModel: 'revenue_share', sharePercent: 90 } }), 403);
    ok(await put(who.l2, id.l3, { rates: [{ planId: id.second }] }), 403);
    expect(await row(id.l3, id.second)).toBeNull();
    await h.db
      .collection<ResellerDoc>('resellers')
      .updateOne({ _id: oid(id.l2) }, { $set: { permissions: all! } });
  });

  it('ISP staff still need Manage sub-resellers', async () => {
    const role = await admin.req('POST', '/api/v1/roles', {
      name: 'Override only',
      scope: 'tenant',
      permissions: ['resellers.read', 'plans.read', 'recharges.override'],
    });
    ok(role, 201);
    const staff = await signIn(
      h,
      await seedUser(h, { tenantId: tenant, email: 'desk@prices.test', roles: [oid(role.body.id)] }),
    );
    expect((await staff.req('GET', ratesUrl(id.l3))).body.canSetCustomerPrices).toBe(false);
    ok(await ownPrice(staff, id.l3, 99), 403);
  });

  it('the app API follows the same rule', async () => {
    const { key: apiKey } = await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Partner app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const send = (price: number) =>
      h.app.inject({
        method: 'PUT',
        url: `/api/v1/integrations/reseller/resellers/${id.l3}/rates`,
        headers: {
          host: HOST,
          authorization: `Bearer ${apiKey}`,
          'x-reseller-id': id.l3,
          'x-actor-id': 'agent-1',
          'x-actor-name': 'Agent',
        },
        payload: { rates: [{ planId: id.plan, customerPricePaise: price * RS }] },
      });
    await allow(id.l3, without('resellers.write'));
    const yes = await send(133);
    expect(yes.statusCode, yes.body).toBe(200);
    await allow(id.l3, without('resellers.write', 'recharges.override'));
    expect((await send(134)).statusCode).toBe(403);
    expect((await row(id.l3))!.customerPricePaise).toBe(133 * RS);
  });

  it('own wallet price and Assigned stay refused', async () => {
    await allow(id.l3, FULL);
    ok(await wallet$(who.l3, id.l3, 1), 403);
    ok(await put(who.l3, id.l3, { rates: [{ planId: id.plan, active: false }] }), 403);
    expect(await row(id.l3)).toMatchObject({ walletPricePaise: 80 * RS, active: true });
  });

  it('another branch is refused', async () => {
    ok(await who.other.req('GET', ratesUrl(id.l3)), 404);
    ok(await ownPrice(who.other, id.l3, 1), 404);
    ok(await wallet$(who.other, id.l3, 200), 404);
  });
});

describe('below level 1 a direct child never pays less than its parent', () => {
  // Level 2 pays 70.
  it('wallet price: below is refused with the parent’s own cost, equal and above are saved', async () => {
    const before = await row(id.l3);
    const low = await wallet$(who.l2, id.l3, 69.99);
    ok(low, 400);
    expect(low.body.error.message).toBe(
      'Basic 100 costs you ₹70.00, so this reseller cannot pay ₹69.99 for it',
    );
    expect(await row(id.l3)).toEqual(before);
    ok(await wallet$(who.l2, id.l3, 70));
    ok(await wallet$(who.l2, id.l3, 80));
  });

  it('one low price refuses the whole save', async () => {
    const before = await row(id.l3);
    const r = await put(who.l2, id.l3, {
      model: { walletModel: 'revenue_share', sharePercent: 95 },
      rates: [
        { planId: id.plan, walletPricePaise: 90 * RS },
        { planId: id.second, active: true },
      ],
    });
    ok(r, 400);
    expect(await row(id.l3)).toEqual(before);
    expect((await reseller(id.l3))!.walletModel ?? 'prepaid').toBe('prepaid');
  });

  it('revenue share: below is refused, equal and above are saved', async () => {
    const share = (pct: number) =>
      put(who.l2, id.l3, { model: { walletModel: 'revenue_share', sharePercent: pct } });
    const low = await share(69.99);
    ok(low, 400);
    expect(low.body.error.message).toBe(
      'Basic 100 costs you ₹70.00, so this reseller cannot pay ₹69.99 for it',
    );
    expect((await reseller(id.l3))!.walletModel ?? 'prepaid').toBe('prepaid');
    ok(await share(70));
    ok(await share(75));
    // Back to prepaid is checked against the stored wallet price.
    await setRow(id.l3, { walletPricePaise: 60 * RS });
    ok(await put(who.l2, id.l3, { model: { walletModel: 'prepaid' } }), 400);
    await setRow(id.l3, { walletPricePaise: 80 * RS });
    ok(await put(who.l2, id.l3, { model: { walletModel: 'prepaid' } }));
  });

  it('a parent on revenue share: its cost is its share of the plan price', async () => {
    ok(await put(who.l1, id.l2, { model: { walletModel: 'revenue_share', sharePercent: 85 } }));
    const low = await wallet$(who.l2, id.l3, 84);
    ok(low, 400);
    expect(low.body.error.message).toContain('costs you ₹85.00');
    ok(await wallet$(who.l2, id.l3, 85));
    ok(await put(who.l1, id.l2, { model: { walletModel: 'prepaid' } }));
    ok(await wallet$(who.l2, id.l3, 80));
  });

  it('assigning a plan without a price is refused when the plan price is below the parent’s cost', async () => {
    ok(await put(admin, id.l1, { rates: [{ planId: id.second, active: true }] }));
    ok(
      await put(who.l1, id.l2, { rates: [{ planId: id.second, active: true, walletPricePaise: 150 * RS }] }),
    );
    ok(await put(who.l2, id.l3, { rates: [{ planId: id.second, active: true }] }), 400);
    expect(await row(id.l3, id.second)).toBeNull();
    ok(
      await put(who.l2, id.l3, { rates: [{ planId: id.second, active: true, walletPricePaise: 150 * RS }] }),
    );
  });

  it('level 1 and ISP staff stay free to set any price', async () => {
    ok(await wallet$(who.l1, id.l2, 10));
    ok(await wallet$(who.l1, id.l2, 70));
    ok(await wallet$(admin, id.l3, 5));
    ok(await put(admin, id.l3, { model: { walletModel: 'revenue_share', sharePercent: 1 } }));
    ok(await put(admin, id.l3, { model: { walletModel: 'prepaid' } }));
  });
});

describe('prices that are already below the parent’s cost', () => {
  it('are kept, shown with the parent’s cost, and block nothing else', async () => {
    await setRow(id.l3, { walletPricePaise: 5 * RS });
    expect(await rateOf(who.l2, id.l3)).toMatchObject({ walletPricePaise: 5 * RS, yourCostPaise: 70 * RS });
    // Another plan, or taking this one away, still saves.
    ok(await wallet$(who.l2, id.l3, 160, id.second));
    ok(await put(who.l2, id.l3, { rates: [{ planId: id.plan, active: false }] }));
    expect((await row(id.l3))!.walletPricePaise).toBe(5 * RS);
    ok(await put(who.l2, id.l3, { rates: [{ planId: id.plan, active: true }] }), 400);
    await setRow(id.l3, { active: true });
    const c = await customer(id.l3);
    const r = await who.l3.req('POST', '/api/v1/recharges', { subscriberId: c }, key());
    expect(r.body.amountPaise).toBe(5 * RS);
    await setRow(id.l3, { walletPricePaise: 80 * RS });
  });

  it('the cost is only for the parent itself, below level 1', async () => {
    expect((await rateOf(who.l3, id.l3)).yourCostPaise).toBeNull();
    expect((await rateOf(who.l1, id.l3)).yourCostPaise).toBeNull();
    expect((await rateOf(who.l1, id.l2)).yourCostPaise).toBeNull();
    expect((await rateOf(admin, id.l3)).yourCostPaise).toBeNull();
  });
});

describe('plans list', () => {
  type P = { id: string; youPayPaise: number | null; customerPricePaise: number | null };
  const listed = async (by: Client, planId = id.plan) =>
    ((await by.req('GET', '/api/v1/plans?limit=100')).body.items as P[]).find((p) => p.id === planId)!;

  it('a reseller sees what it pays and its own customer price; staff see neither', async () => {
    ok(await ownPrice(who.l3, id.l3, 130));
    expect(await listed(who.l1)).toMatchObject({ youPayPaise: 50 * RS, customerPricePaise: 110 * RS });
    expect(await listed(who.l2)).toMatchObject({ youPayPaise: 70 * RS, customerPricePaise: 120 * RS });
    expect(await listed(who.l3)).toMatchObject({ youPayPaise: 80 * RS, customerPricePaise: 130 * RS });
    expect(await listed(who.other)).toMatchObject({ youPayPaise: 100 * RS, customerPricePaise: 100 * RS });
    expect(await listed(admin)).toMatchObject({ youPayPaise: null, customerPricePaise: null });
    expect((await who.l3.req('GET', `/api/v1/plans/${id.plan}`)).body).toMatchObject({
      youPayPaise: 80 * RS,
      customerPricePaise: 130 * RS,
    });
  });

  it('revenue share shows the share; a reseller’s own plan costs it nothing', async () => {
    ok(await put(who.l1, id.l2, { model: { walletModel: 'revenue_share', sharePercent: 40 } }));
    expect((await listed(who.l2)).youPayPaise).toBe(40 * RS);
    ok(await put(who.l1, id.l2, { model: { walletModel: 'prepaid' } }));
    await allow(id.l1, [...FULL, 'plans.write']);
    const own = await who.l1.req('POST', '/api/v1/plans', {
      name: 'Own 100',
      downloadKbps: 20_000,
      uploadKbps: 10_000,
      pricePaise: 90 * RS,
    });
    ok(own, 201);
    expect(own.body).toMatchObject({ youPayPaise: 0, customerPricePaise: 90 * RS });
    expect(await listed(who.l1, own.body.id)).toMatchObject({ youPayPaise: 0, customerPricePaise: 90 * RS });
  });

  it('takes the same number of queries for 2 plans and for 22', async () => {
    const queries = async () => {
      await h.db.command({ profile: 0 });
      await h.db.dropCollection('system.profile').catch(() => undefined);
      await h.db.command({ profile: 2 });
      const items = (await who.l3.req('GET', '/api/v1/plans?limit=100')).body.items as P[];
      await h.db.command({ profile: 0 });
      const count = await h.db.collection('system.profile').countDocuments({
        op: { $in: ['query', 'command', 'getmore'] },
        'command.profile': { $exists: false },
      });
      return { items: items.length, count };
    };
    const few = await queries();
    const base = (await h.db.collection('plans').findOne({ _id: oid(id.plan) }))!;
    const more = Array.from({ length: 20 }, (_, i) => ({ ...base, _id: new ObjectId(), name: `More ${i}` }));
    await h.db.collection('plans').insertMany(more);
    await selectPlans(
      h.db,
      [id.l1, id.l2, id.l3],
      more.map((p) => p._id),
    );
    const many = await queries();
    expect(many.items).toBe(few.items + 20);
    expect(few.count).toBeGreaterThan(0);
    expect(many.count).toBe(few.count);
  });
});
