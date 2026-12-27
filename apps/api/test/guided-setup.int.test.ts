import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

/** RouterOS v6 guided setup: commands per step, verified by manual verification with the login they create. */
let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;
let rUser: Client;
const r: Record<string, string> = {};

const RADIUS_IP = '198.51.100.5';
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const doc = (id: string) => col().findOne({ _id: new ObjectId(id) });
const step = (body: Record<string, any>, key: string) =>
  (body.steps as { key: string; command: string; readOnly: boolean }[]).find((x) => x.key === key)!;
/** The password the api-user step sets (what an admin pastes). */
const pwOf = (cmd: string) => /:local pw "([^"]+)"/.exec(cmd)?.[1];
const manualRadius = [
  {
    address: RADIUS_IP,
    service: 'ppp',
    'authentication-port': '1812',
    'accounting-port': '1813',
    disabled: 'false',
  },
];
const answerProbe = (id: string, result: 'ack' | 'nak') =>
  col().updateOne(
    { _id: new ObjectId(id) },
    { $set: { 'coaProbe.at': new Date(Date.now() + 1000), 'coaProbe.result': result } },
  );

beforeAll(async () => {
  h = await startHarness({ RADIUS_PUBLIC_HOST: RADIUS_IP, ROUTER_API_SOURCE_IPS: '192.0.2.10,192.0.2.11' });
  const t = await seedTenant(h.db, 'guided', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: t,
      email: 'admin@guided.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 'sup@guided.in', roles: [await roleId(h.db, 'Support')] }),
  );
  r.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Guided One', ownerName: 'Om' })).body.id;
  r.r2 = (await admin.req('POST', '/api/v1/resellers', { name: 'Guided Two', ownerName: 'Tia' })).body.id;
  const u = await seedUser(h, {
    tenantId: t,
    email: 'owner@guided-r1.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(r.r1) } });
  rUser = await signIn(h, u);
  const o = await seedTenant(h.db, 'otherguided');
  otherAdmin = await signIn(
    h,
    await seedUser(h, {
      tenantId: o,
      email: 'admin@otherguided.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'otherguided',
  );
});
afterAll(() => h?.close());

describe('RouterOS v6 guided setup', () => {
  it('picked Hotspot profiles and DHCP servers become two more steps; none by default', async () => {
    const n = await admin.req('POST', '/api/v1/nas', {
      name: 'CCR-v6-hs',
      ip: '127.0.0.29',
      routerOsVersion: '6',
    });
    const g = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup/guided`, {
      hotspotProfiles: ['hsprof1'],
      dhcpServers: ['dhcp-static'],
    });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(step(g.body, 'hotspot').command).toContain('{"hsprof1"}');
    expect(step(g.body, 'dhcp').command).toContain('{"dhcp-static"}');
    const none = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup/guided`, {});
    expect(none.body.steps).toHaveLength(10);
  });

  it('v6: ten steps from this tenant’s settings; login kept encrypted; read-only for the router; not configured yet', async () => {
    const n = await admin.req('POST', '/api/v1/nas', {
      name: 'CCR-v6',
      ip: '127.0.0.21',
      routerOsVersion: '6',
    });
    expect(n.status, JSON.stringify(n.body)).toBe(201);
    const id: string = n.body.id;
    const secret: string = n.body.radiusSecret;
    expect((await support.req('POST', `/api/v1/nas/${id}/setup/guided`, {})).status).toBe(403);

    const g = await admin.req('POST', `/api/v1/nas/${id}/setup/guided`, {});
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.steps.map((s: { key: string }) => s.key)).toEqual([
      'preflight',
      'radius',
      'ppp-aaa',
      'coa-listener',
      'coa-firewall',
      'pay-page',
      'api-group',
      'api-user',
      'api-service',
      'readback',
    ]);
    // Encrypted by default (no consent to plain), standard api-ssl port.
    expect(g.body.login).toEqual({ username: 'isp-radius-api', port: 8729, tls: true });
    expect(step(g.body, 'api-service').command).toContain(':local svcName "api-ssl"');
    // This tenant's and router's values.
    expect(step(g.body, 'radius').command).toContain(`:local ip [:toip "${RADIUS_IP}"]`);
    expect(step(g.body, 'radius').command).toContain(secret);
    expect(step(g.body, 'radius').command).toContain(':local src "127.0.0.21"');
    expect(step(g.body, 'coa-listener').command).toContain('/radius incoming set accept=yes port=3799');
    expect(step(g.body, 'api-user').command).toContain(':local from {"192.0.2.10/32";"192.0.2.11/32"}');
    const pw = pwOf(step(g.body, 'api-user').command)!;
    expect(pw).toMatch(/^[A-Za-z0-9_-]{24}$/);

    const d = await doc(id);
    expect(d?.guidedSetup).toMatchObject({ username: 'isp-radius-api', port: 8729, tls: true });
    // Stored encrypted only; never the plain password.
    expect(JSON.stringify(d?.guidedSetup)).not.toContain(pw);
    expect(d?.api).toBeUndefined();
    // Guided setup never creates or changes an automatic setup attempt.
    expect(d?.setup).toBeUndefined();

    const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(st).toMatchObject({
      routerOsVersion: '6',
      guided: { loginPending: true, adoptedAt: null },
      configured: false,
      done: false,
      method: 'none',
      manual: null,
    });
    // Generating the same commands again keeps the same password (a half-pasted run stays consistent).
    const again = await admin.req('POST', `/api/v1/nas/${id}/setup/guided`, {});
    expect(pwOf(step(again.body, 'api-user').command)).toBe(pw);

    // Audited without the secrets the commands carry.
    const audit = await h.db
      .collection('audit_logs')
      .find({ 'entity.id': id, action: 'nas.setup_guided' })
      .toArray();
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain(pw);
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(audit[0]!.after).toMatchObject({ revealed: ['radiusSecret', 'apiPassword'] });
  });

  it('Verify uses the guided login, takes it into use, and is operational only after the test CoA is answered', async () => {
    const n = await admin.req('POST', '/api/v1/nas', {
      name: 'RB-v6',
      ip: '127.0.0.22',
      routerOsVersion: '6',
    });
    const id: string = n.body.id;
    // Consent to the plain api on a custom port (as on the production CCR1036, PR #142).
    const g = await admin.req('POST', `/api/v1/nas/${id}/setup/guided`, {
      allowPlainApi: true,
      apiPort: 0 + 2726,
    });
    expect(g.status).toBe(201);
    expect(g.body.login).toEqual({ username: 'isp-radius-api', port: 2726, tls: false });
    expect(step(g.body, 'api-service').command).toContain(':local svcName "api"');
    expect(g.body.warnings.join(' ')).toMatch(/Unencrypted api/);

    const f = await fakeRouterOs({
      host: '127.0.0.22',
      password: pwOf(step(g.body, 'api-user').command)!,
      radiusRows: manualRadius,
    });
    try {
      await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'guidedSetup.port': f.port } });
      f.calls.length = 0;
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      expect(v.body).toMatchObject({ state: 'checking' });
      expect(v.body.connection).toEqual({ port: f.port, tls: false, security: 'api, unencrypted' });
      // Read-only on the router.
      expect(f.calls.every((c) => c[0] === '/login' || c[0]!.endsWith('/print'))).toBe(true);
      expect(f.calls.find((c) => c[0] === '/login')).toContain('=name=isp-radius-api');

      const d = await doc(id);
      expect(d?.api).toMatchObject({ enabled: true, username: 'isp-radius-api', port: f.port, tls: false });
      expect(d?.guidedSetup?.password).toBeUndefined();
      expect(d?.guidedSetup?.adoptedAt).toBeInstanceOf(Date);

      // Not operational on its own: waiting for the router's answer to the test CoA.
      let st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st).toMatchObject({
        method: 'none',
        configured: false,
        manual: { state: 'checking' },
        guided: { loginPending: false },
      });
      await answerProbe(id, 'nak');
      st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st).toMatchObject({
        method: 'manual',
        manual: { state: 'verified' },
        configured: false,
        completedAt: null,
      });
      const audit = await h.db
        .collection('audit_logs')
        .find({ 'entity.id': id, action: 'nas.manual_verify' })
        .toArray();
      expect(audit[0]!.after).toMatchObject({ api: { username: 'isp-radius-api', adopted: 'guided-setup' } });

      // R-3: generating the commands again after adoption keeps the adoption; no pending login comes back.
      const adoptedAt = (await doc(id))!.guidedSetup!.adoptedAt!;
      const again = await admin.req('POST', `/api/v1/nas/${id}/setup/guided`, {
        allowPlainApi: true,
        apiPort: 2726,
      });
      expect(again.status).toBe(201);
      // the same password as the saved login (the router keeps working after a re-paste)
      expect(pwOf(step(again.body, 'api-user').command)).toBe(pwOf(step(g.body, 'api-user').command));
      const d2 = await doc(id);
      expect(d2?.guidedSetup?.password).toBeUndefined();
      expect(d2?.guidedSetup?.adoptedAt).toEqual(adoptedAt);
      expect((await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body.guided).toMatchObject({
        loginPending: false,
        adoptedAt: adoptedAt.toISOString(),
      });
    } finally {
      await f.close();
    }
  });

  it('a saved API login wins over the guided one (never replaced)', async () => {
    const f = await fakeRouterOs({ host: '127.0.0.23', radiusRows: manualRadius });
    try {
      const n = await admin.req('POST', '/api/v1/nas', {
        name: 'Saved-v6',
        ip: '127.0.0.23',
        routerOsVersion: '6',
      });
      const id: string = n.body.id;
      await admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        port: f.port,
        tls: false,
        username: 'noc',
        password: 'secret',
        monitorPorts: [],
      });
      const g = await admin.req('POST', `/api/v1/nas/${id}/setup/guided`, {});
      expect(g.body.warnings.join(' ')).toMatch(/already saved/);
      const before = (await doc(id))!.api;
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(v.body.state).toBe('checking');
      expect(f.calls.find((c) => c[0] === '/login')).toContain('=name=noc');
      expect((await doc(id))!.api).toEqual(before);
      expect((await doc(id))!.guidedSetup?.password).toBeDefined();
    } finally {
      await f.close();
    }
  });

  it('v7 keeps the one-line install; other tenants and other resellers get 404; a reseller sets up its own v6 router', async () => {
    const v7 = await admin.req('POST', '/api/v1/nas', {
      name: 'v7',
      ip: '203.0.113.71',
      routerOsVersion: '7',
    });
    const refused = await admin.req('POST', `/api/v1/nas/${v7.body.id}/setup/guided`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/one-line install/);
    expect((await doc(v7.body.id))?.guidedSetup).toBeUndefined();

    const mine = await rUser.req('POST', '/api/v1/nas', {
      name: 'R1 POP',
      ip: '203.0.113.72',
      routerOsVersion: '6',
    });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const ok = await rUser.req('POST', `/api/v1/nas/${mine.body.id}/setup/guided`, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);

    const theirs = await admin.req('POST', '/api/v1/nas', {
      name: 'R2 POP',
      ip: '203.0.113.73',
      routerOsVersion: '6',
      resellerId: r.r2,
    });
    const before = JSON.stringify(await doc(theirs.body.id));
    expect((await rUser.req('POST', `/api/v1/nas/${theirs.body.id}/setup/guided`, {})).status).toBe(404);
    expect((await otherAdmin.req('POST', `/api/v1/nas/${theirs.body.id}/setup/guided`, {})).status).toBe(404);
    expect(JSON.stringify(await doc(theirs.body.id))).toBe(before);
  });
});
