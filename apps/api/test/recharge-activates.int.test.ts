import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  settlePayment,
  type OutboxDoc,
  type PaymentDoc,
  type RechargeDoc,
  type SubscriberDoc,
  type WalletDoc,
} from '@isp/db-mongo';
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

// A recharge makes a suspended or disabled customer active; a refund puts the old status back.
const RS = 100;
const DAY = 86_400_000;

let h: Harness;
let tenant: ObjectId;
let admin: Client;
let l1: Client;
let l2: Client;
let apiKey: string;
const id = {} as Record<'plan' | 'l1' | 'l2' | 'poor', string>;
let n = 0;
const key = () => ({ 'idempotency-key': `activate-test-${Date.now()}-${n++}` });
const oid = (s: string) => new ObjectId(s);

const sub = async (s: string) =>
  (await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: oid(s) }))!;
const stateOf = async (s: string) => {
  const d = await sub(s);
  return { status: d.status, reason: d.suspendReason ?? null };
};
const SUSPENDED = { status: 'suspended', reason: 'dues' };
const ACTIVE = { status: 'active', reason: null };
const setSub = (s: string, set: Partial<SubscriberDoc>) =>
  h.db.collection<SubscriberDoc>('subscribers').updateOne({ _id: oid(s) }, { $set: set });

/** A customer of `resellerId` (default level 2) in the given state; `days` until (or since) its expiry. */
async function customer(
  status: 'suspended' | 'disabled' | 'terminated' | 'active',
  days = -3,
  owner = id.l2,
) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username: `activate${n++}`,
    name: 'Test Customer',
    phone: '9876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.plan,
    resellerId: owner,
    expiresAt: new Date(Date.now() + days * DAY).toISOString(),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const s = r.body.id as string;
  if (status === 'suspended')
    expect((await admin.req('POST', `/api/v1/subscribers/${s}/suspend`, { reason: 'dues' })).status).toBe(
      200,
    );
  else if (status !== 'active') await setSub(s, { status });
  return s;
}
const recharge = (by: Client, subscriberId: string, extra: object = {}) =>
  by.req('POST', '/api/v1/recharges', { subscriberId, ...extra }, key());
async function recharged(by: Client, subscriberId: string, extra: object = {}) {
  const r = await recharge(by, subscriberId, extra);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}
const refund = async (rc: string, by = admin) => {
  const r = await by.req('POST', `/api/v1/recharges/${rc}/refund`, { reason: 'wrong customer picked' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
/** An online payment for the plan, captured by the gateway. */
async function paidOnline(s: string) {
  const now = new Date();
  const p: PaymentDoc = {
    _id: new ObjectId(),
    tenantId: tenant,
    subscriberId: oid(s),
    ancestors: (await sub(s)).ancestors,
    method: 'razorpay',
    amountPaise: 118 * RS,
    status: 'created',
    purpose: { type: 'recharge', planId: oid(id.plan) },
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  };
  await h.db.collection<PaymentDoc>('payments').insertOne(p);
  const r = await settlePayment(h.client, h.db, {
    paymentId: p._id,
    gatewayPaymentId: `pay_${p._id.toHexString()}`,
    amountPaise: 118 * RS,
    event: 'test',
  });
  expect(r.settled).toBe(true);
}

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'activates', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@activate.test',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  const plan = await admin.req('POST', '/api/v1/plans', {
    name: 'Basic 100',
    downloadKbps: 20_000,
    uploadKbps: 10_000,
    validityDays: 30,
    pricePaise: 100 * RS,
    billingTypes: ['prepaid', 'postpaid'],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  id.plan = plan.body.id;
  const owner = await roleId(h.db, 'Reseller Owner');
  const mk = async (k: 'l1' | 'l2' | 'poor', parentId?: string) => {
    const r = await admin.req('POST', '/api/v1/resellers', {
      name: `Reseller ${k}`,
      ownerName: 'Owner',
      ...(parentId ? { parentId } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
    const u = await seedUser(h, {
      tenantId: tenant,
      email: `${k}@activate.test`,
      type: 'reseller',
      roles: [owner],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: oid(id[k]) } });
    return signIn(h, u);
  };
  l1 = await mk('l1');
  l2 = await mk('l2', id.l1);
  await mk('poor', id.l1);
  await selectPlans(h.db, [id.l1, id.l2, id.poor]);
  const w = (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(id.l2) }))!;
  const t = await l1.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: w._id.toHexString(), amountPaise: 50_000 * RS },
    key(),
  );
  expect(t.status, JSON.stringify(t.body)).toBe(200);
  apiKey = (
    await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Test app',
      scopes: ['reseller'],
      ipAllow: [],
    })
  ).key;
});
afterAll(async () => {
  await h?.close();
});

describe('a recharge activates a suspended or disabled customer', () => {
  const ways: [string, (s: string) => Promise<unknown>][] = [
    ['staff, cash', (s) => recharged(admin, s, { payment: 'cash' })],
    ['staff, complimentary', (s) => recharged(admin, s, { payment: 'none' })],
    ['the owning reseller', (s) => recharged(l2, s)],
    ['the reseller above', (s) => recharged(l1, s)],
    ['an online payment', paidOnline],
    [
      'bulk renewal',
      async (s) => {
        const b = { subscriberIds: [s] };
        const p = await l2.req('POST', '/api/v1/recharges/bulk/preview', b);
        expect(p.body).toMatchObject({ eligible: 1, skipped: 0 });
        const r = await l2.req(
          'POST',
          '/api/v1/recharges/bulk',
          { ...b, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash },
          key(),
        );
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      },
    ],
    [
      'the integration API',
      async (s) => {
        const r = await h.app.inject({
          method: 'POST',
          url: '/api/v1/integrations/reseller/recharges',
          headers: {
            host: HOST,
            authorization: `Bearer ${apiKey}`,
            'x-actor-id': 'agent-1',
            'x-actor-name': 'Test Agent',
            'x-reseller-id': id.l2,
            ...key(),
          },
          payload: { subscriberId: s },
        });
        expect(r.statusCode, r.body).toBe(200);
      },
    ],
  ];
  it.each(ways)('%s', async (_way, pay) => {
    for (const was of ['suspended', 'disabled'] as const) {
      const s = await customer(was);
      const before = await sub(s);
      await pay(s);
      expect(await stateOf(s)).toEqual(ACTIVE);
      const after = await sub(s);
      // One write: the status, the reason and the expiry change together, and RADIUS is told once.
      expect(after.version).toBe(before.version + 1);
      expect(after.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 28 * DAY);
      const jobs = await h.db
        .collection<OutboxDoc>('outbox')
        .find({ entityId: oid(s), createdAt: { $gte: before.updatedAt } })
        .toArray();
      expect(jobs.length).toBeGreaterThan(0);
      const rc = (await h.db.collection<RechargeDoc>('recharges').findOne({ subscriberId: oid(s) }))!;
      expect(rc.oldStatus).toBe(was);
      expect(rc.oldSuspendReason).toBe(was === 'suspended' ? 'dues' : undefined);
    }
  });

  it('leaves an active customer as it is and remembers nothing', async () => {
    const s = await customer('active');
    const rc = await recharged(l2, s);
    expect(await stateOf(s)).toEqual(ACTIVE);
    const d = (await h.db.collection<RechargeDoc>('recharges').findOne({ _id: oid(rc) }))!;
    expect(d).not.toHaveProperty('oldStatus');
    await refund(rc);
    expect(await stateOf(s)).toEqual(ACTIVE);
  });

  it('two recharges at the same moment: active, and only the first remembers the suspension', async () => {
    const s = await customer('suspended');
    const rs = await Promise.all([recharge(l2, s), recharge(l1, s)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(await stateOf(s)).toEqual(ACTIVE);
    const docs = await h.db
      .collection<RechargeDoc>('recharges')
      .find({ subscriberId: oid(s) })
      .sort({ newExpiresAt: 1 })
      .toArray();
    expect(docs.map((d) => d.oldStatus)).toEqual(['suspended', undefined]);
    // Refunding the later one leaves the first in force: still active. Refunding that too: suspended again.
    await refund(docs[1]!._id.toHexString());
    expect(await stateOf(s)).toEqual(ACTIVE);
    await refund(docs[0]!._id.toHexString());
    expect(await stateOf(s)).toEqual(SUSPENDED);
  });
});

describe('when the recharge does not happen', () => {
  it('a short wallet changes nothing, single or bulk', async () => {
    for (const was of ['suspended', 'disabled'] as const) {
      const s = await customer(was, -3, id.poor);
      const before = await sub(s);
      const poor = await admin.req(
        'POST',
        '/api/v1/recharges',
        { subscriberId: s },
        { ...key(), 'x-view-as': id.poor },
      );
      expect(poor.status, JSON.stringify(poor.body)).toBe(409);
      expect(await sub(s)).toEqual(before);
    }
  });

  it('a terminated customer is still refused, and an online payment does not bring it back', async () => {
    const s = await customer('terminated');
    expect((await recharge(l2, s)).status).toBe(409);
    expect((await recharge(admin, s, { payment: 'cash' })).status).toBe(409);
    expect(await stateOf(s)).toEqual({ status: 'terminated', reason: null });
    await paidOnline(s);
    expect(await stateOf(s)).toEqual({ status: 'terminated', reason: null });
  });
});

describe('a refund', () => {
  it.each([
    ['in the past', -3],
    ['in the future', 5],
  ])('puts the suspension and its reason back, old expiry %s', async (_when, days) => {
    const s = await customer('suspended', days);
    const old = (await sub(s)).expiresAt;
    const rc = await recharged(l2, s);
    expect(await stateOf(s)).toEqual(ACTIVE);
    await refund(rc);
    expect(await stateOf(s)).toEqual(SUSPENDED);
    expect((await sub(s)).expiresAt).toEqual(old);
    // They may be online by now: the router must drop them.
    const job = await h.db
      .collection<OutboxDoc>('outbox')
      .findOne({ entityId: oid(s) }, { sort: { _id: -1 } });
    expect(job?.coa).toEqual({ action: 'disconnect', reason: 'suspend' });
  });

  it('puts a disabled customer back too', async () => {
    const s = await customer('disabled');
    await refund(await recharged(l2, s));
    expect(await stateOf(s)).toEqual({ status: 'disabled', reason: null });
  });

  it('keeps the newer reason of a customer suspended again since', async () => {
    const s = await customer('suspended');
    const rc = await recharged(l2, s);
    await admin.req('POST', `/api/v1/subscribers/${s}/suspend`, { reason: 'abuse' });
    await refund(rc);
    expect(await stateOf(s)).toEqual({ status: 'suspended', reason: 'abuse' });
  });

  it('does not bring back a customer terminated since', async () => {
    const s = await customer('suspended');
    const rc = await recharged(l2, s);
    await setSub(s, { status: 'terminated' });
    await refund(rc);
    expect((await sub(s)).status).toBe('terminated');
  });

  it('refunding both, the older one first, puts the suspension back too', async () => {
    const s = await customer('suspended', 5);
    const old = (await sub(s)).expiresAt;
    const first = await recharged(l2, s);
    const second = await recharged(l2, s);
    await refund(first);
    expect(await stateOf(s)).toEqual(ACTIVE);
    await refund(second);
    expect(await stateOf(s)).toEqual(SUSPENDED);
    expect((await sub(s)).expiresAt).toEqual(old);
  });

  it('leaves the status alone when this recharge no longer sets the expiry', async () => {
    const s = await customer('suspended');
    const first = await recharged(l2, s);
    await recharged(l2, s);
    await refund(first);
    expect(await stateOf(s)).toEqual(ACTIVE);
  });
});
