import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reconcileWallets, type WalletDoc, type WalletTxnDoc } from '@isp/db-mongo';
import {
  roleId,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

let h: Harness;
let tenant: ObjectId;
let admin: Client;
let l1User: Client;
let l2User: Client;
let l1: string;
let l2: string;
let keyN = 0;
const key = () => ({ 'idempotency-key': `zero-key-${Date.now()}-${keyN++}` });

/** What the L2 wallet pays and what its customer pays, per case. */
const CASES = {
  costZero: { cost: 0, price: 10_000 },
  priceZero: { cost: 10_000, price: 0 },
  bothZero: { cost: 0, price: 0 },
  priceZeroCost500: { cost: 50_000, price: 0 },
};
type Case = keyof typeof CASES;
const plans = {} as Record<Case, string>;

const wallet = async () =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: new ObjectId(l2) }))!;
const entries = (rechargeId: string) =>
  h.db
    .collection<WalletTxnDoc>('wallet_txns')
    .find({ referenceId: new ObjectId(rechargeId) }, { sort: { _id: 1 } })
    .toArray();

async function customer(username: string, planId: string) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username,
    name: `Cust ${username}`,
    phone: '9876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    resellerId: l2,
    planId,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

async function sell(c: Case, username: string) {
  const subscriberId = await customer(username, plans[c]);
  const r = await l2User.req('POST', '/api/v1/recharges', { subscriberId }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; amountPaise: number; customerPricePaise: number };
}

const resellerUser = async (email: string, resellerId: string) => {
  const u = await seedUser(h, {
    tenantId: tenant,
    email,
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db
    .collection('users')
    .updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(resellerId) } });
  return signIn(h, u);
};

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'alpha', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@z.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  l1 = (await admin.req('POST', '/api/v1/resellers', { name: 'L1', ownerName: 'A' })).body.id;
  l2 = (await admin.req('POST', '/api/v1/resellers', { parentId: l1, name: 'L2', ownerName: 'B' })).body.id;
  l1User = await resellerUser('l1@z.in', l1);
  l2User = await resellerUser('l2@z.in', l2);
  for (const c of Object.keys(CASES) as Case[]) {
    const p = await admin.req('POST', '/api/v1/plans', {
      name: `Plan ${c}`,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
      validityDays: 30,
      pricePaise: 10_000,
      billingTypes: ['prepaid'],
    });
    expect(p.status).toBe(201);
    plans[c] = p.body.id;
  }
  await selectPlans(h.db, [l1, l2]);
  for (const [c, v] of Object.entries(CASES) as [Case, (typeof CASES)[Case]][]) {
    const cost = await l1User.req('PUT', `/api/v1/resellers/${l2}/rates`, {
      rates: [{ planId: plans[c], walletPricePaise: v.cost }],
    });
    expect(cost.status, JSON.stringify(cost.body)).toBe(200);
    const price = await l2User.req('PUT', `/api/v1/resellers/${l2}/rates`, {
      rates: [{ planId: plans[c], customerPricePaise: v.price }],
    });
    expect(price.status, JSON.stringify(price.body)).toBe(200);
  }
  const to = (await wallet())._id.toHexString();
  const l1w = await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: new ObjectId(l1) });
  await admin.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: l1w!._id.toHexString(), amountPaise: 1_000_000 },
    key(),
  );
  const t = await l1User.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: to, amountPaise: 500_000 },
    key(),
  );
  expect(t.status).toBe(200);
});
afterAll(async () => {
  await h?.close();
});

describe('₹0 cost and ₹0 price sales', () => {
  it.each(Object.keys(CASES) as Case[])(
    '%s: ledger entry, wallet stays open, reversed exactly once',
    async (c) => {
      const { cost, price } = CASES[c];
      const before = (await wallet()).balancePaise;
      const r = await sell(c, `z-${c.toLowerCase()}`);
      expect(r).toMatchObject({ amountPaise: cost, customerPricePaise: price });
      expect(await entries(r.id)).toMatchObject([
        { type: 'RECHARGE', direction: 'debit', amountPaise: cost },
      ]);
      expect((await wallet()).balancePaise).toBe(before - cost);
      expect((await reconcileWallets(h.db)).mismatches).toBe(0);

      const refund = () =>
        admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong customer' });
      const both = await Promise.all([refund(), refund()]);
      expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
      expect((await refund()).status).toBe(409);
      expect(await entries(r.id)).toMatchObject([
        { type: 'RECHARGE', amountPaise: cost },
        { type: 'REFUND', direction: 'credit', amountPaise: cost },
      ]);
      expect((await wallet()).balancePaise).toBe(before);
      expect((await reconcileWallets(h.db)).mismatches).toBe(0);
      expect((await wallet()).frozen).toBe(false);
    },
  );

  it('staff cash sale and bulk cash renewal at ₹0 record no payment', async () => {
    const one = await customer('z-cash', plans.bothZero);
    const r = await admin.req('POST', '/api/v1/recharges', { subscriberId: one, payment: 'cash' }, key());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const plan = await admin.req('POST', '/api/v1/plans', {
      name: 'Free',
      downloadKbps: 1000,
      uploadKbps: 1000,
      validityDays: 30,
      pricePaise: 0,
      billingTypes: ['prepaid'],
    });
    await selectPlans(h.db, [l1, l2]);
    const two = await customer('z-bulk', plan.body.id);
    const body = { subscriberIds: [two], payment: 'cash' };
    const preview = await admin.req('POST', '/api/v1/recharges/bulk/preview', body);
    const b = await admin.req(
      'POST',
      '/api/v1/recharges/bulk',
      { ...body, previewTotalPaise: preview.body.totalPaise, previewHash: preview.body.previewHash },
      key(),
    );
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.renewed).toBe(1);
    const ids = [new ObjectId(one), new ObjectId(two)];
    expect(await h.db.collection('payments').countDocuments({ subscriberId: { $in: ids } })).toBe(0);
  });

  it('a positive price that rounds to ₹0 is never a cash sale without a payment', async () => {
    const plan = await admin.req('POST', '/api/v1/plans', {
      name: 'One paisa',
      downloadKbps: 1000,
      uploadKbps: 1000,
      validityDays: 30,
      pricePaise: 1,
      billingTypes: ['prepaid'],
    });
    expect(plan.status).toBe(201);
    await selectPlans(h.db, [l1, l2]);
    const one = await customer('z-paisa', plan.body.id);
    const two = await customer('z-paisa-bulk', plan.body.id);
    await admin.req('POST', '/api/v1/recharges', { subscriberId: one, payment: 'cash' }, key());
    const body = { subscriberIds: [two], payment: 'cash' };
    const preview = await admin.req('POST', '/api/v1/recharges/bulk/preview', body);
    expect(preview.status).toBe(200);
    await admin.req(
      'POST',
      '/api/v1/recharges/bulk',
      { ...body, previewTotalPaise: preview.body.totalPaise, previewHash: preview.body.previewHash },
      key(),
    );
    for (const id of [one, two]) {
      const of = { subscriberId: new ObjectId(id) };
      expect(await h.db.collection('payments').countDocuments(of)).toBe(
        await h.db.collection('recharges').countDocuments(of),
      );
    }
  });

  it('no online payment link is opened for a price of ₹0', async () => {
    const subscriberId = await customer('z-link', plans.priceZeroCost500);
    const r = await admin.req('POST', '/api/v1/payments/link', {
      subscriberId,
      planId: plans.priceZeroCost500,
      gateway: 'razorpay',
    });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain('₹0');
    expect(
      await h.db.collection('payments').countDocuments({ subscriberId: new ObjectId(subscriberId) }),
    ).toBe(0);
  });

  it('an older ₹0 sale with no ledger entry stays open, also after its reversal', async () => {
    const r = await sell('bothZero', 'z-old');
    await h.db.collection('wallet_txns').deleteMany({ referenceId: new ObjectId(r.id) });
    await h.db
      .collection('recharges')
      .updateOne({ _id: new ObjectId(r.id) }, { $set: { walletTxnId: null } });
    expect((await reconcileWallets(h.db)).mismatches).toBe(0);
    const back = await admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong customer' });
    expect(back.status).toBe(200);
    expect(await entries(r.id)).toEqual([]);
    expect((await reconcileWallets(h.db)).mismatches).toBe(0);
  });

  it('a frozen wallet can still make a ₹0 cost sale but no paid one', async () => {
    const w = await wallet();
    await h.db.collection<WalletDoc>('wallets').updateOne({ _id: w._id }, { $set: { frozen: true } });
    await sell('costZero', 'z-frozen');
    const paid = await customer('z-frozen-paid', plans.priceZero);
    const r = await l2User.req('POST', '/api/v1/recharges', { subscriberId: paid }, key());
    expect(r.body.error.code).toBe('WALLET_FROZEN');
    await h.db.collection<WalletDoc>('wallets').updateOne({ _id: w._id }, { $set: { frozen: false } });
  });

  it('a lost ₹0 entry and a wrong balance still freeze the wallet', async () => {
    const r = await sell('costZero', 'z-lost');
    expect((await reconcileWallets(h.db)).mismatches).toBe(0);
    const [txn] = await entries(r.id);
    await h.db.collection('wallet_txns').deleteOne({ _id: txn!._id });
    expect((await reconcileWallets(h.db)).mismatches).toBe(1);
    expect((await wallet()).frozen).toBe(true);

    await h.db.collection('wallet_txns').insertOne(txn!);
    const w = await wallet();
    await h.db
      .collection<WalletDoc>('wallets')
      .updateOne({ _id: w._id }, { $set: { frozen: false }, $inc: { balancePaise: 999 } });
    expect((await reconcileWallets(h.db)).mismatches).toBe(1);
    expect((await wallet()).frozen).toBe(true);
    await h.db
      .collection<WalletDoc>('wallets')
      .updateOne({ _id: w._id }, { $set: { frozen: false }, $inc: { balancePaise: -999 } });
  });

  it.each([
    ['a balance that never occurred', 'RECHARGE', { balanceBeforePaise: 123, balanceAfterPaise: 123 }],
    ['the recharge on another wallet', 'RECHARGE', 'other wallet'],
    ['the refund on another wallet', 'REFUND', 'other wallet'],
    ['the recharge recorded as a credit', 'RECHARGE', { direction: 'credit' }],
    ['the refund recorded as a debit', 'REFUND', { direction: 'debit' }],
  ] as const)('the check freezes a ₹0 entry with %s', async (name, type, change) => {
    const all = h.db.collection<WalletDoc>('wallets');
    await all.updateMany({}, { $set: { frozen: false } });
    const w = await wallet();
    // The level-1 wallet has no entries of its own, so balance 0 keeps its chain valid.
    const other = (await all.findOne({ ownerId: new ObjectId(l1) }))!;
    const r = await sell('costZero', `z-bad-${name.replaceAll(' ', '-')}`);
    const back = await admin.req('POST', `/api/v1/recharges/${r.id}/refund`, { reason: 'wrong customer' });
    expect(back.status).toBe(200);
    expect((await reconcileWallets(h.db)).mismatches).toBe(0);

    const txns = h.db.collection<WalletTxnDoc>('wallet_txns');
    const txn = (await entries(r.id)).find((t) => t.type === type)!;
    await txns.updateOne(
      { _id: txn._id },
      {
        $set:
          change === 'other wallet'
            ? { walletId: other._id, balanceBeforePaise: 0, balanceAfterPaise: 0 }
            : change,
      },
    );
    await reconcileWallets(h.db);
    expect((await wallet()).frozen).toBe(true);
    if (change === 'other wallet') expect((await all.findOne({ _id: other._id }))!.frozen).toBe(true);

    await txns.replaceOne({ _id: txn._id }, txn);
    await all.updateMany({ _id: { $in: [w._id, other._id] } }, { $set: { frozen: false } });
  });
});
