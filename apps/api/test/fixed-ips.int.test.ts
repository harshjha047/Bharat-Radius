import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  performRecharge,
  type BillingTenant,
  type OutboxDoc,
  type PlanDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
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
import { COLUMNS, XLSX_MIME } from '../src/subscribers/excel.js';
import { SessionsService } from '../src/sessions/sessions.js';
import { FIXED_NEEDS_ROUTER } from '../src/subscribers/fixed-ip-router.js';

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
  // Advanced addressing is per ISP (platform CLI tenant-feature); on for these tests.
  await h.db
    .collection('tenants')
    .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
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

  it('released on a plan of another kind, a move to another reseller, a recharge onto another kind, terminate, and delete', async () => {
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

    const byEnd = await customer();
    const freed = (await assign(admin, byEnd, { nasId: id.a })).body.network.staticIp as string;
    await subs().updateOne(
      { _id: new ObjectId(byEnd) },
      { $set: { 'network.fixedIpPending': { nasId: new ObjectId(id.a), at: new Date() } } },
    );
    expect((await admin.req('POST', `${S}/${byEnd}/terminate`)).status).toBe(200);
    for (const k of ['staticIp', 'fixedPoolId', 'fixedNasId', 'fixedIpPending'])
      expect(await ipOf(byEnd)).not.toHaveProperty(k);
    expect((await assign(admin, await customer(), { nasId: id.a, address: freed })).status).toBe(201);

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
  it('refused inside a public pool; a free one of a fixed pool is saved; in a private pool with a warning; checked only when changed', async () => {
    const s = (await seedSubscriber(h, tenant, `fx-hand-${n++}`)).toHexString();
    // dyn-a is a private pool on router a: allowed, with a warning naming the pool and router.
    const inPriv = await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '100.64.40.9' } });
    expect(inPriv.status, JSON.stringify(inPriv.body)).toBe(200);
    expect(inPriv.body.warnings).toEqual([
      '100.64.40.9 is inside private pool dyn-a on router Router a: that router may also hand it out',
    ]);
    // fx-a is a fixed (public) pool; pub-a a public dynamic pool.
    const inFixed = await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '203.0.113.30' } });
    expect(inFixed.status, JSON.stringify(inFixed.body)).toBe(200);
    expect(inFixed.body.warnings).toBeUndefined();
    expect(inFixed.body.network).toMatchObject({ staticIp: '203.0.113.30', fixedNasId: null });
    expect(
      (
        await admin.req('POST', `${N}/${id.a}/pools`, {
          name: 'pub-a',
          cidr: '198.18.200.0/28',
          tag: 'public',
        })
      ).status,
    ).toBe(201);
    expect(
      (await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '198.18.200.5' } })).body.error.message,
    ).toContain('public pool pub-a');
    const ok = await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '198.51.100.9' } });
    expect(ok.status).toBe(200);
    expect(ok.body.warnings).toBeUndefined();

    // An old static IP inside a public pool (from before the pool existed) never blocks other edits, nor a resend.
    await subs().updateOne({ _id: new ObjectId(s) }, { $set: { 'network.staticIp': '198.18.200.6' } });
    expect((await admin.req('PATCH', `${S}/${s}`, { name: 'Renamed' })).status).toBe(200);
    expect((await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: '198.18.200.6' } })).status).toBe(
      200,
    );

    const fixed = await customer();
    await assign(admin, fixed, { nasId: id.a });
    expect(
      (await admin.req('PATCH', `${S}/${fixed}`, { network: { staticIp: '198.51.100.10' } })).status,
    ).toBe(400);
  });

  it('report (panel API) lists static IPs inside any pool with the pool and router; read-only', async () => {
    const r = await admin.req('GET', '/api/v1/ip-pools/static-ips');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.items as {
      staticIp: string;
      pool: string;
      tag: string;
      use: string;
      router: string;
    }[];
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          staticIp: '198.18.200.6',
          pool: 'pub-a',
          tag: 'public',
          use: 'dynamic',
          router: 'Router a',
        }),
      ]),
    );
    // Addresses assigned from a fixed pool are not "typed by hand".
    expect(rows.some((x) => x.use === 'fixed')).toBe(false);
  });
});

describe('moving onto a Public fixed plan', () => {
  it('without a recent session: plan change and recharge refused, nothing charged or changed', async () => {
    const s = (await seedSubscriber(h, tenant, `fx-move-${n++}`)).toHexString();
    await subs().updateOne({ _id: new ObjectId(s) }, { $set: { planId: new ObjectId(id.privPlan) } });
    const change = await admin.req('PATCH', `${S}/${s}`, { planId: id.fixedPlan });
    expect(change.status).toBe(409);
    expect(change.body.error.message).toContain('no recent session');
    const before = await subs().findOne({ _id: new ObjectId(s) });
    const rc = await admin.req(
      'POST',
      '/api/v1/recharges',
      { subscriberId: s, planId: id.fixedPlan, payment: 'cash' },
      { 'idempotency-key': `fx-rc-none-${Date.now()}` },
    );
    expect(rc.status).toBe(409);
    expect(rc.body.error.message).toContain('no recent session');
    expect(await h.db.collection('recharges').countDocuments({ subscriberId: new ObjectId(s) })).toBe(0);
    expect(await h.db.collection('payments').countDocuments({ subscriberId: new ObjectId(s) })).toBe(0);
    expect(await h.db.collection('invoices').countDocuments({ subscriberId: new ObjectId(s) })).toBe(0);
    expect((await subs().findOne({ _id: new ObjectId(s) }))?.version).toBe(before?.version);
  });

  it('a plan change between address kinds disconnects; within the same kind it stays a speed CoA', async () => {
    const pub = (
      await admin.req('POST', '/api/v1/plans', plan('Public dyn', { addressType: 'public_dynamic' }))
    ).body.id;
    const priv2 = (
      await admin.req('POST', '/api/v1/plans', plan('Private 2', { addressType: 'private_dynamic' }))
    ).body.id;
    const s = (await seedSubscriber(h, tenant, `fx-kind-${n++}`)).toHexString();
    await subs().updateOne({ _id: new ObjectId(s) }, { $set: { planId: new ObjectId(id.privPlan) } });
    const coa = async () =>
      (
        await h.db
          .collection<OutboxDoc>('outbox')
          .find({ entity: 'subscriber', entityId: new ObjectId(s) })
          .sort({ _id: -1 })
          .limit(1)
          .next()
      )?.coa;
    await admin.req('PATCH', `${S}/${s}`, { planId: priv2 });
    expect(await coa()).toEqual({ action: 'update', reason: 'plan_change' });
    await admin.req('PATCH', `${S}/${s}`, { planId: pub });
    expect(await coa()).toEqual({ action: 'disconnect', reason: 'plan_change' });
  });

  it('the subscriber import refuses Public fixed plan rows (a new customer has no previous session)', async () => {
    const r = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const row = { name: 'Import User', address_line1: 'x', city: 'Noida', state: 'UP', pincode: '201301' };
    const file = await writeXlsxFile([
      COLUMNS.map((c) => c.key),
      r({ ...row, phone: '9000000301', username: 'fx-imp-1', plan: 'Fixed', expires_on: '2099-01-31' }),
    ] as SheetData).toBuffer();
    const res = await admin.req('POST', '/api/v1/subscribers/import?dryRun=true', file, {
      'content-type': XLSX_MIME,
      'x-file-name': 'list.xlsx',
    });
    expect(res.body.errors).toEqual([
      expect.objectContaining({
        row: 2,
        column: 'plan',
        message: expect.stringContaining('Public fixed plan'),
      }),
    ]);
  });
});

describe('the subscriber import', () => {
  it('checks static IPs like the form: refused in a public pool, a warning in a private one', async () => {
    const r = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const row = (k: number, static_ip: string) =>
      r({
        name: 'Import User',
        address_line1: 'x',
        city: 'Noida',
        state: 'UP',
        pincode: '201301',
        phone: `900000031${k}`,
        username: `fx-ip-${k}`,
        static_ip,
      });
    const file = await writeXlsxFile([
      COLUMNS.map((c) => c.key),
      row(1, '203.0.113.29'),
      row(2, '198.18.200.9'),
      row(3, '100.64.40.99'),
      row(4, '198.51.100.200'),
    ] as SheetData).toBuffer();
    const res = await admin.req('POST', '/api/v1/subscribers/import?dryRun=true', file, {
      'content-type': XLSX_MIME,
      'x-file-name': 'list.xlsx',
    });
    expect(res.body.errors, JSON.stringify(res.body)).toEqual([
      { row: 3, column: 'static_ip', message: expect.stringContaining('public pool pub-a') },
    ]);
    expect(res.body.info).toEqual([
      { row: 4, message: expect.stringContaining('100.64.40.99 is inside private pool dyn-a') },
    ]);
    expect(res.body.counts).toMatchObject({ read: 4, valid: 3 });
  });
});

describe('an address a router uses itself', () => {
  const own = {
    router: '192.0.2.11', // Router a's address
    gateway: '198.51.100.241', // its LAN gateway
    api: '198.51.100.242', // where the panel reaches its API
    interface: '198.18.99.1', // read on the router, inside its pool own-a
  };
  beforeAll(async () => {
    await h.db
      .collection('nas_devices')
      .updateOne({ _id: new ObjectId(id.a) }, { $set: { gatewayIp: own.gateway, 'api.host': own.api } });
    const p = await admin.req('POST', `${N}/${id.a}/pools`, { name: 'own-a', cidr: '198.18.99.0/29' });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    await h.db
      .collection('ip_pools')
      .updateOne({ _id: new ObjectId(p.body.id as string) }, { $set: { ownIps: [own.interface] } });
  });
  // Later tests read routers through the API login fields: leave router a without a half-made one.
  afterAll(() =>
    h.db.collection('nas_devices').updateOne({ _id: new ObjectId(id.a) }, { $unset: { api: '' } }),
  );

  it('is refused in the form, naming the router, with or without advanced addressing', async () => {
    const s = (await seedSubscriber(h, tenant, `fx-own-${n++}`)).toHexString();
    const flag = (on: boolean) =>
      h.db.collection('tenants').updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': on } });
    for (const on of [true, false]) {
      await flag(on);
      for (const ip of Object.values(own)) {
        const r = await admin.req('PATCH', `${S}/${s}`, { network: { staticIp: ip } });
        expect(r.status, ip).toBe(400);
        expect(r.body.error.message).toBe(`Router Router a uses ${ip} itself`);
        expect(r.body.error.details.issues[0].path).toBe('network.staticIp');
      }
    }
    await flag(true);
    const made = await admin.req('POST', S, {
      username: 'fx-own-new',
      name: 'Synthetic Own',
      phone: '+919000000411',
      address: { line1: '12 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
      network: { staticIp: own.router },
    });
    expect(made.status).toBe(400);
    expect(await ipOf(s)).not.toHaveProperty('staticIp');
  });

  it('is refused in the import, on its row', async () => {
    const r = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const row = (k: number, static_ip: string) =>
      r({
        name: 'Import User',
        address_line1: 'x',
        city: 'Noida',
        state: 'UP',
        pincode: '201301',
        phone: `900000032${k}`,
        username: `fx-own-imp-${k}`,
        static_ip,
      });
    const file = await writeXlsxFile([
      COLUMNS.map((c) => c.key),
      row(1, own.router),
      row(2, own.interface),
      row(3, '198.51.100.201'),
    ] as SheetData).toBuffer();
    const res = await admin.req('POST', '/api/v1/subscribers/import?dryRun=true', file, {
      'content-type': XLSX_MIME,
      'x-file-name': 'list.xlsx',
    });
    expect(res.body.errors, JSON.stringify(res.body)).toEqual([
      { row: 2, column: 'static_ip', message: `Router Router a uses ${own.router} itself` },
      { row: 3, column: 'static_ip', message: `Router Router a uses ${own.interface} itself` },
    ]);
  });

  it('a reseller is not told the name of a router that is not theirs', async () => {
    const mine = await customer(id.r1);
    const isp = await rUser.req('PATCH', `${S}/${mine}`, { network: { staticIp: own.router } });
    expect(isp.status).toBe(400);
    expect(isp.body.error.message).toBe(`A router of your ISP uses ${own.router} itself`);
    const theirs = await rUser.req('PATCH', `${S}/${mine}`, { network: { staticIp: '192.0.2.12' } });
    expect(theirs.body.error.message).toBe('Router Router r uses 192.0.2.12 itself');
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
    // Router a is the ISP's and none of the reseller's customers has used it yet: not even visible (404).
    expect((await assign(rUser, mine, { nasId: id.a })).status).toBe(404);
    const ok = await assign(rUser, mine, { nasId: id.r });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.network.staticIp).toBe('198.51.100.65');
    const ispCustomer = await customer();
    expect((await assign(rUser, ispCustomer, { nasId: id.r })).status).toBe(404);
    expect((await rUser.req('GET', `${N}/${id.a}/fixed-ips/free`)).status).toBe(404);
  });
});

describe('create on a Public fixed plan', () => {
  const body = (username: string, extra: object = {}) => ({
    username,
    name: 'Synthetic Fixed',
    phone: '+919000000401',
    address: { line1: '12 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    planId: id.fixedPlan,
    ...extra,
  });

  it('needs a router (same message as the import); takes the next free address in the same insert', async () => {
    const none = await admin.req('POST', S, body('fx-new-1'));
    expect(none.status).toBe(409);
    expect(none.body.error.message).toBe(FIXED_NEEDS_ROUTER);
    expect(await subs().countDocuments({ username: 'fx-new-1' })).toBe(0);

    const ok = await admin.req('POST', S, body('fx-new-2', { routerId: id.a }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.network.fixedNasId).toBe(id.a);
    expect(ok.body.network.staticIp).toMatch(/^203\.0\.113\./);
    const doc = await subs().findOne({ username: 'fx-new-2' });
    expect(doc?.network.fixedPoolId?.toHexString()).toBe(id.poolA);

    expect(
      (
        await admin.req(
          'POST',
          S,
          body('fx-new-3', { routerId: id.a, network: { staticIp: '198.51.100.20' } }),
        )
      ).status,
    ).toBe(409);
  });

  it('30 saved at the same moment, with fixed IPs being assigned too: each gets its own next free address', async () => {
    const n = await admin.req('POST', N, { name: 'Router many', ip: '192.0.2.14' });
    const pool = await admin.req('POST', `${N}/${n.body.id}/pools`, {
      name: 'fx-many',
      cidr: '198.18.77.0/26',
      use: 'fixed',
    });
    expect(pool.status, JSON.stringify(pool.body)).toBe(201);
    const waiting = await Promise.all(Array.from({ length: 5 }, () => customer()));
    const [made, given] = await Promise.all([
      Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          admin.req('POST', S, body(`fx-many-${i}`, { routerId: n.body.id })),
        ),
      ),
      Promise.all(waiting.map((s) => assign(admin, s, { nasId: n.body.id }))),
    ]);
    expect(
      made.map((r) => r.status),
      JSON.stringify(made.find((r) => r.status !== 201)?.body),
    ).toEqual(Array(30).fill(201));
    expect(given.map((r) => r.status)).toEqual(Array(5).fill(201));
    const last = [...made, ...given]
      .map((r) => Number((r.body.network.staticIp as string).split('.')[3]))
      .sort((a, b) => a - b);
    // No address twice and none skipped.
    expect(last).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
  });

  it('a reseller picks only a router it manages', async () => {
    const other = await rUser.req('POST', S, body('fx-new-r1', { routerId: id.a }));
    expect(other.status).toBe(409);
    expect(other.body.error.message).toBe('That router is not one you manage.');
    const own = await rUser.req('POST', S, body('fx-new-r2', { routerId: id.r }));
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(own.body.network.fixedNasId).toBe(id.r);
  });
});

describe('paid online while the fixed pools are full (race path)', () => {
  it('recharges anyway, marks the customer for the staff alert and texts the owning reseller', async () => {
    const empty = await admin.req('POST', N, { name: 'Router empty', ip: '192.0.2.13' });
    expect(empty.status).toBe(201);
    await h.db
      .collection('resellers')
      .updateOne({ _id: new ObjectId(id.r1) }, { $set: { phone: '+919000000501' } });
    const s = await customer(id.r1);
    await subs().updateOne({ _id: new ObjectId(s) }, { $set: { planId: new ObjectId(id.privPlan) } });
    const sub = (await subs().findOne({ _id: new ObjectId(s) }))!;
    const fixedPlan = (await h.db.collection<PlanDoc>('plans').findOne({ _id: new ObjectId(id.fixedPlan) }))!;
    const tenantDoc = (await h.db.collection<BillingTenant>('tenants').findOne({ _id: tenant }))!;
    await h.client.withSession((session) =>
      session.withTransaction(() =>
        performRecharge(h.db, session, {
          tenant: tenantDoc,
          subscriber: sub,
          plan: fixedPlan,
          channel: 'online',
          customerPricePaise: 49_900,
          invoice: false,
          idempotencyKey: `fx-race-${s}`,
          actor: 'system',
          fixedNasId: new ObjectId(empty.body.id),
          alreadyPaid: true,
        }),
      ),
    );
    const after = (await subs().findOne({ _id: new ObjectId(s) }))!;
    expect(after.planId?.toHexString()).toBe(id.fixedPlan);
    expect(after.network.staticIp).toBeUndefined();
    expect(after.network.fixedIpPending?.nasId?.toHexString()).toBe(empty.body.id);
    const sms = await h.db.collection('notifications').findOne({ templateKey: 'fixed_ip_pending' });
    expect(sms).toMatchObject({
      to: '+919000000501',
      vars: [`${sub.customerNo} (${sub.username})`, 'Router empty'],
    });
    // Terminated: recorded, but no address is taken or waited for.
    const ended = await customer(id.r1);
    await subs().updateOne(
      { _id: new ObjectId(ended) },
      { $set: { planId: new ObjectId(id.privPlan), status: 'terminated' } },
    );
    const endedSub = (await subs().findOne({ _id: new ObjectId(ended) }))!;
    await h.client.withSession((session) =>
      session.withTransaction(() =>
        performRecharge(h.db, session, {
          tenant: tenantDoc,
          subscriber: endedSub,
          plan: fixedPlan,
          channel: 'online',
          customerPricePaise: 49_900,
          invoice: false,
          idempotencyKey: `fx-ended-${ended}`,
          actor: 'system',
          fixedNasId: new ObjectId(id.a),
          alreadyPaid: true,
        }),
      ),
    );
    const endedAfter = (await subs().findOne({ _id: new ObjectId(ended) }))!;
    expect(endedAfter.status).toBe('terminated');
    expect(endedAfter.network.staticIp).toBeUndefined();
    expect(endedAfter.network.fixedIpPending).toBeUndefined();
    // Not paid yet (staff recharge, payment link): refused instead, before anything is written.
    const s2 = await customer(id.r1);
    await subs().updateOne({ _id: new ObjectId(s2) }, { $set: { planId: new ObjectId(id.privPlan) } });
    const sub2 = (await subs().findOne({ _id: new ObjectId(s2) }))!;
    await expect(
      h.client.withSession((session) =>
        session.withTransaction(() =>
          performRecharge(h.db, session, {
            tenant: tenantDoc,
            subscriber: sub2,
            plan: fixedPlan,
            channel: 'staff',
            customerPricePaise: 49_900,
            invoice: false,
            idempotencyKey: `fx-race-${s2}`,
            actor: 'system',
            fixedNasId: new ObjectId(empty.body.id),
          }),
        ),
      ),
    ).rejects.toThrow(/No free address/);
    expect(await h.db.collection('recharges').countDocuments({ subscriberId: sub2._id })).toBe(0);
  });
});

// The router of the last session needs RADIUS accounting rows (CI's PostgreSQL).
describe.skipIf(!process.env.RADIUS_ADMIN_URL)(
  'moving onto a Public fixed plan with a recent session',
  () => {
    it('plan change and recharge take the next free address from the last router; reseller scope; full pool refused', async () => {
      const run = randomBytes(3).toString('hex');
      const pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
      try {
        const tid = (
          await pgAdmin.query<{ id: number }>(
            'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
            [tenant.toHexString(), `fixedips${run}`],
          )
        ).rows[0]!.id;
        const lastLogin = async (username: string, nasIp: string) =>
          pgAdmin.query(
            `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime)
           VALUES ($1, 'x', $2, $3, $4, now() - interval '2 hours', now() - interval '1 hour', now() - interval '1 hour')`,
            [tid, randomBytes(8).toString('hex'), username, nasIp],
          );
        const onPriv = async (resellerId?: string) => {
          const u = `fx-last-${n++}`;
          const s = (await seedSubscriber(h, tenant, u)).toHexString();
          await subs().updateOne(
            { _id: new ObjectId(s) },
            {
              $set: {
                planId: new ObjectId(id.privPlan),
                expiresAt: new Date(Date.now() + 86_400_000),
                ...(resellerId ? { resellerId: new ObjectId(resellerId) } : {}),
              },
            },
          );
          return { s, u };
        };

        const a = await onPriv();
        await lastLogin(a.u, '192.0.2.11');
        const moved = await admin.req('PATCH', `${S}/${a.s}`, { planId: id.fixedPlan });
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        expect(moved.body.network.fixedNasId).toBe(id.a);
        expect(moved.body.network.staticIp).toMatch(/^203\.0\.113\./);

        const b = await onPriv();
        await lastLogin(b.u, '192.0.2.11');
        const rc = await admin.req(
          'POST',
          '/api/v1/recharges',
          { subscriberId: b.s, planId: id.fixedPlan, payment: 'cash' },
          { 'idempotency-key': `fx-rc-last-${run}` },
        );
        expect(rc.status, JSON.stringify(rc.body)).toBe(200);
        const after = await subs().findOne({ _id: new ObjectId(b.s) });
        expect(after?.network.fixedNasId?.toHexString()).toBe(id.a);
        expect(after?.planId?.toHexString()).toBe(id.fixedPlan);

        // A reseller whose customer last logged in through an ISP router it does not manage.
        const r = await onPriv(id.r1);
        await lastLogin(r.u, '192.0.2.11');
        const denied = await rUser.req('PATCH', `${S}/${r.s}`, { planId: id.fixedPlan });
        expect(denied.status).toBe(409);
        expect(denied.body.error.message).toContain('which you do not manage');
        // Now a reseller customer has used router a: the reseller sees it but cannot manage it (403, not 404).
        h.app.get(SessionsService).forgetBranches();
        expect((await rUser.req('GET', `${N}/${id.a}/fixed-ips/free`)).status).toBe(403);

        // Router r has fixed pool fx-r (198.51.100.64/28, 14 hosts); fill it, then the next move is refused.
        const full = await onPriv(id.r1);
        await lastLogin(full.u, '192.0.2.12');
        const taken = await subs().distinct('network.staticIp', { tenantId: tenant });
        for (let i = 65; i <= 78; i++)
          if (!taken.includes(`198.51.100.${i}`))
            await subs().updateOne(
              { _id: new ObjectId(await customer(id.r1)) },
              { $set: { 'network.staticIp': `198.51.100.${i}` } },
            );
        const none = await rUser.req('PATCH', `${S}/${full.s}`, { planId: id.fixedPlan });
        expect(none.status).toBe(409);
        expect(none.body.error.message).toContain('No free address');
      } finally {
        await pgAdmin.end();
      }
    });
  },
);
