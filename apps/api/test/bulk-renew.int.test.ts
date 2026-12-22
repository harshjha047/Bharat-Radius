import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuditLogDoc, SubscriberDoc, WalletDoc, WalletTxnDoc } from '@isp/db-mongo';
import { BulkRenewService } from '../src/billing/bulk-renew.js';
import { createIntegrationClient, setMoneyCap } from '../src/integrations/clients.js';
import {
  HOST,
  roleId,
  seedSubscriber,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

// Bulk renewal (POST /recharges/bulk/preview, /recharges/bulk). Synthetic tenants, resellers and customers only.
let h: Harness;
let alpha: ObjectId;
let admin: Client;
let l2User: Client;
const id: Record<string, string> = {};
const RS = 100;
let n = 0;
const K = () => ({ 'idempotency-key': `bulk-test-${Date.now()}-${n++}` });
const PREVIEW = '/api/v1/recharges/bulk/preview';
const BULK = '/api/v1/recharges/bulk';

const wallet = async (owner: string) =>
  (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: new ObjectId(owner) }))!;
const sub = async (x: string) =>
  (await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: new ObjectId(x) }))!;
const counts = async (ids: string[]) => {
  const subscriberId = { $in: ids.map((x) => new ObjectId(x)) };
  return {
    recharges: await h.db.collection('recharges').countDocuments({ subscriberId }),
    invoices: await h.db.collection('invoices').countDocuments({ subscriberId }),
    expiries: (await Promise.all(ids.map(sub))).map((s) => s.expiresAt?.getTime() ?? null),
  };
};
/** The wallet's ledger, summed, must equal its balance. */
const ledgerMatches = async (owner: string) => {
  const w = await wallet(owner);
  const txns = await h.db.collection<WalletTxnDoc>('wallet_txns').find({ walletId: w._id }).toArray();
  return txns.reduce((a, t) => a + t.balanceAfterPaise - t.balanceBeforePaise, 0) === w.balancePaise;
};

async function customer(resellerId: string | null, extra: Record<string, unknown> = {}) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username: `bulk${n++}`,
    name: `Bulk Customer ${n}`,
    phone: '9876543210',
    address: { line1: '1 Test Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.plan,
    ...(resellerId ? { resellerId } : {}),
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
async function resellerUser(email: string, resellerId: string) {
  const u = await seedUser(h, {
    tenantId: alpha,
    email,
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db
    .collection('users')
    .updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(resellerId) } });
  return signIn(h, u);
}
async function fund(owner: string, rupees: number) {
  const r = await admin.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: (await wallet(id.l1!))._id.toHexString(), amountPaise: rupees * RS },
    K(),
  );
  expect(r.status).toBe(200);
  const l1 = await resellerUser(`l1-${n++}@bulk.in`, id.l1!);
  const t = await l1.req(
    'POST',
    '/api/v1/wallets/transfer',
    { toWalletId: (await wallet(owner))._id.toHexString(), amountPaise: rupees * RS },
    K(),
  );
  expect(t.status, JSON.stringify(t.body)).toBe(200);
}
const preview = (c: Client, ids: string[], extra: object = {}) =>
  c.req('POST', PREVIEW, { subscriberIds: ids, ...extra });
async function commit(c: Client, ids: string[], extra: object = {}, key = K()) {
  const p = await preview(c, ids, extra);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const r = await c.req(
    'POST',
    BULK,
    { subscriberIds: ids, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash, ...extra },
    key,
  );
  return { p, r };
}

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'bulkalpha', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: alpha,
      email: 'admin@bulk.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  const plan = await admin.req('POST', '/api/v1/plans', {
    name: 'Bulk 100',
    downloadKbps: 20_000,
    uploadKbps: 10_000,
    validityDays: 30,
    pricePaise: 100 * RS,
    billingTypes: ['prepaid', 'postpaid'],
  });
  expect(plan.status).toBe(201);
  id.plan = plan.body.id;
  const reseller = async (name: string, parentId?: string) =>
    (
      await admin.req('POST', '/api/v1/resellers', {
        name,
        ownerName: 'Owner',
        ...(parentId ? { parentId } : {}),
      })
    ).body.id as string;
  id.l1 = await reseller('L1 Bulk');
  id.l2 = await reseller('L2 Bulk', id.l1);
  id.l3 = await reseller('L3 Bulk', id.l2);
  id.l4 = await reseller('L4 Bulk', id.l3);
  id.sib = await reseller('L2 Sibling', id.l1);
  await selectPlans(h.db, [id.l1, id.l2, id.l3, id.l4, id.sib]);
  l2User = await resellerUser('l2@bulk.in', id.l2);
  await fund(id.l2, 2_000);
});
afterAll(async () => {
  await h?.close();
});

describe('bulk renewal preview', () => {
  it('per subscriber eligible or skipped with the reason; totals, wallet balance, shortfall', async () => {
    const ok = await customer(id.l3!);
    const gone = await customer(id.l3!);
    const post = await customer(id.l3!);
    const none = await customer(id.l3!);
    const ended = await customer(id.l3!);
    await h.db
      .collection('subscribers')
      .updateOne({ _id: new ObjectId(gone) }, { $set: { status: 'deleted' } });
    await h.db
      .collection('subscribers')
      .updateOne({ _id: new ObjectId(post) }, { $set: { billingType: 'postpaid' } });
    await h.db.collection('subscribers').updateOne({ _id: new ObjectId(none) }, { $unset: { planId: '' } });
    await h.db
      .collection('subscribers')
      .updateOne({ _id: new ObjectId(ended) }, { $set: { status: 'terminated' } });
    const p = await preview(l2User, [ok, gone, post, none, ended]);
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.items.map((i: { status: string; reason: string | null }) => [i.status, i.reason])).toEqual([
      ['eligible', null],
      ['skipped', 'deleted'],
      ['skipped', 'postpaid'],
      ['skipped', 'no_plan'],
      ['skipped', 'terminated'],
    ]);
    expect(p.body.items[0]).toMatchObject({
      plan: { id: id.plan, name: 'Bulk 100' },
      walletPricePaise: 100 * RS,
      customerPricePaise: 100 * RS,
      taxPaise: 18 * RS,
      customerTotalPaise: 118 * RS,
    });
    expect(p.body).toMatchObject({
      eligible: 1,
      skipped: 4,
      payment: 'wallet',
      totalPaise: 100 * RS,
      walletBalancePaise: (await wallet(id.l2!)).balancePaise,
      shortfallPaise: 0,
    });
    expect(p.body.previewHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an archived plan is skipped; more than BULK_RENEW_MAX ids is refused', async () => {
    const plan2 = await admin.req('POST', '/api/v1/plans', {
      name: 'Old 50',
      downloadKbps: 10_000,
      uploadKbps: 5_000,
      validityDays: 30,
      pricePaise: 50 * RS,
      billingTypes: ['prepaid'],
    });
    const s = await customer(id.l3!);
    await h.db
      .collection('subscribers')
      .updateOne({ _id: new ObjectId(s) }, { $set: { planId: new ObjectId(plan2.body.id as string) } });
    await h.db
      .collection('plans')
      .updateOne({ _id: new ObjectId(plan2.body.id as string) }, { $set: { status: 'archived' } });
    expect((await preview(l2User, [s])).body.items[0].reason).toBe('plan_archived');
    const many = Array.from({ length: 101 }, () => new ObjectId().toHexString());
    expect((await preview(l2User, many)).status).toBe(400);
  });

  it("scope: a sibling's or another ISP's customer refuses the whole request (404)", async () => {
    const own = await customer(id.l3!);
    const sibling = await customer(id.sib!);
    const bravo = await seedTenant(h.db, 'bulkbravo');
    const other = (await seedSubscriber(h, bravo, 'otherisp1')).toHexString();
    expect((await preview(l2User, [own, sibling])).status).toBe(404);
    expect((await preview(l2User, [own, other])).status).toBe(404);
    expect((await preview(admin, [own, other], { payment: 'cash' })).status).toBe(404);
    const r = await l2User.req(
      'POST',
      BULK,
      { subscriberIds: [own, sibling], previewTotalPaise: 0, previewHash: '0'.repeat(64) },
      K(),
    );
    expect(r.status).toBe(404);
  });
});

describe('bulk renewal commit', () => {
  it("a parent renews a grandchild's customers from its own wallet; expiry equals a single recharge's", async () => {
    const future = new Date(Date.now() + 5 * 86_400_000);
    const [a, b, single] = [await customer(id.l4!), await customer(id.l3!), await customer(id.l4!)];
    await h.db
      .collection('subscribers')
      .updateMany(
        { _id: { $in: [a, b, single].map((x) => new ObjectId(x)) } },
        { $set: { expiresAt: future } },
      );
    const before = (await wallet(id.l2!)).balancePaise;
    const { r } = await commit(l2User, [a, b]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ renewed: 2, skipped: 0, amountPaise: 200 * RS, replayed: false });
    expect((await wallet(id.l2!)).balancePaise).toBe(before - 200 * RS);
    const one = await l2User.req('POST', '/api/v1/recharges', { subscriberId: single }, K());
    expect(one.status).toBe(200);
    expect((await sub(a)).expiresAt).toEqual((await sub(single)).expiresAt);
    const rows = await h.db
      .collection('recharges')
      .find({ subscriberId: { $in: [a, b].map((x) => new ObjectId(x)) } })
      .toArray();
    expect(rows).toHaveLength(2);
    for (const x of rows) {
      expect(x.siteResellerId.toHexString()).toBe(id.l2);
      expect(x.invoiceId).toBeInstanceOf(ObjectId);
      expect(x.channel).toBe('reseller_wallet');
    }
    expect(await ledgerMatches(id.l2!)).toBe(true);
  });

  it('audit: one batch entry and one recharge.create entry per recharge', async () => {
    const ids = [await customer(id.l3!), await customer(id.l3!)];
    const { r } = await commit(l2User, ids);
    expect(r.status).toBe(200);
    const logs = h.db.collection<AuditLogDoc>('audit_logs');
    expect(await logs.countDocuments({ action: 'recharge.bulk', 'entity.id': r.body.batchId })).toBe(1);
    for (const x of r.body.recharges as { rechargeId: string }[])
      expect(await logs.countDocuments({ action: 'recharge.create', 'entity.id': x.rechargeId })).toBe(1);
  });

  it('insufficient wallet: preview shows the shortfall, commit renews nothing', async () => {
    const poor = await resellerUser('l3@bulk.in', id.l3!);
    await fund(id.l3!, 150);
    const ids = [await customer(id.l4!), await customer(id.l4!)];
    const before = await counts(ids);
    const bal = (await wallet(id.l3!)).balancePaise;
    const p = await preview(poor, ids);
    expect(p.body).toMatchObject({
      totalPaise: 200 * RS,
      walletBalancePaise: bal,
      shortfallPaise: 200 * RS - bal,
    });
    const r = await poor.req(
      'POST',
      BULK,
      { subscriberIds: ids, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash },
      K(),
    );
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('WALLET_INSUFFICIENT');
    expect(r.body.error.details.preview.shortfallPaise).toBe(200 * RS - bal);
    expect(await counts(ids)).toEqual(before);
    expect((await wallet(id.l3!)).balancePaise).toBe(bal);
  });

  it('a failure midway leaves no partial debit, recharge, invoice or expiry change', async () => {
    const ids = [await customer(id.l3!), await customer(id.l3!), await customer(id.l3!)];
    const before = await counts(ids);
    const bal = (await wallet(id.l2!)).balancePaise;
    const txns = await h.db.collection('wallet_txns').countDocuments();
    const svc = h.app.get(BulkRenewService) as unknown as { renewOne: (...a: unknown[]) => Promise<unknown> };
    const real = svc.renewOne.bind(svc);
    let calls = 0;
    const spy = vi.spyOn(svc, 'renewOne').mockImplementation(async (...a: unknown[]) => {
      if (++calls === 3) throw new Error('injected failure on the third customer');
      return real(...a);
    });
    try {
      const { r } = await commit(l2User, ids);
      expect(r.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(3);
    expect(await counts(ids)).toEqual(before);
    expect((await wallet(id.l2!)).balancePaise).toBe(bal);
    expect(await h.db.collection('wallet_txns').countDocuments()).toBe(txns);
    expect(await ledgerMatches(id.l2!)).toBe(true);
  });

  it('replay: the same key and body answers again without a second effect; another body is refused', async () => {
    const ids = [await customer(id.l3!)];
    const key = K();
    const { p, r } = await commit(l2User, ids, {}, key);
    expect(r.status).toBe(200);
    const bal = (await wallet(id.l2!)).balancePaise;
    const body = {
      subscriberIds: ids,
      previewTotalPaise: p.body.totalPaise,
      previewHash: p.body.previewHash,
    };
    const again = await l2User.req('POST', BULK, body, key);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ batchId: r.body.batchId, replayed: true });
    expect((await wallet(id.l2!)).balancePaise).toBe(bal);
    expect((await counts(ids)).recharges).toBe(1);
    const other = await l2User.req('POST', BULK, { ...body, previewTotalPaise: 1 }, key);
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('identical commits at the same time: one effect, the other a replay', async () => {
    const ids = [await customer(id.l3!), await customer(id.l3!)];
    const p = await preview(l2User, ids);
    const bal = (await wallet(id.l2!)).balancePaise;
    const key = K();
    const body = {
      subscriberIds: ids,
      previewTotalPaise: p.body.totalPaise,
      previewHash: p.body.previewHash,
    };
    const [x, y] = await Promise.all([
      l2User.req('POST', BULK, body, key),
      l2User.req('POST', BULK, body, key),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(x.body.batchId).toBe(y.body.batchId);
    expect([x.body.replayed, y.body.replayed].sort()).toEqual([false, true]);
    expect((await counts(ids)).recharges).toBe(2);
    expect((await wallet(id.l2!)).balancePaise).toBe(bal - 200 * RS);
    expect(await ledgerMatches(id.l2!)).toBe(true);
  });

  it('different batches on one wallet at the same time never overdraw; ledger sum equals balance', async () => {
    const l4 = await resellerUser('l4@bulk.in', id.l4!);
    await fund(id.l4!, 300);
    const first = [await customer(id.l4!), await customer(id.l4!), await customer(id.l4!)];
    const second = [await customer(id.l4!), await customer(id.l4!), await customer(id.l4!)];
    const [p1, p2] = await Promise.all([preview(l4, first), preview(l4, second)]);
    const send = (ids: string[], p: typeof p1) =>
      l4.req(
        'POST',
        BULK,
        { subscriberIds: ids, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash },
        K(),
      );
    const [a, b] = await Promise.all([send(first, p1), send(second, p2)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((x) => x.status === 409)!.body.error.code).toBe('WALLET_INSUFFICIENT');
    const w = await wallet(id.l4!);
    expect(w.balancePaise).toBe(0);
    expect(await ledgerMatches(id.l4!)).toBe(true);
    expect((await counts([...first, ...second])).recharges).toBe(3);
  });

  it('stale preview: a change in between gives 409 PREVIEW_STALE with a fresh preview, nothing renewed', async () => {
    const ids = [await customer(id.l3!), await customer(id.l3!)];
    const p = await preview(l2User, ids);
    // Someone recharges one of them meanwhile.
    expect((await l2User.req('POST', '/api/v1/recharges', { subscriberId: ids[0] }, K())).status).toBe(200);
    const before = await counts(ids);
    const r = await l2User.req(
      'POST',
      BULK,
      { subscriberIds: ids, previewTotalPaise: p.body.totalPaise, previewHash: p.body.previewHash },
      K(),
    );
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PREVIEW_STALE');
    expect(r.body.error.details.preview.previewHash).not.toBe(p.body.previewHash);
    expect(await counts(ids)).toEqual(before);
    const lie = await l2User.req(
      'POST',
      BULK,
      { subscriberIds: ids, previewTotalPaise: 1, previewHash: r.body.error.details.preview.previewHash },
      K(),
    );
    expect(lie.body.error.code).toBe('PREVIEW_STALE');
  });

  it('ISP staff: cash or complimentary once for the batch; complimentary needs a note, at most 50, no invoice', async () => {
    const ids = [await customer(null), await customer(null)];
    expect((await preview(admin, ids)).status).toBe(400);
    const cash = await commit(admin, ids, { payment: 'cash' });
    expect(cash.r.status, JSON.stringify(cash.r.body)).toBe(200);
    expect(cash.p.body).toMatchObject({ payment: 'cash', totalPaise: 236 * RS, walletBalancePaise: null });
    expect(
      await h.db
        .collection('payments')
        .countDocuments({ subscriberId: { $in: ids.map((x) => new ObjectId(x)) }, method: 'cash' }),
    ).toBe(2);
    expect((await preview(admin, ids, { payment: 'none' })).status).toBe(400);
    const many = Array.from({ length: 51 }, () => new ObjectId().toHexString());
    expect((await preview(admin, many, { payment: 'none', note: 'Outage credit' })).status).toBe(400);
    const comp = [await customer(null)];
    const free = await commit(admin, comp, { payment: 'none', note: 'Outage credit' });
    expect(free.r.status).toBe(200);
    expect(free.p.body.totalPaise).toBe(0);
    expect((await counts(comp)).invoices).toBe(0);
    expect((await preview(l2User, comp, { payment: 'cash' })).status).toBe(403);
  });
});

describe('reseller app API mirror', () => {
  it('preview and commit with Idempotency-Key; the money cap checks the whole total first (429), counts after', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Bulk app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const kid = k.client._id.toHexString();
    await setMoneyCap(h.db, kid, 250 * RS);
    const call = (url: string, payload: object, headers: Record<string, string> = {}) =>
      h.app.inject({
        method: 'POST',
        url: `/api/v1/integrations/reseller/${url}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${k.key}`,
          'x-reseller-id': id.l2!,
          'x-actor-id': 'agent-1',
          'x-actor-name': 'Test Agent',
          ...headers,
        },
        payload,
      });
    const counter = async () =>
      (await h.db.collection('rate_limits').findOne({ _id: `integration:money:${kid}` as never }))?.count ??
      0;
    const go = async (ids: string[]) => {
      const p = await call('recharges/bulk/preview', { subscriberIds: ids });
      expect(p.statusCode, p.body).toBe(200);
      const pb = JSON.parse(p.body) as { totalPaise: number; previewHash: string };
      return call(
        'recharges/bulk',
        { subscriberIds: ids, previewTotalPaise: pb.totalPaise, previewHash: pb.previewHash },
        K(),
      );
    };
    const three = [await customer(id.l3!), await customer(id.l3!), await customer(id.l3!)];
    const over = await go(three);
    expect(over.statusCode).toBe(429);
    expect(JSON.parse(over.body).error.code).toBe('MONEY_CAP_EXCEEDED');
    expect((await counts(three)).recharges).toBe(0);
    expect(await counter()).toBe(0);
    const two = await go(three.slice(0, 2));
    expect(two.statusCode, two.body).toBe(200);
    expect(await counter()).toBe(200 * RS);
    const noKey = await call('recharges/bulk', {
      subscriberIds: [three[2]],
      previewTotalPaise: 0,
      previewHash: '0'.repeat(64),
    });
    expect(noKey.statusCode).toBe(400);
  });
});
