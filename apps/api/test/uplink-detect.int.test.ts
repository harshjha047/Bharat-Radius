import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { RouterLiveService } from '../src/network/router-live.js';
import { fakeRouterOs } from './fake-routeros.js';
import {
  roleId,
  seedNas,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

// GET /nas/uplink-ports (why a router is not in the live speed chart) and POST /nas/uplink-ports/detect.
let h: Harness;
let alpha: ObjectId;
let admin: Client;
let support: Client;
let r1User: Client;
const fakes: Awaited<ReturnType<typeof fakeRouterOs>>[] = [];
const R1 = new ObjectId();
const N = {} as Record<'ok' | 'v6' | 'hasPort' | 'noApi' | 'dead' | 'noRoute' | 'r1' | 'bravo', string>;
let okPort = 0;
const LIST = '/api/v1/nas/uplink-ports';
const DETECT = '/api/v1/nas/uplink-ports/detect';

const nasCol = () => h.db.collection<NasDeviceDoc>('nas_devices');

/** A router with the API login saved through the panel (password encrypted like production). */
async function withApi(ip: string, port: number, monitorPorts: { interface: string }[] = []) {
  const id = (await seedNas(h, alpha, ip)).toHexString();
  const put = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
    enabled: true,
    host: '127.0.0.1',
    port,
    username: 'api',
    password: 'secret',
    monitorPorts,
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return id;
}

async function fake(opts: Parameters<typeof fakeRouterOs>[0] = {}) {
  const x = await fakeRouterOs(opts);
  fakes.push(x);
  return x.port;
}

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'upalpha');
  const bravo = await seedTenant(h.db, 'upbravo');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: alpha,
      email: 'admin@up.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'upalpha',
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: alpha, email: 'sup@up.in', roles: [await roleId(h.db, 'Support')] }),
    'upalpha',
  );
  okPort = await fake();
  N.ok = await withApi('127.0.0.61', okPort);
  // RouterOS 6 style: the interface only in gateway-status; a worse route listed first.
  N.v6 = await withApi(
    '127.0.0.62',
    await fake({
      routes: [
        {
          gateway: '10.2.0.1',
          'gateway-status': '10.2.0.1 reachable via  ether2',
          active: 'true',
          distance: '5',
        },
        {
          gateway: '10.1.0.1',
          'gateway-status': '10.1.0.1 reachable via  ether1',
          active: 'true',
          distance: '1',
        },
      ],
    }),
  );
  N.hasPort = await withApi('127.0.0.63', okPort, [{ interface: 'ether5' }]);
  N.noApi = (await seedNas(h, alpha, '127.0.0.64')).toHexString();
  N.dead = await withApi('127.0.0.65', 1);
  N.noRoute = await withApi('127.0.0.66', await fake({ routes: [] }));
  N.bravo = (await seedNas(h, bravo, '127.0.0.67')).toHexString();

  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: R1,
    tenantId: alpha,
    parentId: null,
    ancestors: [],
    level: 1,
    code: 'R-0001',
    name: 'Reseller R-0001',
    ownerName: 'Owner',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
  N.r1 = (await seedNas(h, alpha, '127.0.0.68')).toHexString();
  await nasCol().updateOne({ _id: new ObjectId(N.r1) }, { $set: { resellerId: R1, ancestors: [] } });
  const u = await seedUser(h, {
    tenantId: alpha,
    email: 'r1@up.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: R1 } });
  r1User = await signIn(h, u, 'upalpha');
});
afterAll(async () => {
  for (const x of fakes) await x.close();
  await h?.close();
});

type Row = {
  id: string;
  apiEnabled: boolean;
  monitorPorts: number;
  reason: string | null;
  canManage: boolean;
};
type Result = { id: string; outcome: string; interface: string | null; reason: string | null };
const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));

describe('uplink ports', () => {
  it('lists each active router of the card: API login, monitored port count, reason, and the counts', async () => {
    const r = await admin.req('GET', LIST);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = byId(r.body.routers as Row[]);
    expect(rows.has(N.bravo)).toBe(false);
    expect(rows.get(N.ok)).toMatchObject({ apiEnabled: true, monitorPorts: 0, reason: 'no monitored port' });
    expect(rows.get(N.hasPort)).toMatchObject({ apiEnabled: true, monitorPorts: 1, reason: null });
    expect(rows.get(N.noApi)).toMatchObject({
      apiEnabled: false,
      monitorPorts: 0,
      reason: 'no monitored port, no router API login',
    });
    // ok, v6, hasPort, noApi, dead, noRoute, and r1 (R-0001's router, in the ISP's scope).
    expect(r.body).toMatchObject({ noPort: 6, noApi: 2, detectable: 4 });
    expect(rows.get(N.r1)?.canManage).toBe(true);
  });

  it("a reseller's list (R-0001): only the routers its branch added, each one it may detect on", async () => {
    const r = await r1User.req('GET', LIST);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = byId(r.body.routers as Row[]);
    expect(rows.get(N.r1)).toMatchObject({ canManage: true, apiEnabled: false, monitorPorts: 0 });
    expect(rows.has(N.ok)).toBe(false);
  });

  it('needs nas.write, 1-50 ids, and refuses routers outside the caller scope before touching any', async () => {
    expect((await support.req('POST', DETECT, { nasIds: [N.ok] })).status).toBe(403);
    const many = Array.from({ length: 51 }, () => new ObjectId().toHexString());
    expect((await admin.req('POST', DETECT, { nasIds: many })).status).toBe(400);
    expect((await admin.req('POST', DETECT, { nasIds: [] })).status).toBe(400);
    expect((await admin.req('POST', DETECT, { nasIds: [N.ok, N.bravo] })).status).toBe(404);
    // A reseller: the ISP's router does not exist for them.
    expect((await r1User.req('POST', DETECT, { nasIds: [N.ok] })).status).toBe(404);
    expect((await nasCol().findOne({ _id: new ObjectId(N.ok) }))?.monitorPorts ?? []).toEqual([]);
  });

  it('sets the default route interface, skips set ports, fails with a reason; audited; a repeat only skips', async () => {
    const ids = [N.ok, N.v6, N.hasPort, N.noApi, N.dead, N.noRoute];
    const r = await admin.req('POST', DETECT, { nasIds: ids });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const res = byId(r.body.results as Result[]);
    expect(res.get(N.ok)).toMatchObject({ outcome: 'set', interface: 'sfp-sfpplus1', reason: null });
    expect(res.get(N.v6)).toMatchObject({ outcome: 'set', interface: 'ether1' });
    expect(res.get(N.hasPort)).toMatchObject({ outcome: 'skipped', interface: 'ether5' });
    expect(res.get(N.noApi)?.outcome).toBe('failed');
    expect(res.get(N.noApi)?.reason).toMatch(/API login/);
    expect(res.get(N.dead)?.outcome).toBe('failed');
    expect(res.get(N.dead)?.reason).toBeTruthy();
    expect(res.get(N.noRoute)).toMatchObject({ outcome: 'failed', interface: null });
    expect(res.get(N.noRoute)?.reason).toMatch(/default route/);

    const ok = await nasCol().findOne({ _id: new ObjectId(N.ok) });
    expect(ok?.monitorPorts).toEqual([{ interface: 'sfp-sfpplus1', label: 'Uplink (auto)' }]);
    expect((await nasCol().findOne({ _id: new ObjectId(N.hasPort) }))?.monitorPorts).toEqual([
      { interface: 'ether5' },
    ]);
    const audit = await h.db.collection('audit_logs').find({ action: 'nas.uplink_detect' }).toArray();
    expect(audit.map((a) => a.entity.id).sort()).toEqual([N.ok, N.v6].sort());

    // The live speed card sees the new ports at once.
    const speed = await admin.req('GET', '/api/v1/network/live-speed?choices=1');
    const choice = byId(speed.body.choices as { id: string; monitored: boolean }[]);
    expect(choice.get(N.ok)?.monitored).toBe(true);
    expect(choice.get(N.v6)?.monitored).toBe(true);

    const again = await admin.req('POST', DETECT, { nasIds: [N.ok, N.v6] });
    expect((again.body.results as Result[]).map((x) => [x.outcome, x.interface])).toEqual([
      ['skipped', 'sfp-sfpplus1'],
      ['skipped', 'ether1'],
    ]);
    expect((await nasCol().findOne({ _id: new ObjectId(N.ok) }))?.version).toBe(ok?.version);
  });

  it('never overwrites a port saved while the router was being asked', async () => {
    const id = await withApi('127.0.0.69', okPort);
    const read = await nasCol().findOne({ _id: new ObjectId(id) });
    // The race: a port lands after the read, before the save.
    await nasCol().updateOne(
      { _id: new ObjectId(id) },
      { $set: { monitorPorts: [{ interface: 'ether9' }] } },
    );
    const svc = h.app.get(RouterLiveService) as unknown as {
      detectOne: (c: unknown, n: unknown) => Promise<Result>;
    };
    const out = await svc.detectOne({ userId: new ObjectId() }, read);
    expect(out).toMatchObject({ outcome: 'skipped', reason: 'A monitored port was set meanwhile' });
    expect((await nasCol().findOne({ _id: new ObjectId(id) }))?.monitorPorts).toEqual([
      { interface: 'ether9' },
    ]);
  });

  it('rate-limited per user (5 calls a minute)', async () => {
    await h.db.collection('rate_limits').deleteMany({}); // the refused calls above counted too
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await r1User.req('POST', DETECT, { nasIds: [N.r1] })).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});
