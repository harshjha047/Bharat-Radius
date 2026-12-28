import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  settlePayment,
  type PaymentDoc,
  type RechargeDoc,
  type ResellerDoc,
  type SubscriberDoc,
  type WalletDoc,
  type WalletTxnDoc,
} from '@isp/db-mongo';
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

// "Reverse & refund" at any reseller level: who can be given it, and what a reseller below level 1 may refund.
const REFUND = 'wallets.refund';
const L1_ONLY = ['subscribers.delete', 'subscribers.export', 'tickets.assign', 'plans.write'];
const RS = 100;
const HOUR = 3_600_000;

let h: Harness;
let tenant: ObjectId;
let admin: Client;
/** a1 → a2 → a3 is one branch; b1 → b2 another. */
const id = {} as Record<'plan' | 'a1' | 'a2' | 'a3' | 'b1' | 'b2', string>;
const as = {} as Record<'a1' | 'a2' | 'a3' | 'b1' | 'b2', Client>;
let n = 0;
const key = () => ({ 'idempotency-key': `refund-test-${Date.now()}-${n++}` });

const oid = (s: string) => new ObjectId(s);
const balance = async (owner: string) =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(owner) }))!.balancePaise;
const sub = async (s: string) =>
  (await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: oid(s) }))!;
const reseller = async (r: string) =>
  (await h.db.collection<ResellerDoc>('resellers').findOne({ _id: oid(r) }))!;
const ledger = (rc: string) =>
  h.db
    .collection<WalletTxnDoc>('wallet_txns')
    .find({ referenceId: oid(rc) })
    .toArray();
const detail = async (r: string) => (await admin.req('GET', `/api/v1/resellers/${r}`)).body;
const mine = async (c: Client) => (await c.req('GET', '/api/v1/auth/me')).body.permissions as string[];

/** `by` ticks or unticks Reverse & refund for `r`, keeping the rest of its list. */
async function tick(by: Client, r: string, on: boolean) {
  const rest = ((await detail(r)).permissions as string[]).filter((p) => p !== REFUND);
  return by.req('PATCH', `/api/v1/resellers/${r}`, { permissions: on ? [...rest, REFUND] : rest });
}
async function customer(resellerId: string) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username: `refund${n++}`,
    name: 'Test Customer',
    phone: '9876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.plan,
    resellerId,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
async function recharge(by: Client, subscriberId: string, extra: object = {}) {
  const r = await by.req('POST', '/api/v1/recharges', { subscriberId, ...extra }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}
const refund = (by: Client, rc: string) =>
  by.req('POST', `/api/v1/recharges/${rc}/refund`, { reason: 'wrong customer picked' });
/** What the list tells the panel: whether to show the Refund button on this row. */
async function shown(by: Client, rc: string) {
  const r = await by.req('GET', '/api/v1/recharges?limit=200');
  return (r.body.items as { id: string; canRefund: boolean }[]).find((x) => x.id === rc)?.canRefund;
}
const madeHoursAgo = (rc: string, hours: number) => {
  const at = new Date(Date.now() - hours * HOUR);
  return h.db
    .collection<RechargeDoc>('recharges')
    .updateOne({ _id: oid(rc) }, { $set: { rechargeDate: at, createdAt: at } });
};
/** Refused with one plain sentence, not offered on screen, and nothing moved. */
async function refused(by: Client, rc: string, why: RegExp) {
  const read = async () => {
    const d = (await h.db.collection<RechargeDoc>('recharges').findOne({ _id: oid(rc) }))!;
    const s = await sub(d.subscriberId.toHexString());
    return {
      status: d.status,
      expiresAt: s.expiresAt,
      version: s.version,
      ledger: (await ledger(rc)).length,
      wallets: await h.db
        .collection<WalletDoc>('wallets')
        .find({ tenantId: tenant }, { projection: { balancePaise: 1, totals: 1 } })
        .toArray(),
      creditNotes: await h.db.collection('credit_notes').countDocuments({}),
    };
  };
  const before = await read();
  expect(await shown(by, rc)).toBe(false);
  const r = await refund(by, rc);
  expect(r.status, JSON.stringify(r.body)).toBe(409);
  expect(r.body.error.message).toMatch(why);
  expect(await read()).toEqual(before);
}

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'refunds', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@refund.test',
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
  const mk = async (k: 'a1' | 'a2' | 'a3' | 'b1' | 'b2', parentId?: string) => {
    const r = await admin.req('POST', '/api/v1/resellers', {
      name: `Reseller ${k}`,
      ownerName: 'Owner',
      ...(parentId ? { parentId } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
    const u = await seedUser(h, {
      tenantId: tenant,
      email: `${k}@refund.test`,
      type: 'reseller',
      roles: [owner],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: oid(id[k]) } });
    as[k] = await signIn(h, u);
  };
  await mk('a1');
  await mk('a2', id.a1);
  await mk('a3', id.a2);
  await mk('b1');
  await mk('b2', id.b1);
  await selectPlans(h.db, [id.a1, id.a2, id.a3, id.b1, id.b2]);
  for (const [from, to] of [
    ['a1', 'a2'],
    ['a1', 'a3'],
    ['b1', 'b2'],
  ] as const) {
    const w = (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(id[to]) }))!;
    const r = await as[from].req(
      'POST',
      '/api/v1/wallets/transfer',
      { toWalletId: w._id.toHexString(), amountPaise: 50_000 * RS },
      key(),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
});
afterAll(async () => {
  await h?.close();
});

describe('who can be given Reverse & refund', () => {
  it('is off by default at every level', async () => {
    for (const k of ['a1', 'a2', 'a3'] as const) {
      expect((await detail(id[k])).permissionsSet).toBe(false);
      expect(await mine(as[k])).not.toContain(REFUND);
    }
  });

  it('a parent without it cannot give it, and nor can ISP staff below such a parent', async () => {
    expect((await detail(id.a2)).grantablePermissions).not.toContain(REFUND);
    expect((await tick(as.a1, id.a2, true)).status).toBe(400);
    expect((await tick(admin, id.a2, true)).status).toBe(400);
    expect((await tick(admin, id.a3, true)).status).toBe(400);
  });

  it('is never inherited: each level needs its own tick', async () => {
    expect((await tick(admin, id.a1, true)).status).toBe(200);
    expect(await mine(as.a1)).toContain(REFUND);
    // Level 2 and 3 still "inherit everything".
    expect((await detail(id.a2)).permissionsSet).toBe(false);
    expect((await detail(id.a2)).grantablePermissions).toContain(REFUND);
    expect(await mine(as.a2)).not.toContain(REFUND);
    expect(await mine(as.a3)).not.toContain(REFUND);
    const rc = await recharge(as.a2, await customer(id.a2));
    expect(await shown(as.a2, rc)).toBe(false);
    expect((await refund(as.a2, rc)).status).toBe(403);
    // Not from level 1 straight to level 3 either: level 2 does not have it.
    expect((await tick(as.a1, id.a3, true)).status).toBe(400);

    expect((await tick(as.a1, id.a2, true)).status).toBe(200);
    expect(await mine(as.a2)).toContain(REFUND);
    expect(await mine(as.a3)).not.toContain(REFUND);
    const rc3 = await recharge(as.a3, await customer(id.a3));
    expect(await shown(as.a3, rc3)).toBe(false);
    expect((await refund(as.a3, rc3)).status).toBe(403);

    expect((await tick(as.a2, id.a3, true)).status).toBe(200);
    expect(await mine(as.a3)).toContain(REFUND);
    expect(await shown(as.a3, rc3)).toBe(true);
  });

  it('a reseller added without a list, or without the tick, does not have it', async () => {
    const add = async (extra: object) =>
      as.a2.req('POST', '/api/v1/resellers', { name: 'New level 3', ownerName: 'Owner', ...extra });
    const plain = await add({});
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    expect(plain.body.permissions).not.toContain(REFUND);
    const ticked = await add({ permissions: ['subscribers.read', REFUND] });
    expect(ticked.status, JSON.stringify(ticked.body)).toBe(201);
    expect(ticked.body.permissions).toEqual(['subscribers.read', REFUND]);
  });

  it('delete, export, assign and plans stay level 1 only', async () => {
    const all = (await detail(id.a1)).permissions as string[];
    const r = await admin.req('PATCH', `/api/v1/resellers/${id.a1}`, { permissions: [...all, ...L1_ONLY] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await mine(as.a1)).toEqual(expect.arrayContaining([...L1_ONLY, REFUND]));
    for (const p of L1_ONLY) {
      expect((await detail(id.a2)).grantablePermissions).not.toContain(p);
      expect(
        (await as.a1.req('PATCH', `/api/v1/resellers/${id.a2}`, { permissions: ['subscribers.read', p] }))
          .status,
      ).toBe(400);
      expect(await mine(as.a2)).not.toContain(p);
    }
  });

  it('credit notes on invoices stay ISP staff and level 1, tick or no tick', async () => {
    const rc = await recharge(as.a3, await customer(id.a3));
    const inv = (await as.a3.req('GET', `/api/v1/recharges/${rc}`)).body.invoiceId as string;
    const cn = (c: Client) => c.req('POST', `/api/v1/invoices/${inv}/credit-note`, { reason: 'test note' });
    expect((await cn(as.a3)).status).toBe(403);
    expect((await cn(as.a2)).status).toBe(403);
    // Level 1 passes the level check (a recharge invoice is then sent to the refund instead).
    expect((await cn(as.a1)).status).toBe(409);
  });
});

describe('what a reseller below level 1 may refund', () => {
  it('its own recharge: wallet credited, expiry rolled back, ledger entry, once', async () => {
    const c = await customer(id.a3);
    const expiry = (await sub(c)).expiresAt;
    const before = await balance(id.a3);
    const rc = await recharge(as.a3, c);
    expect(await balance(id.a3)).toBe(before - 100 * RS);
    expect(await shown(as.a3, rc)).toBe(true);
    const r = await refund(as.a3, rc);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'REVERSED', canRefund: false });
    expect(r.body.reversal.creditNoteId).toBeTruthy();
    expect(await balance(id.a3)).toBe(before);
    expect((await ledger(rc)).map((t) => t.type).sort()).toEqual(['RECHARGE', 'REFUND']);
    const now = (await sub(c)).expiresAt!;
    if (expiry) expect(now).toEqual(expiry);
    else expect(now.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await shown(as.a3, rc)).toBe(false);
    const again = await refund(as.a3, rc);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already reversed/);
  });

  it('a recharge a reseller below it paid for goes back to that reseller’s wallet', async () => {
    const rc = await recharge(as.a3, await customer(id.a3));
    const [w2, w3] = [await balance(id.a2), await balance(id.a3)];
    expect(await shown(as.a2, rc)).toBe(true);
    expect((await refund(as.a2, rc)).status).toBe(200);
    expect(await balance(id.a2)).toBe(w2);
    expect(await balance(id.a3)).toBe(w3 + 100 * RS);
  });

  it('within 24 hours: 23 h works, 25 h does not', async () => {
    const early = await recharge(as.a3, await customer(id.a3));
    await madeHoursAgo(early, 23);
    expect(await shown(as.a3, early)).toBe(true);
    expect((await refund(as.a3, early)).status).toBe(200);
    const late = await recharge(as.a3, await customer(id.a3));
    await madeHoursAgo(late, 25);
    await refused(as.a3, late, /24 hours/);
    await refused(as.a2, late, /24 hours/);
  });

  it('not an older recharge; refunding the latest one opens it again', async () => {
    const c = await customer(id.a3);
    const first = await recharge(as.a3, c);
    const second = await recharge(as.a3, c);
    await refused(as.a3, first, /expiry/);
    expect((await refund(as.a3, second)).status).toBe(200);
    expect(await shown(as.a3, first)).toBe(true);
    expect((await refund(as.a3, first)).status).toBe(200);
  });

  it('not when the customer’s expiry was changed since', async () => {
    const c = await customer(id.a3);
    const rc = await recharge(as.a3, c);
    const r = await admin.req('PATCH', `/api/v1/subscribers/${c}`, {
      expiresAt: new Date(Date.now() + 5 * 24 * HOUR).toISOString(),
      version: (await sub(c)).version,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await refused(as.a3, rc, /expiry/);
  });

  it('not an online payment, though the reseller’s wallet was debited', async () => {
    const c = await customer(id.a3);
    const now = new Date();
    const p: PaymentDoc = {
      _id: new ObjectId(),
      tenantId: tenant,
      subscriberId: oid(c),
      ancestors: (await sub(c)).ancestors,
      method: 'razorpay',
      amountPaise: 118 * RS,
      status: 'created',
      purpose: { type: 'recharge', planId: oid(id.plan) },
      createdAt: now,
      updatedAt: now,
      createdBy: 'test',
    };
    await h.db.collection<PaymentDoc>('payments').insertOne(p);
    const s = await settlePayment(h.client, h.db, {
      paymentId: p._id,
      gatewayPaymentId: `pay_${p._id.toHexString()}`,
      amountPaise: 118 * RS,
      event: 'test',
    });
    expect(s.settled).toBe(true);
    const rc = s.payment!.rechargeId!.toHexString();
    await refused(as.a3, rc, /paid online/i);
    await refused(as.a2, rc, /paid online/i);
    // Level 1 as today.
    expect(await shown(as.a1, rc)).toBe(true);
    expect((await refund(as.a1, rc)).status).toBe(200);
  });

  it('not one ISP staff took cash for, or gave free', async () => {
    for (const payment of ['cash', 'none']) {
      const rc = await recharge(admin, await customer(id.a3), { payment });
      await refused(as.a3, rc, /wallet in your branch/);
    }
  });

  it('not one a wallet above it paid for', async () => {
    const rc = await recharge(as.a2, await customer(id.a3));
    await refused(as.a3, rc, /wallet in your branch/);
    expect(await shown(as.a2, rc)).toBe(true);
  });

  it('not one of another branch', async () => {
    expect((await tick(admin, id.b1, true)).status).toBe(200);
    expect((await tick(as.b1, id.b2, true)).status).toBe(200);
    const rc = await recharge(as.a3, await customer(id.a3));
    expect(await shown(as.b2, rc)).toBeUndefined();
    expect((await refund(as.b2, rc)).status).toBe(404);
    expect((await refund(as.b1, rc)).status).toBe(404);
  });

  it('two refunds at the same moment credit the wallet once', async () => {
    const rc = await recharge(as.a3, await customer(id.a3));
    const before = await balance(id.a3);
    const rs = await Promise.all([refund(as.a3, rc), refund(as.a2, rc)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await balance(id.a3)).toBe(before + 100 * RS);
    expect((await ledger(rc)).filter((t) => t.type === 'REFUND')).toHaveLength(1);
  });

  it('staff working inside a level 3 panel get that reseller’s limits', async () => {
    const rc = await recharge(as.a3, await customer(id.a3));
    await madeHoursAgo(rc, 25);
    const inside = await admin.req(
      'POST',
      `/api/v1/recharges/${rc}/refund`,
      { reason: 'inside the panel' },
      { 'x-view-as': id.a3 },
    );
    expect(inside.status).toBe(409);
  });
});

describe('ISP staff and level 1 keep today’s refunds', () => {
  it('any age, an older recharge, staff cash', async () => {
    for (const by of [admin, as.a1]) {
      const c = await customer(id.a3);
      const first = await recharge(as.a3, c);
      await recharge(as.a3, c);
      await madeHoursAgo(first, 24 * 40);
      const expiry = (await sub(c)).expiresAt;
      expect(await shown(by, first)).toBe(true);
      expect((await refund(by, first)).status).toBe(200);
      expect((await sub(c)).expiresAt).toEqual(expiry);
      const cash = await recharge(admin, await customer(id.a3), { payment: 'cash' });
      expect(await shown(by, cash)).toBe(true);
      expect((await refund(by, cash)).status).toBe(200);
    }
  });
});

describe('the list says per row what can be refunded', () => {
  it('with no extra query per row', async () => {
    const queries = async (limit: number) => {
      await h.db.command({ profile: 0 });
      await h.db.dropCollection('system.profile').catch(() => undefined);
      await h.db.command({ profile: 2 });
      const r = await as.a3.req('GET', `/api/v1/recharges?limit=${limit}`);
      await h.db.command({ profile: 0 });
      expect(r.body.items).toHaveLength(limit);
      return h.db.collection('system.profile').countDocuments({ op: { $in: ['query', 'command'] } });
    };
    expect(await queries(12)).toBe(await queries(1));
  });
});

describe('taking it away', () => {
  it('from level 1 takes it from everyone below at once, and giving it back does not', async () => {
    const rc = await recharge(as.a3, await customer(id.a3));
    expect(await shown(as.a3, rc)).toBe(true);
    expect((await tick(admin, id.a1, false)).status).toBe(200);
    for (const k of ['a1', 'a2', 'a3'] as const) {
      expect(await mine(as[k])).not.toContain(REFUND);
      expect(await shown(as[k], rc)).toBe(false);
      expect((await refund(as[k], rc)).status).toBe(403);
      expect((await reseller(id[k])).permissions).not.toContain(REFUND);
    }
    expect((await tick(admin, id.a1, true)).status).toBe(200);
    expect(await mine(as.a2)).not.toContain(REFUND);
    expect(await mine(as.a3)).not.toContain(REFUND);
  });

  it('a tick left on a reseller moved below level 1 does not come alive with its new parent’s', async () => {
    const add = async (name: string) =>
      (await admin.req('POST', '/api/v1/resellers', { name, ownerName: 'Owner' })).body.id as string;
    const moved = await add('Moved');
    const parent = await add('New parent');
    expect((await tick(admin, moved, true)).status).toBe(200);
    const m = await admin.req('POST', `/api/v1/resellers/${moved}/move`, { parentId: parent });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect((await detail(moved)).permissions).not.toContain(REFUND);
    expect((await tick(admin, parent, true)).status).toBe(200);
    expect((await detail(moved)).permissions).not.toContain(REFUND);
  });
});
