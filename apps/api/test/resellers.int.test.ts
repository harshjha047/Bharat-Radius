import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ResellerDoc, SubscriberDoc } from '@isp/db-mongo';
import { MAX_LEVEL } from '../src/resellers/resellers.js';
import { Client, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

let h: Harness;
let tenant: ObjectId;
let admin: Client;
let support: Client;
let rUser: Client;
const id: Record<string, string> = {};

const R = '/api/v1/resellers';
const S = '/api/v1/subscribers';
const doc = (x?: string) => h.db.collection<ResellerDoc>('resellers').findOne({ _id: new ObjectId(x!) });
const sub = (x?: string) => h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: new ObjectId(x!) });
const hex = (a: ObjectId[]) => a.map(String);
const customer = (username: string, extra: object = {}) => ({
  username,
  name: `Customer ${username}`,
  phone: '98765 43210',
  address: { line1: '1 Main Rd', city: 'Noida', state: 'UP', pincode: '201301' },
  ...extra,
});

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'alpha', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@r.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: tenant, email: 'sup@r.in', roles: [await roleId(h.db, 'Support')] }),
  );
});
afterAll(() => h?.close());

describe('reseller tree', () => {
  it('builds a tree of any depth with codes, levels and the path above', async () => {
    const l1 = await admin.req('POST', R, { name: 'Noida Net', ownerName: 'Amit', phone: '9811111111' });
    expect(l1.status).toBe(201);
    expect(l1.body).toMatchObject({ code: 'R-0001', level: 1, parentId: null, path: [], status: 'active' });
    id.l1 = l1.body.id;
    const l2 = await admin.req('POST', R, { parentId: id.l1, name: 'Sector 62', ownerName: 'Bina' });
    id.l2 = l2.body.id;
    const l3 = await admin.req('POST', R, { parentId: id.l2, name: 'Block C', ownerName: 'Chetan' });
    id.l3 = l3.body.id;
    expect(l3.body).toMatchObject({ code: 'R-0003', level: 3, parentId: id.l2 });
    expect(l3.body.path.map((p: { code: string }) => p.code)).toEqual(['R-0001', 'R-0002']);
    expect(hex((await doc(id.l3))!.ancestors)).toEqual([id.l1, id.l2]);

    const top = await admin.req('GET', `${R}?parentId=none`);
    expect(top.body.items.map((r: { id: string }) => r.id)).toEqual([id.l1]);
    const kids = await admin.req('GET', `${R}?parentId=${id.l1}`);
    expect(kids.body.items.map((r: { id: string }) => r.id)).toEqual([id.l2]);
    expect((await admin.req('GET', `${R}?q=sector`)).body.items).toHaveLength(1);
  });

  it('rejects an unknown parent, a missing permission and a tree deeper than the limit', async () => {
    expect(
      (await admin.req('POST', R, { parentId: new ObjectId().toHexString(), name: 'x', ownerName: 'y' }))
        .status,
    ).toBe(404);
    expect((await support.req('GET', R)).status).toBe(200);
    expect((await support.req('POST', R, { name: 'x', ownerName: 'y' })).status).toBe(403);

    let parent = id.l3!;
    for (let level = 4; level <= MAX_LEVEL; level++) {
      parent = (await admin.req('POST', R, { parentId: parent, name: `Deep ${level}`, ownerName: 'z' })).body
        .id;
    }
    const tooDeep = await admin.req('POST', R, { parentId: parent, name: 'Too deep', ownerName: 'z' });
    expect(tooDeep.status).toBe(400);
    id.deepest = parent;
  });

  it('customers carry the reseller chain; counts and branch filters follow it', async () => {
    const c = await admin.req('POST', S, customer('c.block', { resellerId: id.l3 }));
    expect(c.status).toBe(201);
    expect(c.body.reseller).toMatchObject({ id: id.l3, code: 'R-0003' });
    id.cBlock = c.body.id;
    expect(hex((await sub(id.cBlock))!.ancestors)).toEqual([id.l1, id.l2, id.l3]);
    id.cDirect = (await admin.req('POST', S, customer('c.direct'))).body.id;

    const l1 = await admin.req('GET', `${R}/${id.l1}`);
    expect(l1.body.counts).toEqual({ subResellers: 1, directCustomers: 0, totalCustomers: 1 });
    const l3 = await admin.req('GET', `${R}/${id.l3}`);
    expect(l3.body.counts).toMatchObject({ subResellers: 1, directCustomers: 1, totalCustomers: 1 });

    const under = await admin.req('GET', `${S}?under=${id.l1}`);
    expect(under.body.items.map((s: { id: string }) => s.id)).toEqual([id.cBlock]);
    const direct = await admin.req('GET', `${S}?resellerId=none`);
    expect(direct.body.items.map((s: { id: string }) => s.id)).toEqual([id.cDirect]);

    const moved = await admin.req('PATCH', `${S}/${id.cDirect}`, { resellerId: id.l2 });
    expect(moved.body.reseller.id).toBe(id.l2);
    expect(hex((await sub(id.cDirect))!.ancestors)).toEqual([id.l1, id.l2]);
  });
});

describe('a reseller sees and manages only its branch', () => {
  beforeAll(async () => {
    const u = await seedUser(h, {
      tenantId: tenant,
      email: 'owner@l2.in',
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(id.l2) } });
    rUser = await signIn(h, u);
  });

  it('lists itself and below; resellers above are not found', async () => {
    const all = await rUser.req('GET', `${R}?limit=200`);
    const ids = all.body.items.map((r: { id: string }) => r.id);
    expect(ids).toContain(id.l2);
    expect(ids).toContain(id.l3);
    expect(ids).not.toContain(id.l1);
    expect((await rUser.req('GET', `${R}/${id.l1}`)).status).toBe(404);
    const self = await rUser.req('GET', `${R}/${id.l2}`);
    expect(self.body.path).toEqual([]);
  });

  it('adds below itself by default, edits only resellers below it, never credit limits', async () => {
    const child = await rUser.req('POST', R, { name: 'Shop 7', ownerName: 'Dev' });
    expect(child.status).toBe(201);
    expect(child.body).toMatchObject({ parentId: id.l2, level: 3 });
    id.shop = child.body.id;
    expect((await rUser.req('POST', R, { parentId: null, name: 'x', ownerName: 'y' })).status).toBe(403);
    expect((await rUser.req('POST', R, { name: 'x', ownerName: 'y', creditLimitPaise: 100 })).status).toBe(
      403,
    );
    expect((await rUser.req('PATCH', `${R}/${id.l2}`, { name: 'Self edit' })).status).toBe(403);
    expect((await rUser.req('PATCH', `${R}/${id.l3}`, { name: 'Block C (edited)' })).status).toBe(200);
    expect((await rUser.req('PATCH', `${R}/${id.l3}`, { creditLimitPaise: 500 })).status).toBe(403);
    expect((await rUser.req('POST', `${R}/${id.l2}/suspend`, {})).status).toBe(403);
  });

  it('customers it creates belong to it; it cannot make direct ISP customers or see others', async () => {
    const c = await rUser.req('POST', S, customer('c.l2'));
    expect(c.status).toBe(201);
    expect(c.body.reseller.id).toBe(id.l2);
    expect(hex((await sub(c.body.id))!.ancestors)).toEqual([id.l1, id.l2]);
    expect((await rUser.req('POST', S, customer('c.none', { resellerId: null }))).status).toBe(403);
    expect((await rUser.req('POST', S, customer('c.l1', { resellerId: id.l1 }))).status).toBe(404);
    const seen = (await rUser.req('GET', `${S}?limit=200`)).body.items.map(
      (s: { username: string }) => s.username,
    );
    expect(seen).toContain('c.l2');
    expect(seen).toContain('c.block');
  });
});

describe('login as site (X-View-As)', () => {
  const as = (r: string) => ({ 'x-view-as': r });

  it('staff with resellers.write work inside a reseller panel with reseller rights only', async () => {
    const me = await admin.req('GET', '/api/v1/auth/me', undefined, as(id.l1!));
    expect(me.status).toBe(200);
    expect(me.body.viewAs).toMatchObject({ resellerId: id.l1, name: 'Noida Net' });
    expect(me.body.user).toMatchObject({ type: 'reseller', resellerId: id.l1 });
    expect(me.body.permissions).toContain('nas.read');
    const list = await admin.req('GET', R, undefined, as(id.l2!));
    expect(list.body.items.map((r: { id: string }) => r.id)).not.toContain(id.l1);
    expect((await admin.req('GET', `${R}/${id.l1}`, undefined, as(id.l2!))).status).toBe(404);
    expect((await admin.req('GET', '/api/v1/nas', undefined, as(id.l1!))).status).toBe(200);
    expect((await admin.req('GET', '/api/v1/auth/me')).body.viewAs).toBeNull();
  });

  it('a reseller opens only resellers below it; support cannot open panels', async () => {
    expect((await rUser.req('GET', '/api/v1/auth/me', undefined, as(id.l3!))).body.viewAs?.resellerId).toBe(
      id.l3,
    );
    expect((await rUser.req('GET', '/api/v1/auth/me', undefined, as(id.l1!))).status).toBe(404);
    expect((await rUser.req('GET', '/api/v1/auth/me', undefined, as(id.l2!))).status).toBe(404);
    expect((await support.req('GET', '/api/v1/auth/me', undefined, as(id.l1!))).status).toBe(403);
    expect((await admin.req('GET', '/api/v1/auth/me', undefined, as('nope'))).status).toBe(400);
  });

  it('changes made inside a panel are audited with the real user', async () => {
    const c = await admin.req('POST', S, customer('c.viewas'), as(id.l3!));
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect((await sub(c.body.id))?.resellerId?.toHexString()).toBe(id.l3);
    const audit = await h.db
      .collection<{ action: string; actor: { name: string } }>('audit_logs')
      .findOne({ action: 'subscriber.create' }, { sort: { _id: -1 } });
    expect(audit?.actor.name).toMatch(/\(as R-\d{4}\)$/);
  });
});

describe('reseller routers', () => {
  const N = '/api/v1/nas';
  const as = (r: string) => ({ 'x-view-as': r });
  let mine: string;
  let isp: string;

  it('a reseller adds a router to its branch; above sees it, below and siblings do not', async () => {
    const c = await rUser.req('POST', N, { name: 'L2 POP', ip: '198.51.100.21' });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body).toMatchObject({ canManage: true, owner: { id: id.l2 } });
    expect(c.body.radiusSecret).toBeTruthy();
    mine = c.body.id;
    isp = (await admin.req('POST', N, { name: 'ISP core', ip: '198.51.100.22' })).body.id;

    const staff = await admin.req('GET', `${N}?limit=200`);
    expect(staff.body.items.find((n: { id: string }) => n.id === mine)).toMatchObject({
      owner: { id: id.l2 },
    });
    expect(
      (await admin.req('GET', `${N}?resellerId=${id.l1}`)).body.items.map((n: { id: string }) => n.id),
    ).toEqual([mine]);
    const seen = (await rUser.req('GET', N)).body.items.map((n: { id: string }) => n.id);
    expect(seen).toEqual([mine]);
    expect((await admin.req('GET', `${N}/${mine}`, undefined, as(id.l1!))).status).toBe(200);
    expect((await rUser.req('GET', `${N}/${mine}`, undefined, as(id.l3!))).status).toBe(404);
    expect((await rUser.req('GET', `${N}/${isp}`)).status).toBe(404);
  });

  it('it manages only its own routers', async () => {
    expect((await rUser.req('PATCH', `${N}/${mine}`, { name: 'L2 POP A' })).status).toBe(200);
    expect((await rUser.req('GET', `${N}/${mine}/secret`)).status).toBe(200);
    expect((await rUser.req('PATCH', `${N}/${isp}`, { name: 'x' })).status).toBe(404);
    expect((await rUser.req('DELETE', `${N}/${isp}`)).status).toBe(404);
    expect((await rUser.req('GET', '/api/v1/radius/address-check?ip=198.51.100.22')).status).toBe(403);
    // Live speed: only routers with API login and monitored ports are polled; none here.
    const speed = await rUser.req('GET', '/api/v1/network/live-speed');
    expect(speed.status).toBe(200);
    expect(speed.body).toMatchObject({ rxBps: 0, txBps: 0, routers: [] });
    expect((await admin.req('GET', '/api/v1/network/live-speed')).body.routers).toEqual([]);
  });

  it('moves a router down its own branch only; staff move it to any reseller or back to the ISP', async () => {
    const down = await rUser.req('PATCH', `${N}/${mine}`, { resellerId: id.l3 });
    expect(down.status, JSON.stringify(down.body)).toBe(200);
    expect(down.body).toMatchObject({ owner: { id: id.l3 }, canManage: true });
    expect((await rUser.req('PATCH', `${N}/${mine}`, { resellerId: id.l1 })).status).toBe(404);
    expect((await rUser.req('PATCH', `${N}/${mine}`, { resellerId: null })).status).toBe(403);
    expect((await rUser.req('PATCH', `${N}/${isp}`, { resellerId: id.l3 })).status).toBe(404);
    expect((await admin.req('GET', `${N}/${mine}`, undefined, as(id.l3!))).status).toBe(200);

    const given = await admin.req('PATCH', `${N}/${isp}`, { resellerId: id.l2 });
    expect(given.body).toMatchObject({ owner: { id: id.l2 } });
    expect((await rUser.req('GET', `${N}/${isp}`)).body).toMatchObject({ canManage: true });
    const back = await admin.req('PATCH', `${N}/${isp}`, { resellerId: null });
    expect(back.body).toMatchObject({ owner: null });
    expect((await rUser.req('GET', `${N}/${isp}`)).status).toBe(404);
    id.l3Router = mine;
  });
});

describe('reseller overview', () => {
  it('counts customers, online and routers per branch, only for resellers the caller may see', async () => {
    const inBranch = (r: string) =>
      h.db
        .collection<SubscriberDoc>('subscribers')
        .countDocuments({ ancestors: new ObjectId(r), status: { $ne: 'deleted' } });
    const [l2, l3] = [await inBranch(id.l2!), await inBranch(id.l3!)];
    expect(l3).toBeGreaterThan(0);
    expect(l2).toBeGreaterThan(l3);
    expect((await admin.req('GET', `${S}/summary?resellerId=${id.l3}`)).body.total).toBe(l3);
    expect((await admin.req('GET', `${S}/summary?resellerId=${id.l2}`)).body.total).toBe(l2);
    expect((await rUser.req('GET', `${S}/summary?resellerId=${id.l3}`)).body.total).toBe(l3);
    // Above its branch the caller's own scope still applies: it only ever counts its own branch.
    expect((await rUser.req('GET', `${S}/summary?resellerId=${id.l1}`)).body.total).toBe(l2);

    expect((await rUser.req('GET', `/api/v1/sessions/summary?resellerId=${id.l1}`)).status).toBe(404);
    expect([200, 503]).toContain(
      (await admin.req('GET', `/api/v1/sessions/summary?resellerId=${id.l3}`)).status,
    );

    const routers = await rUser.req('GET', `/api/v1/nas?resellerId=${id.l3}`);
    expect(routers.body.items.map((n: { id: string }) => n.id)).toEqual([id.l3Router]);
  });

  it("lists what the branch's sign-ins did; resellers above are not found", async () => {
    const a = await admin.req('GET', `${R}/${id.l2}/activity`);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.items.length).toBeGreaterThan(0);
    expect(a.body.items.some((i: { action: string }) => i.action === 'nas.create')).toBe(true);
    expect(Object.keys(a.body.items[0]).sort()).toEqual(['action', 'actor', 'at', 'entity', 'id']);
    expect((await rUser.req('GET', `${R}/${id.l2}/activity`)).body.items).toHaveLength(a.body.items.length);
    expect((await rUser.req('GET', `${R}/${id.l1}/activity`)).status).toBe(404);
    // No sign-ins of its own below L3: nothing to show.
    expect((await admin.req('GET', `${R}/${id.l3}/activity`)).body.items).toEqual([]);

    const first = await admin.req('GET', `${R}/${id.l2}/activity?limit=1`);
    expect(first.body.items).toHaveLength(1);
    const next = await admin.req('GET', `${R}/${id.l2}/activity?limit=1&cursor=${first.body.nextCursor}`);
    expect(next.body.items[0].id).not.toBe(first.body.items[0].id);
  });
});

describe('move, suspend and delete', () => {
  it('moves a whole branch in one go and refuses cycles', async () => {
    expect((await admin.req('POST', `${R}/${id.l1}/move`, { parentId: id.l3 })).status).toBe(400);
    expect((await admin.req('POST', `${R}/${id.l3}/move`, { parentId: id.l3 })).status).toBe(400);

    const m = await admin.req('POST', `${R}/${id.l3}/move`, { parentId: id.l1 });
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ parentId: id.l1, level: 2 });
    expect(hex((await sub(id.cBlock))!.ancestors)).toEqual([id.l1, id.l3]);
    const below = await h.db
      .collection<ResellerDoc>('resellers')
      .find({ ancestors: new ObjectId(id.l3) })
      .toArray();
    expect(below.length).toBe(MAX_LEVEL - 3);
    for (const r of below) {
      expect(hex(r.ancestors.slice(0, 2))).toEqual([id.l1, id.l3]);
      expect(r.level).toBe(r.ancestors.length + 1);
    }
    const deepest = await doc(id.deepest!);
    expect(deepest!.level).toBe(MAX_LEVEL - 1);

    // L3 has left L2's branch: L2's owner can no longer see it.
    expect((await rUser.req('GET', `${R}/${id.l3}`)).status).toBe(404);
    expect((await rUser.req('GET', `${S}/${id.cBlock}`)).status).toBe(404);
    // Nor its routers; the new parent can.
    expect((await rUser.req('GET', `/api/v1/nas/${id.l3Router}`)).status).toBe(404);
    expect(
      (await admin.req('GET', `/api/v1/nas/${id.l3Router}`, undefined, { 'x-view-as': id.l1! })).status,
    ).toBe(200);
  });

  it('suspending a reseller blocks sign-in and new customers across its branch', async () => {
    const s = await admin.req('POST', `${R}/${id.l1}/suspend`, { reason: 'dues' });
    expect(s.body).toMatchObject({ status: 'suspended', suspendReason: 'dues' });
    expect((await rUser.req('GET', R)).status).toBe(401);
    expect((await admin.req('GET', `${R}/${id.l2}`)).body.blockedBy).toMatchObject({ id: id.l1 });
    expect((await admin.req('POST', S, customer('c.blocked', { resellerId: id.l3 }))).status).toBe(409);
    expect((await admin.req('POST', R, { parentId: id.l2, name: 'x', ownerName: 'y' })).status).toBe(409);

    await admin.req('POST', `${R}/${id.l1}/activate`);
    expect((await rUser.req('GET', R)).status).toBe(200);
    expect((await admin.req('GET', `${R}/${id.l2}`)).body.blockedBy).toBeNull();
  });

  it('deletes only an empty reseller and disables its sign-ins', async () => {
    expect((await admin.req('DELETE', `${R}/${id.l1}`)).status).toBe(409);
    expect((await admin.req('DELETE', `${R}/${id.deepest}`)).status).toBe(200);
    expect((await admin.req('GET', `${R}/${id.deepest}`)).status).toBe(404);

    const shopUser = await seedUser(h, {
      tenantId: tenant,
      email: 'owner@shop.in',
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db
      .collection('users')
      .updateOne({ _id: shopUser._id }, { $set: { resellerId: new ObjectId(id.shop) } });
    const shop = await signIn(h, shopUser);
    expect((await admin.req('DELETE', `${R}/${id.shop}`)).status).toBe(200);
    expect((await shop.req('GET', R)).status).toBe(401);
    expect((await h.db.collection('users').findOne({ _id: shopUser._id }))!.status).toBe('disabled');
  });
});

describe('owner sign-in created with the reseller', () => {
  const ownerPw = 'Seppa-Fibre-2026';
  const login = async (email: string) => {
    const c = new Client(h);
    const r = await c.req('POST', '/api/v1/auth/login', { login: email, password: ownerPw });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return c;
  };

  it('creates the reseller and a "Reseller Owner" sign-in in one go', async () => {
    const r = await admin.req('POST', R, {
      name: 'Xtreme Fiber',
      ownerName: 'Tana',
      owner: { email: 'tana@xtreme.in', password: ownerPw },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id.xtreme = r.body.id;
    expect(r.body.owner).toMatchObject({
      type: 'reseller',
      resellerId: id.xtreme,
      name: 'Tana',
      email: 'tana@xtreme.in',
      roleIds: [String(await roleId(h.db, 'Reseller Owner'))],
    });
    const u = await h.db.collection('users').findOne({ email: 'tana@xtreme.in' });
    expect(String(u!.tenantId)).toBe(String(tenant));
    expect(JSON.stringify(r.body)).not.toContain(ownerPw);

    const owner = await login('tana@xtreme.in');
    const mine = await owner.req('GET', `${R}?limit=200`);
    expect(mine.body.items.map((x: { id: string }) => x.id)).toEqual([id.xtreme]);
  });

  it('without an owner the response says so', async () => {
    const r = await admin.req('POST', R, { name: 'No Login Net', ownerName: 'Om' });
    expect(r.status).toBe(201);
    expect(r.body.owner).toBeNull();
  });

  it('a duplicate login creates neither the reseller nor the sign-in', async () => {
    const walletsBefore = await h.db.collection('wallets').countDocuments();
    const r = await admin.req('POST', R, {
      name: 'Dup Net',
      ownerName: 'Tana 2',
      owner: { email: 'tana@xtreme.in', password: ownerPw },
    });
    expect(r.status).toBe(409);
    expect(await h.db.collection('resellers').countDocuments({ name: 'Dup Net' })).toBe(0);
    expect(await h.db.collection('wallets').countDocuments()).toBe(walletsBefore);
  });

  it('validates the owner and needs users.write', async () => {
    const bad = (owner: object) => admin.req('POST', R, { name: 'Bad', ownerName: 'B', owner });
    expect((await bad({ password: ownerPw })).status).toBe(400);
    expect((await bad({ email: 'b@bad.in', password: 'short' })).status).toBe(400);
    expect(
      (await bad({ email: 'b@bad.in', password: ownerPw, roleId: String(await roleId(h.db, 'ISP Admin')) }))
        .status,
    ).toBe(400);

    const role = await admin.req('POST', '/api/v1/roles', {
      name: 'Reseller desk',
      scope: 'tenant',
      permissions: ['resellers.read', 'resellers.write'],
    });
    expect(role.status).toBe(201);
    const desk = await signIn(
      h,
      await seedUser(h, {
        tenantId: tenant,
        email: 'desk@r.in',
        roles: [new ObjectId(role.body.id as string)],
      }),
    );
    expect(
      (
        await desk.req('POST', R, {
          name: 'Desk Net',
          ownerName: 'D',
          owner: { email: 'd@desk.in', password: ownerPw },
        })
      ).status,
    ).toBe(403);
    expect(await h.db.collection('resellers').countDocuments({ name: 'Desk Net' })).toBe(0);
    expect((await desk.req('POST', R, { name: 'Desk Net', ownerName: 'D' })).status).toBe(201);
    expect(await h.db.collection('resellers').countDocuments({ name: 'Bad' })).toBe(0);
  });

  it('a reseller owner adds a sub-reseller with its own owner sign-in', async () => {
    const owner = await login('tana@xtreme.in');
    const r = await owner.req('POST', R, {
      name: 'Seppa POP',
      ownerName: 'Nima',
      owner: { phone: '9862000001', password: ownerPw },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ parentId: id.xtreme, level: 2 });
    expect(r.body.owner).toMatchObject({
      resellerId: r.body.id,
      phone: expect.stringContaining('9862000001'),
    });
  });
});

describe('owner sign-in: contacts, duplicates and temporary passwords', () => {
  const pw = 'Temp-Fibre-2026';
  const U = '/api/v1/users';
  const login = async (l: string, password = pw) => {
    const c = new Client(h);
    const r = await c.req('POST', '/api/v1/auth/login', { login: l, password });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return c;
  };

  it('signs the owner in with the reseller’s own mobile and email when only a password is given', async () => {
    const r = await admin.req('POST', R, {
      name: 'Maa Net',
      ownerName: 'Maa',
      phone: '09599024558',
      email: 'maa@net.in',
      owner: { password: pw },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id.maa = r.body.id;
    expect(r.body.owner).toMatchObject({
      phone: '+919599024558',
      email: 'maa@net.in',
      hasTempPassword: true,
    });
    await login('maa@net.in');
  });

  it('says who already holds a mobile or email instead of a bare duplicate error', async () => {
    const r = await admin.req('POST', R, {
      name: 'Clash Net',
      ownerName: 'C',
      email: 'admin@r.in',
      owner: { password: pw },
    });
    expect(r.status).toBe(409);
    expect(r.body.error.details.issues).toEqual([
      { path: 'owner.email', message: expect.stringContaining('ISP staff sign-in') },
    ]);
    const again = await admin.req('POST', R, {
      name: 'Clash Net',
      ownerName: 'C',
      phone: '9599024558',
      owner: { password: pw },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.details.issues[0]).toMatchObject({
      path: 'owner.phone',
      message: expect.stringContaining('Maa Net'),
    });
  });

  it('the reseller and every parent above read the temporary password until the owner changes it', async () => {
    const sub = await admin.req('POST', R, {
      parentId: id.maa,
      name: 'Maa Sub',
      ownerName: 'Ms',
      phone: '9599000001',
      owner: { password: pw },
    });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    const grand = await (
      await login('maa@net.in')
    ).req('POST', R, {
      parentId: sub.body.id,
      name: 'Maa Grand',
      ownerName: 'Mg',
      phone: '9599000002',
      owner: { password: pw },
    });
    expect(grand.status, JSON.stringify(grand.body)).toBe(201);
    const grandOwner = grand.body.owner.id as string;

    // ISP staff and both resellers above see the sign-in and its password.
    for (const c of [admin, await login('maa@net.in'), await login('9599000001')]) {
      const list = await c.req('GET', `${U}?resellerId=${grand.body.id as string}`);
      expect(list.body.items.map((u: { id: string }) => u.id)).toEqual([grandOwner]);
      const p = await c.req('GET', `${U}/${grandOwner}/password`);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      expect(p.body.password).toBe(pw);
    }
    // A sibling branch does not.
    const other = await admin.req('POST', R, {
      name: 'Other Net',
      ownerName: 'O',
      phone: '9599000003',
      owner: { password: pw },
    });
    expect(other.status).toBe(201);
    expect((await (await login('9599000003')).req('GET', `${U}/${grandOwner}/password`)).status).toBe(404);

    const me = await login('9599000002');
    expect(
      (
        await me.req('POST', '/api/v1/auth/password', {
          currentPassword: pw,
          newPassword: 'Own-Secret-2026!',
        })
      ).status,
    ).toBe(200);
    // Their own password stays readable to parents (encrypted copy, audited).
    const after = await admin.req('GET', `${U}/${grandOwner}/password`);
    expect(after.body).toMatchObject({ password: 'Own-Secret-2026!', source: 'own' });
    const owner = await admin.req('GET', `${U}/${grandOwner}`);
    expect(owner.body).toMatchObject({ hasTempPassword: false, passwordViewable: true });

    // A reset by a parent replaces it with the new temporary one.
    const reset = await (
      await login('maa@net.in')
    ).req('POST', `${U}/${grandOwner}/password`, {
      password: 'Reset-Fibre-2026',
    });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect((await admin.req('GET', `${U}/${grandOwner}/password`)).body).toMatchObject({
      password: 'Reset-Fibre-2026',
      source: 'temp',
    });
  });

  it('deleting a reseller frees its sign-ins’ mobile and email for reuse', async () => {
    const r = await admin.req('POST', R, {
      name: 'Gone Net',
      ownerName: 'G',
      phone: '9599000009',
      email: 'gone@net.in',
      owner: { password: pw },
    });
    expect(r.status).toBe(201);
    expect((await admin.req('DELETE', `${R}/${r.body.id as string}`)).status).toBe(200);
    const back = await admin.req('POST', R, {
      name: 'Gone Net',
      ownerName: 'G',
      phone: '9599000009',
      email: 'gone@net.in',
      owner: { password: pw },
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const old = await h.db.collection('users').findOne({ _id: new ObjectId(r.body.owner.id as string) });
    expect(old).toMatchObject({ status: 'disabled', releasedContact: { email: 'gone@net.in' } });
    expect(old!.email).toBeUndefined();
  });

  it('frees contacts left behind by resellers deleted before this fix', async () => {
    const r = await admin.req('POST', R, {
      name: 'Legacy Net',
      ownerName: 'L',
      email: 'legacy@net.in',
      owner: { password: pw },
    });
    await h.db
      .collection('resellers')
      .updateOne({ _id: new ObjectId(r.body.id as string) }, { $set: { status: 'deleted' } });
    const back = await admin.req('POST', R, {
      name: 'Legacy Net 2',
      ownerName: 'L',
      email: 'legacy@net.in',
      owner: { password: pw },
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
  });
});

describe('parent sets a child reseller’s permissions', () => {
  const pw = 'Parent-Perm-2026';
  const login = async (l: string) => {
    const c = new Client(h);
    const r = await c.req('POST', '/api/v1/auth/login', { login: l, password: pw });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return c;
  };
  const perms = async (c: Client, as?: string) =>
    (await c.req('GET', '/api/v1/auth/me', undefined, as ? { 'x-view-as': as } : undefined)).body
      .permissions as string[];

  it('ISP staff choose a top-level reseller’s permissions; its owner gets no more', async () => {
    const top = await admin.req('POST', R, {
      name: 'Perm Top',
      ownerName: 'Pa',
      permissions: [
        'subscribers.read',
        'subscribers.write',
        'resellers.read',
        'resellers.write',
        'users.write',
      ],
      owner: { email: 'pa@perm.in', password: pw },
    });
    expect(top.status, JSON.stringify(top.body)).toBe(201);
    id.pTop = top.body.id;
    expect(top.body.permissions).toEqual([
      'subscribers.read',
      'subscribers.write',
      'resellers.read',
      'resellers.write',
      'users.write',
    ]);
    expect(top.body.permissionsSet).toBe(true);
    const owner = await login('pa@perm.in');
    const mine = await perms(owner);
    expect(mine).toContain('subscribers.write');
    expect(mine).not.toContain('recharges.create');
    expect(mine).not.toContain('billing.read');
    expect((await owner.req('GET', '/api/v1/wallets/mine')).status).toBe(403);
  });

  it('a parent gives a child only what it has itself, at creation and on edit', async () => {
    const owner = await login('pa@perm.in');
    const tooMuch = await owner.req('POST', R, {
      name: 'Perm Child',
      ownerName: 'Ch',
      permissions: ['subscribers.read', 'billing.read'],
    });
    expect(tooMuch.status).toBe(400);
    const child = await owner.req('POST', R, {
      name: 'Perm Child',
      ownerName: 'Ch',
      permissions: [
        'subscribers.read',
        'subscribers.write',
        'resellers.read',
        'resellers.write',
        'users.write',
      ],
      owner: { email: 'ch@perm.in', password: pw },
    });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    id.pChild = child.body.id;
    expect(child.body.grantablePermissions).toEqual([
      'subscribers.read',
      'subscribers.write',
      'resellers.read',
      'resellers.write',
      'users.write',
    ]);
    const grand = await (
      await login('ch@perm.in')
    ).req('POST', R, { name: 'Perm Grand', ownerName: 'Gr', owner: { email: 'gr@perm.in', password: pw } });
    expect(grand.status, JSON.stringify(grand.body)).toBe(201);
    id.pGrand = grand.body.id;
    expect(grand.body.permissionsSet).toBe(false);
    expect(await perms(await login('gr@perm.in'))).toContain('subscribers.write');

    expect((await owner.req('PATCH', `${R}/${id.pChild}`, { permissions: ['billing.read'] })).status).toBe(
      400,
    );
    expect((await owner.req('PATCH', `${R}/${id.pTop}`, { permissions: ['subscribers.read'] })).status).toBe(
      403,
    );
    const edited = await owner.req('PATCH', `${R}/${id.pChild}`, {
      permissions: ['subscribers.read', 'resellers.read', 'resellers.write'],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.permissions).toEqual(['subscribers.read', 'resellers.read', 'resellers.write']);
  });

  it('taking a permission away takes it from everyone below, at once', async () => {
    expect(await perms(await login('ch@perm.in'))).not.toContain('subscribers.write');
    expect(await perms(await login('gr@perm.in'))).not.toContain('subscribers.write');
    const grand = await admin.req('GET', `${R}/${id.pGrand}`);
    expect(grand.body.permissions).not.toContain('subscribers.write');
    expect((await (await login('gr@perm.in')).req('POST', S, customer('c.grand'))).status).toBe(403);

    await admin.req('PATCH', `${R}/${id.pTop}`, { permissions: ['subscribers.read', 'resellers.read'] });
    expect((await doc(id.pChild))!.permissions).toEqual(['subscribers.read', 'resellers.read']);
    expect(await perms(await login('ch@perm.in'))).not.toContain('resellers.write');
  });

  it('opening a child’s panel never gives more than that child is allowed', async () => {
    const inside = await perms(admin, id.pChild);
    expect(inside).toContain('subscribers.read');
    expect(inside).not.toContain('subscribers.write');
    expect(inside).not.toContain('nas.read');
  });
});

describe('level-1-only permissions', () => {
  const pw = 'Level-One-Only-2026';
  const login = async (l: string) => {
    const c = new Client(h);
    const r = await c.req('POST', '/api/v1/auth/login', { login: l, password: pw });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return c;
  };
  const perms = async (c: Client, as?: string) =>
    (await c.req('GET', '/api/v1/auth/me', undefined, as ? { 'x-view-as': as } : undefined)).body
      .permissions as string[];
  const SENSITIVE = ['subscribers.delete', 'subscribers.export', 'wallets.refund', 'tickets.assign'];

  it('are off for a level-1 reseller until ISP staff tick them; View Password is open to all', async () => {
    const plain = await admin.req('POST', R, {
      name: 'L1 Plain',
      ownerName: 'Pl',
      owner: { email: 'pl@l1.in', password: pw },
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    expect(plain.body.grantablePermissions).toEqual(expect.arrayContaining(SENSITIVE));
    for (const p of SENSITIVE) expect(plain.body.permissions).not.toContain(p);
    const mine = await perms(await login('pl@l1.in'));
    for (const p of SENSITIVE) expect(mine).not.toContain(p);
    expect(mine).toContain('subscribers.password.reveal');
  });

  it('ISP staff give them to a level-1 reseller; it cannot pass them down', async () => {
    const l1 = await admin.req('POST', R, {
      name: 'L1 Trusted',
      ownerName: 'Tr',
      permissions: [
        'subscribers.read',
        'subscribers.write',
        'resellers.read',
        'resellers.write',
        'users.write',
        'tickets.read',
        'tickets.write',
        ...SENSITIVE,
      ],
      owner: { email: 'tr@l1.in', password: pw },
    });
    expect(l1.status, JSON.stringify(l1.body)).toBe(201);
    id.trusted = l1.body.id;
    const owner = await login('tr@l1.in');
    const mine = await perms(owner);
    for (const p of SENSITIVE) expect(mine).toContain(p);
    expect((await owner.req('GET', '/api/v1/subscribers/export')).status).toBe(200);
    const who = await owner.req('GET', '/api/v1/tickets/assignees');
    expect(who.status).toBe(200);
    expect(who.body.items.map((u: { name: string }) => u.name)).toEqual(['Tr']);

    expect(
      (
        await owner.req('POST', R, {
          name: 'L2 Greedy',
          ownerName: 'Gd',
          permissions: ['subscribers.read', 'subscribers.delete'],
        })
      ).status,
    ).toBe(400);
    const l2 = await owner.req('POST', R, {
      name: 'L2 Inherits',
      ownerName: 'In',
      owner: { email: 'in@l2.in', password: pw },
    });
    expect(l2.status, JSON.stringify(l2.body)).toBe(201);
    id.inherits = l2.body.id;
    for (const p of SENSITIVE) {
      expect(l2.body.grantablePermissions).not.toContain(p);
      expect(l2.body.permissions).not.toContain(p);
    }
    const below = await perms(await login('in@l2.in'));
    for (const p of SENSITIVE) expect(below).not.toContain(p);
    expect(await perms(admin, id.inherits)).not.toContain('subscribers.delete');
    expect(await perms(admin, id.trusted)).toContain('subscribers.delete');
  });

  it('ISP staff can take them away again', async () => {
    const r = await admin.req('PATCH', `${R}/${id.trusted}`, {
      permissions: ['subscribers.read', 'tickets.read'],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const mine = await perms(await login('tr@l1.in'));
    for (const p of SENSITIVE) expect(mine).not.toContain(p);
  });
});
