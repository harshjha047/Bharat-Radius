import { ObjectId } from 'mongodb';
import writeXlsxFile from 'write-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc, OutboxDoc, ResellerDoc, SubscriberDoc, WalletDoc } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { XLSX_MIME } from '../src/subscribers/excel.js';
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

// "Cancel plan" at any reseller level, and who may change a customer's expiry date by hand.
const CANCEL = 'subscribers.cancel_plan';
const RS = 100;
const DAY = 86_400_000;
const REASON = 'customer is moving house';

let h: Harness;
let tenant: ObjectId;
let admin: Client;
let apiKey: string;
/** a1 → a2 → a3 is one branch; b1 another. */
type Key = 'a1' | 'a2' | 'a3' | 'b1';
const id = {} as Record<'plan' | Key, string>;
const as = {} as Record<Key, Client>;
let n = 0;

const oid = (s: string) => new ObjectId(s);
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();
const key = () => ({ 'idempotency-key': `cancel-test-${Date.now()}-${n++}` });
const sub = async (s: string) =>
  (await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: oid(s) }))!;
const setSub = (s: string, set: object, unset: object = {}) =>
  h.db.collection('subscribers').updateOne({ _id: oid(s) }, { $set: set, $unset: unset });
const mine = async (c: Client) => (await c.req('GET', '/api/v1/auth/me')).body.permissions as string[];
const detail = async (r: string) => (await admin.req('GET', `/api/v1/resellers/${r}`)).body;
const audits = (s: string, action = 'subscriber.cancel_plan') =>
  h.db.collection<AuditLogDoc>('audit_logs').find({ action, 'entity.id': s }).toArray();
/** Everything about money: a cancel must leave it exactly as it was. */
const money = async () => ({
  wallets: await h.db.collection<WalletDoc>('wallets').find({ tenantId: tenant }).toArray(),
  txns: await h.db.collection('wallet_txns').countDocuments({}),
  invoices: await h.db.collection('invoices').countDocuments({}),
  creditNotes: await h.db.collection('credit_notes').countDocuments({}),
  payments: await h.db.collection('payments').countDocuments({}),
  recharges: await h.db.collection('recharges').find({}).toArray(),
});

async function tick(by: Client, r: string, on: boolean) {
  const rest = ((await detail(r)).permissions as string[]).filter((p) => p !== CANCEL);
  return by.req('PATCH', `/api/v1/resellers/${r}`, { permissions: on ? [...rest, CANCEL] : rest });
}
/** Gives the whole branch the tick, or only its first `levels` levels. */
async function tickBranch(levels: number) {
  expect((await tick(admin, id.a1, false)).status).toBe(200);
  for (const k of (['a1', 'a2', 'a3'] as const).slice(0, levels))
    expect((await tick(admin, id[k], true)).status).toBe(200);
}
async function customer(resellerId: string | null, extra: object = {}) {
  const r = await admin.req('POST', '/api/v1/subscribers', {
    username: `cancel${n++}`,
    name: 'Test Customer',
    phone: '9876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.plan,
    expiresAt: inDays(10),
    resellerId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const cancel = (by: Client, s: string, reason: unknown = REASON, headers = {}) =>
  by.req('POST', `/api/v1/subscribers/${s}/cancel-plan`, { reason }, headers);
const patch = (by: Client, s: string, body: object, headers = {}) =>
  by.req('PATCH', `/api/v1/subscribers/${s}`, body, headers);
const recharge = (by: Client, subscriberId: string, extra: object = {}) =>
  by.req('POST', '/api/v1/recharges', { subscriberId, ...extra }, key());
const app = async (r: string, method: 'POST' | 'PATCH', url: string, payload: object) => {
  const res = await h.app.inject({
    method,
    url: `/api/v1/integrations/reseller/${url}`,
    headers: {
      host: HOST,
      authorization: `Bearer ${apiKey}`,
      'x-actor-id': 'agent-1',
      'x-actor-name': 'Test Agent',
      'x-reseller-id': r,
    },
    payload,
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};
/** Refused, and the customer stays exactly as it was. */
async function refused(
  s: string,
  call: () => Promise<{ status: number; body: Record<string, any> }>,
  status: number,
  why?: RegExp,
) {
  const before = await sub(s);
  const r = await call();
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  if (why) expect(r.body.error.message).toMatch(why);
  expect(await sub(s)).toEqual(before);
}

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'cancels', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@cancel.test',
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
      email: `${k}@cancel.test`,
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
  await selectPlans(h.db, [id.a1, id.a2, id.a3, id.b1]);
  for (const to of ['a2', 'a3'] as const) {
    const w = (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(id[to]) }))!;
    const r = await as.a1.req(
      'POST',
      '/api/v1/wallets/transfer',
      { toWalletId: w._id.toHexString(), amountPaise: 50_000 * RS },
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
  await h?.close();
});

describe('who can be given Cancel plan', () => {
  it('is off by default at every level, and off means refused', async () => {
    const c = await customer(id.a3);
    for (const k of ['a1', 'a2', 'a3'] as const) {
      expect(await mine(as[k])).not.toContain(CANCEL);
      await refused(c, () => cancel(as[k], c), 403);
    }
  });

  it('a parent without it cannot give it, and nor can ISP staff below such a parent', async () => {
    expect((await detail(id.a2)).grantablePermissions).not.toContain(CANCEL);
    expect((await tick(as.a1, id.a2, true)).status).toBe(400);
    expect((await tick(admin, id.a2, true)).status).toBe(400);
  });

  it('is never inherited: each level needs its own tick, and with it can cancel', async () => {
    for (const [k, by] of [
      ['a1', admin],
      ['a2', as.a1],
      ['a3', as.a2],
    ] as const) {
      expect(await mine(as[k])).not.toContain(CANCEL);
      expect((await cancel(as[k], await customer(id.a3))).status).toBe(403);
      expect((await tick(by, id[k], true)).status).toBe(200);
      expect(await mine(as[k])).toContain(CANCEL);
      expect((await cancel(as[k], await customer(id.a3))).status).toBe(200);
    }
  });

  it('removing it from level 1 takes it from everyone below, and giving it back does not', async () => {
    await tickBranch(3);
    expect((await tick(admin, id.a1, false)).status).toBe(200);
    const c = await customer(id.a3);
    for (const k of ['a1', 'a2', 'a3'] as const) {
      expect((await cancel(as[k], c)).status).toBe(403);
      const r = await h.db.collection<ResellerDoc>('resellers').findOne({ _id: oid(id[k]) });
      expect(r!.permissions).not.toContain(CANCEL);
    }
    expect((await tick(admin, id.a1, true)).status).toBe(200);
    expect(await mine(as.a2)).not.toContain(CANCEL);
    expect(await mine(as.a3)).not.toContain(CANCEL);
  });

  it('a tick left on a reseller moved below level 1 does not come alive with its new parent’s', async () => {
    const add = async (name: string) =>
      (await admin.req('POST', '/api/v1/resellers', { name, ownerName: 'Owner' })).body.id as string;
    const moved = await add('Moved');
    const parent = await add('New parent');
    expect((await tick(admin, moved, true)).status).toBe(200);
    const m = await admin.req('POST', `/api/v1/resellers/${moved}/move`, { parentId: parent });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect((await tick(admin, parent, true)).status).toBe(200);
    expect((await detail(moved)).permissions).not.toContain(CANCEL);
  });
});

describe('cancelling', () => {
  beforeAll(() => tickBranch(3));

  it('ends the period now, disconnects, and changes nothing else; no money moves', async () => {
    const c = await customer(id.a2, { network: { staticIp: '198.51.100.20' } });
    expect((await recharge(as.a2, c)).status).toBe(200);
    const before = await sub(c);
    const was = await money();
    await h.db.collection('outbox').deleteMany({});
    const t0 = Date.now();
    const r = await cancel(as.a2, c);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ id: c, status: 'active', radiusState: 'expired', planId: id.plan });
    const after = await sub(c);
    expect(after.expiresAt!.getTime()).toBeGreaterThanOrEqual(t0);
    expect(after.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const moving = ['expiresAt', 'version', 'updatedAt', 'updatedBy', 'syncStatus'];
    const rest = (d: SubscriberDoc) =>
      Object.fromEntries(Object.entries(d).filter(([k]) => !moving.includes(k)));
    expect(rest(after)).toEqual(rest(before));
    expect(await money()).toEqual(was);
    const out = await h.db
      .collection<OutboxDoc>('outbox')
      .find({ entityId: oid(c) })
      .toArray();
    expect(out.map((o) => o.coa?.action)).toEqual(['disconnect']);
  });

  it('own customer and a sub-reseller’s customer yes; above it and another branch no', async () => {
    for (const [k, owner] of [
      ['a1', 'a1'],
      ['a1', 'a3'],
      ['a2', 'a2'],
      ['a2', 'a3'],
      ['a3', 'a3'],
    ] as const)
      expect((await cancel(as[k], await customer(id[owner]))).status, `${k} → ${owner}`).toBe(200);
    expect((await tick(admin, id.b1, true)).status).toBe(200);
    const [direct, a2s, a3s] = [await customer(null), await customer(id.a2), await customer(id.a3)];
    await refused(direct, () => cancel(as.a1, direct), 404);
    await refused(a2s, () => cancel(as.a3, a2s), 404);
    await refused(a3s, () => cancel(as.b1, a3s), 404);
    expect((await cancel(admin, direct)).status).toBe(200);
  });

  it('needs a reason of 5 to 200 characters', async () => {
    const c = await customer(id.a3);
    for (const bad of [undefined, '', 'no', '  abc   ', 'x'.repeat(201)])
      await refused(c, () => cancel(as.a3, c, bad ?? null), 400);
    expect((await cancel(as.a3, c, 'x'.repeat(200))).status).toBe(200);
  });

  it('a suspended customer stays suspended, with its reason', async () => {
    const c = await customer(id.a3);
    await setSub(c, { status: 'suspended', suspendReason: 'dues' });
    expect((await cancel(as.a2, c)).status).toBe(200);
    const s = await sub(c);
    expect(s).toMatchObject({ status: 'suspended', suspendReason: 'dues' });
    expect(s.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('refuses postpaid, terminated and no running plan with one sentence', async () => {
    const post = await customer(id.a3, { billingType: 'postpaid' });
    await refused(post, () => cancel(as.a2, post), 409, /postpaid/i);
    const ended = await customer(id.a3);
    await setSub(ended, { status: 'terminated' });
    await refused(ended, () => cancel(as.a2, ended), 409, /terminated/);
    const expired = await customer(id.a3, { expiresAt: inDays(-1) });
    await refused(expired, () => cancel(as.a2, expired), 409, /no running plan/);
    const none = await customer(id.a3);
    await setSub(none, {}, { planId: '' });
    await refused(none, () => cancel(as.a2, none), 409, /no running plan/);
  });

  it('two at once: one cancels, one is refused, one audit entry', async () => {
    const c = await customer(id.a3);
    const rs = await Promise.all([cancel(as.a2, c), cancel(as.a3, c)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await audits(c)).toHaveLength(1);
  });

  it('the audit log keeps who, when, the reason and the old expiry', async () => {
    const c = await customer(id.a3);
    const old = (await sub(c)).expiresAt!;
    const t0 = Date.now();
    expect((await cancel(as.a2, c, `  ${REASON}  `)).status).toBe(200);
    const [a] = await audits(c);
    expect(a).toMatchObject({
      actor: { type: 'reseller', name: 'a2' },
      before: { expiresAt: old.toISOString() },
      after: { expiresAt: (await sub(c)).expiresAt!.toISOString(), reason: REASON },
    });
    expect(a!.createdAt.getTime()).toBeGreaterThanOrEqual(t0);
    expect(Object.keys(a!.after!).sort()).toEqual(['expiresAt', 'reason']);
  });

  it('a later recharge starts a new period from that day', async () => {
    const c = await customer(id.a3, { expiresAt: inDays(200) });
    expect((await cancel(as.a2, c)).status).toBe(200);
    const t0 = Date.now();
    const r = await recharge(as.a3, c);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(new Date(r.body.periodStart).getTime()).toBeGreaterThanOrEqual(t0);
    const days = ((await sub(c)).expiresAt!.getTime() - t0) / DAY;
    expect(days).toBeGreaterThan(28.9);
    expect(days).toBeLessThanOrEqual(30);
  });

  it('staff can still refund the recharge afterwards: the wallet is credited and the plan stays ended', async () => {
    const c = await customer(id.a3);
    const rc = await recharge(as.a3, c);
    expect((await cancel(as.a2, c)).status).toBe(200);
    const ended = (await sub(c)).expiresAt;
    const bal = async () =>
      (await h.db.collection<WalletDoc>('wallets').findOne({ ownerId: oid(id.a3) }))!.balancePaise;
    const before = await bal();
    const r = await admin.req('POST', `/api/v1/recharges/${rc.body.id}/refund`, {
      reason: 'goodwill refund',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await bal()).toBe(before + 100 * RS);
    expect((await sub(c)).expiresAt).toEqual(ended);
  });

  it('the integration API: same permission, branch, refusals and audit', async () => {
    const c = await customer(id.a3);
    const url = `customers/${c}/cancel-plan`;
    await refused(c, () => app(id.b1, 'POST', url, { reason: REASON }), 404);
    await refused(c, () => app(id.a2, 'POST', url, { reason: 'no' }), 400);
    await tickBranch(1);
    await refused(c, () => app(id.a2, 'POST', url, { reason: REASON }), 403);
    await tickBranch(3);
    const r = await app(id.a2, 'POST', url, { reason: REASON });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.radiusState).toBe('expired');
    expect((await audits(c))[0]).toMatchObject({ actor: { type: 'integration' }, after: { reason: REASON } });
    expect((await app(id.a2, 'POST', url, { reason: REASON })).status).toBe(409);
  });
});

describe('the expiry date by hand', () => {
  const DATE = /expiry date/i;

  it('auth/me tells the form who is below level 1', async () => {
    const below = async (c: Client, headers = {}) =>
      (await c.req('GET', '/api/v1/auth/me', undefined, headers)).body.belowLevel1;
    expect(await below(admin)).toBe(false);
    expect(await below(as.a1)).toBe(false);
    expect(await below(as.a2)).toBe(true);
    expect(await below(as.a3)).toBe(true);
    expect(await below(admin, { 'x-view-as': id.a3 })).toBe(true);
  });

  it('below level 1: cannot extend, shorten or clear it, with or without the tick, in the panel or the API', async () => {
    const c = await customer(id.a3);
    for (const levels of [3, 0]) {
      await tickBranch(levels);
      for (const expiresAt of [inDays(40), inDays(2), inDays(-2), null]) {
        for (const k of ['a2', 'a3'] as const) {
          await refused(c, () => patch(as[k], c, { expiresAt }), 403, DATE);
          await refused(c, () => patch(as[k], c, { name: 'Changed Too', expiresAt }), 403, DATE);
          await refused(c, () => app(id[k], 'PATCH', `customers/${c}`, { expiresAt }), 403, DATE);
        }
        await refused(c, () => patch(admin, c, { expiresAt }, { 'x-view-as': id.a3 }), 403, DATE);
      }
    }
  });

  it('below level 1: a normal edit still works, also when the app sends the same date back', async () => {
    const c = await customer(id.a3);
    const old = (await sub(c)).expiresAt!;
    for (const k of ['a2', 'a3'] as const) {
      const r = await patch(as[k], c, { name: `Name by ${k}`, phone: '9876500000' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const same = { name: `App by ${k}`, expiresAt: old.toISOString() };
      expect((await app(id[k], 'PATCH', `customers/${c}`, same)).status).toBe(200);
    }
    expect(await sub(c)).toMatchObject({ name: 'App by a3', expiresAt: old });
  });

  it('level 1 without the tick: extends, but cannot shorten or clear the plan', async () => {
    await tickBranch(0);
    const c = await customer(id.a3);
    expect((await patch(as.a1, c, { expiresAt: inDays(40) })).status).toBe(200);
    await refused(c, () => patch(as.a1, c, { expiresAt: inDays(20) }), 403, /Cancel plan/);
    await refused(c, () => patch(as.a1, c, { planId: null }), 403, /Cancel plan/);
    await refused(c, () => app(id.a1, 'PATCH', `customers/${c}`, { expiresAt: inDays(20) }), 403);
    expect((await patch(as.a1, c, { name: 'New Name' })).status).toBe(200);
  });

  it('level 1 with the tick, and ISP Admin: shorten and clear the plan too', async () => {
    await tickBranch(1);
    for (const by of [as.a1, admin]) {
      const c = await customer(id.a3);
      expect((await patch(by, c, { expiresAt: inDays(5) })).status).toBe(200);
      expect((await patch(by, c, { expiresAt: inDays(50) })).status).toBe(200);
      expect((await patch(by, c, { planId: null })).status).toBe(200);
    }
  });

  it('ISP staff without it (Support): extend yes, shorten no', async () => {
    const support = await signIn(
      h,
      await seedUser(h, {
        tenantId: tenant,
        email: 'support@cancel.test',
        roles: [await roleId(h.db, 'Support')],
      }),
    );
    const c = await customer(id.a3);
    expect((await patch(support, c, { expiresAt: inDays(40) })).status).toBe(200);
    await refused(c, () => patch(support, c, { expiresAt: inDays(20) }), 403, /Cancel plan/);
    await refused(c, () => cancel(support, c), 403);
  });

  it('below level 1 the plan of a customer is cleared only with the tick', async () => {
    const c = await customer(id.a3);
    await tickBranch(1);
    await refused(c, () => patch(as.a2, c, { planId: null }), 403, /Cancel plan/);
    await tickBranch(2);
    expect((await patch(as.a2, c, { planId: null })).status).toBe(200);
  });

  it('Excel cannot change it: an existing username is refused, and only level 1 can import at all', async () => {
    const c = await customer(id.a3);
    const username = (await sub(c)).username!;
    await h.db.collection('resellers').updateOne({ _id: oid(id.a1) }, { $set: { importEnabled: true } });
    const row: Record<string, string> = {
      username,
      name: 'Test Customer',
      phone: '9876543210',
      address_line1: '1 Main Rd',
      city: 'Delhi',
      state: 'Delhi',
      pincode: '110001',
      expires_on: '2099-12-31',
    };
    const file = await writeXlsxFile([Object.keys(row), Object.values(row)]).toBuffer();
    const type = { 'content-type': XLSX_MIME };
    const upload = (by: Client) => by.req('POST', '/api/v1/subscribers/import', file, type);
    for (const k of ['a2', 'a3'] as const) await refused(c, () => upload(as[k]), 403);
    const before = await sub(c);
    const r = await upload(as.a1);
    expect(r.body, JSON.stringify(r.body)).toMatchObject({ status: 'rejected' });
    expect(r.body.errors[0]).toMatchObject({ column: 'username', message: 'Already used by a subscriber' });
    expect(await sub(c)).toEqual(before);
  });

  it('creating a customer stays as it is: a level 3 reseller still sets the first date', async () => {
    const r = await as.a3.req('POST', '/api/v1/subscribers', {
      username: `cancel${n++}`,
      name: 'Test Customer',
      phone: '9876543210',
      address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
      planId: id.plan,
      expiresAt: inDays(12),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.expiresAt).not.toBeNull();
  });
});
