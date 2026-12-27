import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IpPoolDoc, NasDeviceDoc } from '@isp/db-mongo';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

/** H8 parity for routers: vendor, gateway IP, owner at create, history, IP pools, reseller self-register. */
let h: Harness;
let admin: Client;
let rUser: Client;
let anon: Client;
let tenant: ObjectId;
const id: Record<string, string> = {};
const N = '/api/v1/nas';
const text = (r: { raw: Buffer }) => r.raw.toString('utf8');
const nas = (x: string) => h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(x) });

beforeAll(async () => {
  h = await startHarness({ RADIUS_PUBLIC_HOST: '198.51.100.5', ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  tenant = await seedTenant(h.db, 'height', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@h8.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  id.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Fibre One', ownerName: 'Om' })).body.id;
  id.r2 = (
    await admin.req('POST', '/api/v1/resellers', { parentId: id.r1, name: 'Fibre Two', ownerName: 'Tia' })
  ).body.id;
  const u = await seedUser(h, {
    tenantId: tenant,
    email: 'owner@r1.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(id.r1) } });
  rUser = await signIn(h, u);
  anon = new Client(h, null);
});
afterAll(() => h?.close());

describe('router fields and history', () => {
  it('creates with vendor, gateway IP and an owner; shows who created and changed it', async () => {
    const r = await admin.req('POST', N, {
      name: 'Core Cisco',
      ip: '203.0.113.10',
      vendor: 'cisco',
      gatewayIp: '10.0.0.1',
      resellerId: id.r2,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      vendor: 'cisco',
      gatewayIp: '10.0.0.1',
      owner: { id: id.r2 },
      createdBy: { name: expect.any(String) },
    });
    id.cisco = r.body.id;
    expect(
      (await admin.req('POST', N, { name: 'Bad', ip: '203.0.113.11', gatewayIp: 'fe80::1' })).status,
    ).toBe(400);
    const plain = await admin.req('POST', N, { name: 'ISP Tik', ip: '203.0.113.12' });
    expect(plain.body).toMatchObject({ vendor: 'mikrotik', gatewayIp: null, owner: null });
    id.isp = plain.body.id;

    const e = await admin.req('PATCH', `${N}/${id.cisco}`, { gatewayIp: null, vendor: 'huawei' });
    expect(e.body).toMatchObject({ vendor: 'huawei', gatewayIp: null });
    const hist = await admin.req('GET', `${N}/${id.cisco}/history`);
    expect(hist.status).toBe(200);
    expect(hist.body.items.map((x: { action: string }) => x.action)).toEqual(['nas.update', 'nas.create']);
    expect(JSON.stringify(hist.body)).not.toMatch(/"radiusSecret":\{/);
  });

  it('resellers give a new router to a reseller below them only; history only for routers they manage', async () => {
    const down = await rUser.req('POST', N, { name: 'R2 POP', ip: '203.0.113.20', resellerId: id.r2 });
    expect(down.status, JSON.stringify(down.body)).toBe(201);
    expect(down.body.owner).toMatchObject({ id: id.r2 });
    expect((await rUser.req('POST', N, { name: 'X', ip: '203.0.113.21', resellerId: null })).status).toBe(
      403,
    );
    expect((await rUser.req('GET', `${N}/${down.body.id}/history`)).status).toBe(200);
    expect((await rUser.req('GET', `${N}/${id.isp}/history`)).status).toBe(404);
  });
});

describe('IP pools', () => {
  it('works out the subnet, tags it, refuses overlaps and duplicate names', async () => {
    const r = await admin.req('POST', `${N}/${id.isp}/pools`, { name: 'pppoe-1', cidr: '100.64.3.9/22' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      cidr: '100.64.0.0/22',
      network: '100.64.0.0',
      broadcast: '100.64.3.255',
      first: '100.64.0.1',
      last: '100.64.3.254',
      total: 1022,
      tag: 'private',
      status: 'active',
      provisioning: true,
      // No API login on this router: saved in the panel, to be pasted on the router.
      sync: { state: 'manual' },
    });
    id.pool = r.body.id;
    const pub = await admin.req('POST', `${N}/${id.isp}/pools`, {
      name: 'public-29',
      cidr: '103.109.223.32',
      netmask: '255.255.255.248',
      allIps: true,
      remark: 'routed block',
    });
    expect(pub.body).toMatchObject({ cidr: '103.109.223.32/29', tag: 'public', total: 8 });

    const overlap = await admin.req('POST', `${N}/${id.isp}/pools`, { name: 'x', cidr: '100.64.2.0/24' });
    expect(overlap.status).toBe(409);
    expect(overlap.body.error.details.issues[0]).toMatchObject({ path: 'cidr' });
    const dup = await admin.req('POST', `${N}/${id.isp}/pools`, { name: 'PPPOE-1', cidr: '10.1.0.0/24' });
    expect(dup.status).toBe(409);
    expect(
      (await admin.req('POST', `${N}/${id.isp}/pools`, { name: 'big', cidr: '10.0.0.0/8' })).status,
    ).toBe(400);
    // The same name on another router is fine.
    expect(
      (await admin.req('POST', `${N}/${id.cisco}/pools`, { name: 'pppoe-1', cidr: '10.2.0.0/24' })).status,
    ).toBe(201);
  });

  it('lists with push status, edits, gives router commands and plan suggestions, deletes', async () => {
    const l = await admin.req('GET', `${N}/${id.isp}/pools`);
    expect(l.body).toMatchObject({ canPush: false, pushProblem: expect.stringContaining('API login') });
    expect(l.body.items.map((p: { name: string }) => p.name)).toEqual(['pppoe-1', 'public-29']);
    expect((await admin.req('GET', `${N}/${id.cisco}/pools`)).body.pushProblem).toContain('Not a MikroTik');

    const e = await admin.req('PATCH', `/api/v1/ip-pools/${id.pool}`, {
      cidr: '100.64.0.0/23',
      remark: 'pppoe',
    });
    expect(e.body).toMatchObject({ cidr: '100.64.0.0/23', total: 510, remark: 'pppoe' });

    const s = await admin.req('GET', `${N}/${id.isp}/pools/script`);
    expect(text(s)).toContain(
      '/ip pool add name="pppoe-1" ranges="100.64.0.1-100.64.1.254" comment="isp-radius pool"',
    );
    expect(text(s)).toContain('ranges="103.109.223.32-103.109.223.39"');

    const names = await admin.req('GET', '/api/v1/ip-pools/names');
    expect(names.body.find((x: { name: string }) => x.name === 'pppoe-1')).toMatchObject({
      tag: 'private',
      // Not offered from the MikroTik before the panel has read it back there.
      routers: [expect.not.stringMatching('ISP Tik')],
    });
    // A reseller sees only pools of routers it manages.
    expect(
      (await rUser.req('GET', '/api/v1/ip-pools/names')).body.map((x: { name: string }) => x.name),
    ).not.toContain('public-29');
    expect((await rUser.req('GET', `${N}/${id.isp}/pools`)).status).toBe(404);
    expect((await rUser.req('PATCH', `/api/v1/ip-pools/${id.pool}`, { remark: 'x' })).status).toBe(404);

    expect((await admin.req('DELETE', `/api/v1/ip-pools/${id.pool}`)).status).toBe(200);
    expect(await h.db.collection<IpPoolDoc>('ip_pools').findOne({ _id: new ObjectId(id.pool) })).toBeNull();
  });
});

describe('reseller self-register (Auto-add routers)', () => {
  const tokenOf = (cmd: string) => /nas-enroll\/([\w-]+)/.exec(cmd)![1]!;

  it('turns on, adds the router that runs the command under the reseller and returns its setup script', async () => {
    expect((await rUser.req('GET', `/api/v1/resellers/${id.r1}/router-enroll`)).body).toMatchObject({
      enabled: false,
      command: null,
    });
    const on = await rUser.req('PUT', `/api/v1/resellers/${id.r1}/router-enroll`, { enabled: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.command).toContain('X-Router-Name: ');
    const token = tokenOf(on.body.command);
    expect(
      JSON.stringify(await h.db.collection('resellers').findOne({ _id: new ObjectId(id.r1) })),
    ).not.toContain(token);

    // The test client connects from 127.0.0.1: that becomes the router's IP.
    const r = await anon.req('GET', `/api/v1/nas-enroll/${token}`, undefined, {
      'x-router-name': 'Tower "7"',
    });
    expect(r.status).toBe(200);
    expect(text(r)).toContain(':local radiusSecret "');
    const added = await h.db.collection<NasDeviceDoc>('nas_devices').findOne({ ip: '127.0.0.1' });
    expect(added).toMatchObject({ name: 'Tower 7', vendor: 'mikrotik' });
    expect(String(added!.resellerId)).toBe(id.r1);
    expect(added!.setup?.fetchedAt).toBeInstanceOf(Date);
    // Running it again on the same router re-issues its setup; no second router.
    expect(text(await anon.req('GET', `/api/v1/nas-enroll/${token}`))).toContain(':local radiusSecret "');
    expect(await h.db.collection('nas_devices').countDocuments({ ip: '127.0.0.1' })).toBe(1);
    expect((await rUser.req('GET', `/api/v1/resellers/${id.r1}/router-enroll`)).body.routersAdded).toBe(1);
    expect(
      (await admin.req('GET', `${N}/${String(added!._id)}/history`)).body.items.map(
        (x: { action: string }) => x.action,
      ),
    ).toContain('nas.enroll');
  });

  it('refuses another reseller’s IP, an old command after renewal, and everything when off', async () => {
    const r2on = await admin.req('PUT', `/api/v1/resellers/${id.r2}/router-enroll`, { enabled: true });
    const r2token = tokenOf(r2on.body.command);
    const taken = text(await anon.req('GET', `/api/v1/nas-enroll/${r2token}`));
    expect(taken).toContain(':error');
    expect(taken).toContain('already a router');

    const old = tokenOf((await rUser.req('GET', `/api/v1/resellers/${id.r1}/router-enroll`)).body.command);
    const renewed = await rUser.req('PUT', `/api/v1/resellers/${id.r1}/router-enroll`, {
      enabled: true,
      renew: true,
    });
    expect(tokenOf(renewed.body.command)).not.toBe(old);
    expect(text(await anon.req('GET', `/api/v1/nas-enroll/${old}`))).toContain('no longer valid');

    const off = await rUser.req('PUT', `/api/v1/resellers/${id.r1}/router-enroll`, { enabled: false });
    expect(off.body).toMatchObject({ enabled: false, command: null });
    expect(text(await anon.req('GET', `/api/v1/nas-enroll/${tokenOf(renewed.body.command)}`))).toContain(
      'no longer valid',
    );
    // A reseller cannot turn it on for its parent.
    const child = await seedUser(h, {
      tenantId: tenant,
      email: 'owner@r2.in',
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db
      .collection('users')
      .updateOne({ _id: child._id }, { $set: { resellerId: new ObjectId(id.r2) } });
    const c = await signIn(h, child);
    expect((await c.req('PUT', `/api/v1/resellers/${id.r1}/router-enroll`, { enabled: true })).status).toBe(
      404,
    );
    expect((await nas(id.isp!))?.resellerId).toBeUndefined();
  });
});
