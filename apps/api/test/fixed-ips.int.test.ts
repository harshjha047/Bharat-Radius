import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboxDoc, SubscriberDoc } from '@isp/db-mongo';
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

/** Per-router address pools, part (b): fixed public IPs (docs/design/per-router-ip-pools.md). Synthetic data. */
let h: Harness;
let admin: Client;
let rUser: Client;
let tenant: ObjectId;
const id: Record<string, string> = {};
const N = '/api/v1/nas';
const S = '/api/v1/subscribers';
const subs = () => h.db.collection<SubscriberDoc>('subscribers');
const plan = (name: string, extra: object = {}) => ({
  name,
  downloadKbps: 50_000,
  uploadKbps: 20_000,
  pricePaise: 49_900,
  ...extra,
});
let n = 0;
/** A subscriber on the fixed plan (direct ISP customer unless a reseller is given). */
async function customer(resellerId?: string): Promise<string> {
  const sid = await seedSubscriber(h, tenant, `fx-${n++}`);
  await subs().updateOne(
    { _id: sid },
    {
      $set: {
        planId: new ObjectId(id.fixedPlan),
        expiresAt: new Date(Date.now() + 86_400_000),
        ...(resellerId ? { resellerId: new ObjectId(resellerId) } : {}),
      },
    },
  );
  return sid.toHexString();
}
const assign = (c: Client, sid: string, body: Record<string, unknown>) =>
  c.req('POST', `${S}/${sid}/fixed-ip`, body);
const ipOf = async (sid: string) => (await subs().findOne({ _id: new ObjectId(sid) }))?.network;

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'fixedips', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@fx.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  id.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Fibre One', ownerName: 'Om' })).body.id;
  const u = await seedUser(h, {
    tenantId: tenant,
    email: 'owner@fx-r1.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(id.r1) } });
  rUser = await signIn(h, u);
  for (const [k, ip, owner] of [
    ['a', '192.0.2.11', undefined],
    ['r', '192.0.2.12', id.r1],
  ] as const) {
    const r = await admin.req('POST', N, {
      name: `Router ${k}`,
      ip,
      ...(owner ? { resellerId: owner } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
  }
  id.fixedPlan = (
    await admin.req('POST', '/api/v1/plans', plan('Fixed', { addressType: 'public_fixed' }))
  ).body.id;
  id.privPlan = (
    await admin.req('POST', '/api/v1/plans', plan('Private', { addressType: 'private_dynamic' }))
  ).body.id;
  await selectPlans(h.db, [id.r1!], ['Fixed', 'Private']);
});
afterAll(() => h?.close());

describe('fixed pools', () => {
  it('are public only, never default, never pushed to the router', async () => {
    expect(
      (
        await admin.req('POST', `${N}/${id.a}/pools`, {
          name: 'fx-priv',
          cidr: '10.40.0.0/24',
          tag: 'private',
          use: 'fixed',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.req('POST', `${N}/${id.a}/pools`, {
          name: 'fx-def',
          cidr: '203.0.113.64/28',
          use: 'fixed',
          default: true,
        })
      ).status,
    ).toBe(400);
    const p = await admin.req('POST', `${N}/${id.a}/pools`, {
      name: 'fx-a',
      cidr: '203.0.113.0/27',
      use: 'fixed',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body).toMatchObject({ use: 'fixed', tag: 'public', sync: null });
    id.poolA = p.body.id;
    expect(
      (await admin.req('POST', `${N}/${id.a}/pools`, { name: 'dyn-a', cidr: '100.64.40.0/24' })).status,
    ).toBe(201);
    const script = (await admin.req('GET', `${N}/${id.a}/pools/script`)).raw.toString('utf8');
    expect(script).toContain('dyn-a');
    expect(script).not.toContain('fx-a');
    const names = (await admin.req('GET', '/api/v1/ip-pools/names')).body.map(
      (x: { name: string }) => x.name,
    );
    expect(names).not.toContain('fx-a');
  });
});

describe('assign and release', () => {
  it('next free, chosen, duplicates, outside the pool, plan not fixed; disconnect queued; audited', async () => {
    const s1 = await customer();
    const r = await assign(admin, s1, { nasId: id.a });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.network).toMatchObject({ staticIp: '203.0.113.1', fixedNasId: id.a });
    expect(
      await h.db
        .collection<OutboxDoc>('outbox')
        .countDocuments({ entityId: new ObjectId(s1), entity: 'subscriber' }),
    ).toBe(1);
    expect(
      await h.db
        .collection('audit_logs')
        .countDocuments({ action: 'subscriber.fixed_ip_assign', 'entity.id': s1 }),
    ).toBe(1);

    const s2 = await customer();
    expect((await assign(admin, s2, { nasId: id.a, address: '203.0.113.20' })).body.network.staticIp).toBe(
      '203.0.113.20',
    );
    const s3 = await customer();
    const dup = await assign(admin, s3, { nasId: id.a, address: '203.0.113.20' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toContain('fx-');
    expect((await assign(admin, s3, { nasId: id.a, address: '198.51.100.7' })).status).toBe(400);
    const free = await admin.req('GET', `${N}/${id.a}/fixed-ips/free?limit=3`);
    expect(free.body.items.map((x: { address: string }) => x.address)).toEqual([
      '203.0.113.2',
      '203.0.113.3',
      '203.0.113.4',
    ]);

    const other = (await seedSubscriber(h, tenant, `fx-other-${n++}`)).toHexString();
    await subs().updateOne({ _id: new ObjectId(other) }, { $set: { planId: new ObjectId(id.privPlan) } });
    expect((await assign(admin, other, { nasId: id.a })).status).toBe(409);

    const rel = await admin.req('DELETE', `${S}/${s1}/fixed-ip`);
    expect(rel.status, JSON.stringify(rel.body)).toBe(200);
    expect(rel.body.network).toMatchObject({ staticIp: null, fixedNasId: null });
    expect((await assign(admin, s3, { nasId: id.a })).body.network.staticIp).toBe('203.0.113.1');
  });

  it('20 assigns at once get 20 different addresses', async () => {
    const many = await Promise.all(Array.from({ length: 20 }, () => customer()));
    const res = await Promise.all(many.map((s) => assign(admin, s, { nasId: id.a })));
    expect(res.map((r) => r.status)).toEqual(Array(20).fill(201));
    const ips = res.map((r) => r.body.network.staticIp as string);
    expect(new Set(ips).size).toBe(20);
  });

  it('released on a plan of another kind, a move to another reseller, a recharge onto another kind, and delete', async () => {
    const byPlan = await customer();
    await assign(admin, byPlan, { nasId: id.a });
    await admin.req('PATCH', `${S}/${byPlan}`, { planId: id.privPlan });
    expect((await ipOf(byPlan))?.staticIp).toBeUndefined();

    const byMove = await customer();
    await assign(admin, byMove, { nasId: id.a });
    const mv = await admin.req('PATCH', `${S}/${byMove}`, { resellerId: id.r1 });
    expect(mv.status, JSON.stringify(mv.body)).toBe(200);
    expect(await ipOf(byMove)).not.toHaveProperty('fixedPoolId');

    const byRecharge = await customer();
    await assign(admin, byRecharge, { nasId: id.a });
    const rc = await admin.req(
      'POST',
      '/api/v1/recharges',
      { subscriberId: byRecharge, planId: id.privPlan, payment: 'none' },
      { 'idempotency-key': `fx-rc-${Date.now()}` },
    );
    expect(rc.status, JSON.stringify(rc.body)).toBe(200);
    expect(await ipOf(byRecharge)).not.toHaveProperty('staticIp');

    const byDelete = await customer();
    const ip = (await assign(admin, byDelete, { nasId: id.a })).body.network.staticIp as string;
    expect((await admin.req('DELETE', `${S}/${byDelete}`)).status).toBe(200);
    const next = await customer();
    expect((await assign(admin, next, { nasId: id.a, address: ip })).status).toBe(201);
  });

  it('a fixed pool holding addresses cannot be deleted or resized', async () => {
    expect((await admin.req('DELETE', `/api/v1/ip-pools/${id.poolA}`)).status).toBe(409);
    expect(
      (await admin.req('PATCH', `/api/v1/ip-pools/${id.poolA}`, { cidr: '203.0.113.0/28' })).status,
    ).toBe(409);
    const list = await admin.req('GET', `${N}/${id.a}/pools`);
    expect(list.body.items.find((p: { name: string }) => p.name === 'fx-a').inUse).toBeGreaterThan(20);
  });
});

describe('hand-typed static IPs', () => {
  it('are refused inside the ISP’s pools; a fixed IP is changed only from the Fixed IP card', async () => {
    const s = (await seedSubscriber(h, tenant, `fx-hand-${n++}`)).toHexString();
    const inDyn = await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '100.64.40.9' } });
    expect(inDyn.status).toBe(400);
    expect(inDyn.body.error.message).toContain('dyn-a');
    expect((await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '203.0.113.30' } })).status).toBe(
      400,
    );
    expect((await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '198.51.100.9' } })).status).toBe(
      200,
    );

    const fixed = await customer();
    await assign(admin, fixed, { nasId: id.a });
    expect(
      (await admin.req('PATCH', `${S}/${fixed}`, { network: { staticIp: '198.51.100.10' } })).status,
    ).toBe(400);
  });
});

describe('resellers', () => {
  it('assign only on their own routers and to their own customers', async () => {
    expect(
      (
        await admin.req('POST', `${N}/${id.r}/pools`, {
          name: 'fx-r',
          cidr: '198.51.100.64/28',
          use: 'fixed',
        })
      ).status,
    ).toBe(201);
    const mine = await customer(id.r1);
    expect((await assign(rUser, mine, { nasId: id.a })).status).toBe(404);
    const ok = await assign(rUser, mine, { nasId: id.r });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.network.staticIp).toBe('198.51.100.65');
    const ispCustomer = await customer();
    expect((await assign(rUser, ispCustomer, { nasId: id.r })).status).toBe(404);
    expect((await rUser.req('GET', `${N}/${id.a}/fixed-ips/free`)).status).toBe(404);
  });
});
