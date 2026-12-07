import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc, OutboxDoc } from '@isp/db-mongo';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

let h: Harness;
let tenantA: ObjectId;
let admin: Client;
let support: Client;
let superadmin: Client;

const outboxFor = (entityId: string) =>
  h.db
    .collection<OutboxDoc>('outbox')
    .find({ entityId: new ObjectId(entityId) })
    .toArray();

beforeAll(async () => {
  h = await startHarness();
  tenantA = await seedTenant(h.db, 'alpha', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenantA,
      email: 'admin@alpha.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: tenantA, email: 'sup@alpha.in', roles: [await roleId(h.db, 'Support')] }),
  );
  superadmin = await signIn(
    h,
    await seedUser(h, { tenantId: null, email: 'root@platform.in', totp: true }),
    'platform',
  );
});
afterAll(() => h?.close());

describe('routers (NAS)', () => {
  let id: string;

  it('creates with a generated secret shown once, stored encrypted, queued for RADIUS', async () => {
    const r = await admin.req('POST', '/api/v1/nas', {
      name: 'POP-1 CCR',
      ip: '203.0.113.10',
      routerOsVersion: '7',
    });
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.body.radiusSecret).toMatch(/^[\w-]{24}$/);
    const stored = await h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });
    expect(JSON.stringify(stored)).not.toContain(r.body.radiusSecret);
    expect(h.crypto.decrypt(stored!.radiusSecret, `nas.secret:${id}`)).toBe(r.body.radiusSecret);
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.radiusSecret).toBeUndefined();
    expect((await admin.req('GET', `/api/v1/nas/${id}/secret`)).body).toEqual({
      radiusSecret: r.body.radiusSecret,
      apiPassword: null,
      fallbackSecret: null,
    });
    expect(await outboxFor(id)).toHaveLength(1);
  });

  it('rejects bad input and duplicate IPs', async () => {
    expect((await admin.req('POST', '/api/v1/nas', { name: 'x', ip: '300.1.1.1' })).status).toBe(400);
    expect(
      (
        await admin.req('POST', '/api/v1/nas', {
          name: 'x',
          ip: '203.0.113.11',
          radiusSecret: 'has space in it!!',
        })
      ).status,
    ).toBe(400);
    expect((await admin.req('POST', '/api/v1/nas', { name: 'dup', ip: '203.0.113.10' })).status).toBe(409);
    expect(
      (await admin.req('POST', '/api/v1/nas', { name: 'short', ip: '203.0.113.12', radiusSecret: 'bh@2026' }))
        .status,
    ).toBe(400);
  });

  it('accepts an 8-character secret typed by staff', async () => {
    const r = await admin.req('POST', '/api/v1/nas', {
      name: 'Eight',
      ip: '203.0.113.13',
      radiusSecret: 'bharat@@',
    });
    expect(r.status).toBe(201);
    expect(r.body.radiusSecret).toBeUndefined();
    expect((await admin.req('GET', `/api/v1/nas/${r.body.id}/secret`)).body.radiusSecret).toBe('bharat@@');
  });

  it('accepts RouterOS versions as written in the field ("v6", "6.49.20") and stores the major', async () => {
    const c = await admin.req('POST', '/api/v1/nas', {
      name: 'ROS',
      ip: '203.0.113.50',
      routerOsVersion: 'v6',
    });
    expect(c.status).toBe(201);
    expect(c.body.routerOsVersion).toBe('6');
    for (const [v, want] of [
      ['6.49.20', '6'],
      ['RouterOS 7', '7'],
    ] as const) {
      const r = await admin.req('PATCH', `/api/v1/nas/${c.body.id}`, { routerOsVersion: v });
      expect(r.status).toBe(200);
      expect(r.body.routerOsVersion).toBe(want);
    }
    expect((await admin.req('PATCH', `/api/v1/nas/${c.body.id}`, { routerOsVersion: 'v8' })).status).toBe(
      400,
    );
    expect((await admin.req('DELETE', `/api/v1/nas/${c.body.id}`)).status).toBe(200);
  });

  it('tells staff where routers send RADIUS', async () => {
    const r = await admin.req('GET', '/api/v1/nas/radius-target');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ instance: expect.stringMatching(/^(production|staging)$/) });
    expect(r.body.authPort).toBeGreaterThan(0);
    expect(r.body.apiSourceIps).toEqual(expect.any(Array));
  });

  it('looks up a PIN code for signed-in staff only', async () => {
    const r = await admin.req('GET', '/api/v1/pincodes/201301');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ pincode: '201301', state: 'Uttar Pradesh', stateCode: '09' });
    expect(r.headers['cache-control']).toBe('private, max-age=86400');
    expect((await admin.req('GET', '/api/v1/pincodes/000000')).status).toBe(404);
    expect((await admin.req('GET', '/api/v1/pincodes/12345')).status).toBe(400);
    expect((await new Client(h).req('GET', '/api/v1/pincodes/201301')).status).toBe(401);
  });

  it('rotates the secret and queues each change', async () => {
    const r = await admin.req('PATCH', `/api/v1/nas/${id}`, { rotateSecret: true, coaPort: 1700 });
    expect(r.status).toBe(200);
    expect(r.body.radiusSecret).toMatch(/^[\w-]{24}$/);
    expect(r.body.coaPort).toBe(1700);
    expect(await outboxFor(id)).toHaveLength(2);
  });

  it('support can read but not change routers or see secrets', async () => {
    expect((await support.req('GET', '/api/v1/nas')).status).toBe(200);
    expect((await support.req('PATCH', `/api/v1/nas/${id}`, { name: 'x' })).status).toBe(403);
    expect((await support.req('GET', `/api/v1/nas/${id}/secret`)).status).toBe(403);
  });

  it('delete frees the IP for a new router', async () => {
    expect((await admin.req('DELETE', `/api/v1/nas/${id}`)).status).toBe(200);
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).status).toBe(404);
    expect(await outboxFor(id)).toHaveLength(3);
    expect((await admin.req('POST', '/api/v1/nas', { name: 'POP-1 new', ip: '203.0.113.10' })).status).toBe(
      201,
    );
  });
});

describe('router live (RouterOS API)', () => {
  it('saves the API login (password never returned), reads health, interfaces, traffic, ping and router online', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Live', ip: '203.0.113.77' });
      const id = n.body.id;
      expect((await admin.req('GET', `/api/v1/nas/${id}/live/info`)).status).toBe(409);
      const bad = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        host: '127.0.0.1',
        port: f.port,
        username: 'api',
        password: 'wrong',
      });
      expect(bad.status).toBe(200);
      expect((await admin.req('GET', `/api/v1/nas/${id}/live/info`)).status).toBe(424);
      const put = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        host: '127.0.0.1',
        port: f.port,
        username: 'api',
        password: 'secret',
        monitorPorts: [{ interface: 'sfp-sfpplus1', label: 'Uplink' }],
      });
      expect(put.body).toMatchObject({ enabled: true, hasPassword: true, username: 'api' });
      expect(JSON.stringify(put.body)).not.toContain('secret');
      const stored = await h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });
      expect(JSON.stringify(stored?.api)).not.toContain('"secret"');
      expect(await outboxFor(id)).toHaveLength(1); // only the create: API settings are not a RADIUS change
      // The saved API password reads back (audited reveal), for routers the caller manages.
      expect((await admin.req('GET', `/api/v1/nas/${id}/secret`)).body.apiPassword).toBe('secret');

      const info = await admin.req('GET', `/api/v1/nas/${id}/live/info`);
      expect(info.body).toMatchObject({
        identity: 'POP-Live',
        board: 'RB4011iGS+',
        cpuLoadPct: 7,
        memoryUsedPct: 75,
      });
      const ifaces = await admin.req('GET', `/api/v1/nas/${id}/live/interfaces`);
      expect(ifaces.body.map((i: { name: string }) => i.name)).toEqual([
        'ether1',
        'sfp-sfpplus1',
        '<pppoe-live1>',
      ]);
      const tr = await support.req('GET', `/api/v1/nas/${id}/live/traffic?interfaces=ether1,sfp-sfpplus1`);
      expect(tr.body.interfaces).toEqual([
        { name: 'ether1', rxBps: 5_000_000, txBps: 20_000_000 },
        { name: 'sfp-sfpplus1', rxBps: 5_000_000, txBps: 20_000_000 },
      ]);
      const ping = await admin.req('GET', `/api/v1/nas/${id}/live/ping?address=1.1.1.1`);
      expect(ping.body).toMatchObject({
        sent: 3,
        received: 2,
        lossPct: 33,
        minMs: 10,
        avgMs: 11.25,
        maxMs: 12.5,
      });
      expect((await admin.req('GET', `/api/v1/nas/${id}/live/online`)).body).toEqual({ pppActive: 7 });
      expect((await admin.req('GET', `/api/v1/nas/${id}/live/traffic?interfaces=bad;name`)).status).toBe(400);
      const list = await admin.req('GET', '/api/v1/nas?limit=200');
      expect(list.body.items.find((x: { id: string }) => x.id === id)).toMatchObject({
        apiEnabled: true,
        monitorPorts: [{ interface: 'sfp-sfpplus1', label: 'Uplink' }],
      });
      expect(
        (await support.req('PUT', `/api/v1/nas/${id}/api`, { enabled: false, username: 'x' })).status,
      ).toBe(403);
    } finally {
      await f.close();
    }
  });
});

describe('plans', () => {
  let id: string;
  const base = { name: 'Home 50', downloadKbps: 50_000, uploadKbps: 25_000, pricePaise: 49_900 };

  it('derives the MikroTik rate and defaults GST fields', async () => {
    const r = await admin.req('POST', '/api/v1/plans', base);
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.body).toMatchObject({
      rateLimit: '25M/50M',
      gstRatePercent: 18,
      hsnSac: '998422',
      validityDays: 30,
      simUse: 1,
    });
    expect(await outboxFor(id)).toHaveLength(1);
  });

  it('enforces cap ⇒ FUP speed, burst sanity and reserved attributes', async () => {
    const bad = (body: object) =>
      admin.req('POST', '/api/v1/plans', { ...base, name: `x${Math.random()}`, ...body });
    expect((await bad({ dataCapBytes: 100e9 })).status).toBe(400);
    expect((await bad({ dataCapBytes: 100e9, fup: { downloadKbps: 60_000, uploadKbps: 1000 } })).status).toBe(
      400,
    );
    expect(
      (
        await bad({
          burst: {
            downloadKbps: 40_000,
            uploadKbps: 30_000,
            thresholdDownloadKbps: 1,
            thresholdUploadKbps: 1,
            timeSecs: 8,
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (await bad({ extraAttributes: [{ attribute: 'Mikrotik-Rate-Limit', value: '1M/1M' }] })).status,
    ).toBe(400);
    expect((await admin.req('POST', '/api/v1/plans', base)).status).toBe(409);
  });

  it('a partial update keeps unmentioned fields and recomputes rates', async () => {
    const r = await admin.req('PATCH', `/api/v1/plans/${id}`, {
      downloadKbps: 100_000,
      dataCapBytes: 500e9,
      fup: { downloadKbps: 5000, uploadKbps: 5000 },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      rateLimit: '25M/100M',
      fupRate: '5M/5M',
      fupCycle: 'billing_cycle',
      pricePaise: 49_900,
    });
    const cleared = await admin.req('PATCH', `/api/v1/plans/${id}`, { dataCapBytes: null, fup: null });
    expect(cleared.body).toMatchObject({ dataCapBytes: null, fup: null, fupRate: null, fupCycle: null });
    expect((await admin.req('PATCH', `/api/v1/plans/${id}`, { status: 'archived' })).body.status).toBe(
      'archived',
    );
  });

  it('support reads plans, cannot edit', async () => {
    expect((await support.req('GET', `/api/v1/plans/${id}`)).status).toBe(200);
    expect((await support.req('PATCH', `/api/v1/plans/${id}`, { name: 'x' })).status).toBe(403);
  });
});

describe('tenants', () => {
  it('staff edit their own RADIUS settings; the change is queued', async () => {
    const r = await admin.req('PATCH', '/api/v1/tenant', { radius: { expiredRate: '512k/512k' } });
    expect(r.status).toBe(200);
    expect(r.body.radius).toMatchObject({
      expiredMode: 'reject',
      expiredRate: '512k/512k',
      interimInterval: 300,
    });
    expect(await outboxFor(tenantA.toHexString())).toHaveLength(1);
  });

  it('expired handling switches between reject and walled', async () => {
    const r = await admin.req('PATCH', '/api/v1/tenant', { radius: { expiredMode: 'walled' } });
    expect(r.status).toBe(200);
    expect(r.body.radius.expiredMode).toBe('walled');
    const bad = await admin.req('PATCH', '/api/v1/tenant', { radius: { expiredMode: 'free' } });
    expect(bad.status).toBe(400);
  });

  it('the ISP admin turns the sidebar Updates banner on and off for all staff', async () => {
    expect((await support.req('GET', '/api/v1/auth/me')).body.showUpdates).toBe(false);
    expect((await support.req('PATCH', '/api/v1/tenant', { showUpdates: true })).status).toBe(403);
    const on = await admin.req('PATCH', '/api/v1/tenant', { showUpdates: true });
    expect(on.status).toBe(200);
    expect(on.body.showUpdates).toBe(true);
    expect((await support.req('GET', '/api/v1/auth/me')).body.showUpdates).toBe(true);
    await admin.req('PATCH', '/api/v1/tenant', { showUpdates: false });
    expect((await support.req('GET', '/api/v1/auth/me')).body.showUpdates).toBe(false);
  });

  it('GSTIN must match the state code', async () => {
    expect((await admin.req('PATCH', '/api/v1/tenant', { gstin: '27ABCDE1234F1Z5' })).status).toBe(400);
    expect((await admin.req('PATCH', '/api/v1/tenant', { gstin: '07ABCDE1234F1Z5' })).status).toBe(200);
  });

  it('only a super-admin creates or suspends ISPs; staff of a suspended ISP are signed out', async () => {
    expect((await admin.req('POST', '/api/v1/tenants', {})).status).toBe(404);
    const created = await superadmin.req('POST', '/api/v1/tenants', {
      slug: 'gamma',
      name: 'Gamma Net',
      legalName: 'Gamma Net Pvt Ltd',
      stateCode: '09',
      address: { line1: '1 Road', city: 'Noida', state: 'UP', pincode: '201301' },
    });
    expect(created.status).toBe(201);
    expect(created.body.radius.expiredRate).toBe('256k/256k');
    expect(
      (await superadmin.req('POST', '/api/v1/tenants', { ...created.body, slug: 'platform' })).status,
    ).toBe(400);

    const g = new ObjectId(created.body.id);
    const gAdmin = await signIn(
      h,
      await seedUser(h, { tenantId: g, email: 'a@gamma.in', roles: [await roleId(h.db, 'Support')] }),
      'gamma',
    );
    expect((await gAdmin.req('GET', '/api/v1/plans')).status).toBe(200);
    expect(
      (await superadmin.req('PATCH', `/api/v1/tenants/${created.body.id}`, { status: 'suspended' })).status,
    ).toBe(200);
    expect((await gAdmin.req('GET', '/api/v1/plans')).status).toBe(401);
  });
});
