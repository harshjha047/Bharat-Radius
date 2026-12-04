import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

let h: Harness;
let admin: Client;
let support: Client;
let anon: Client;

const report = {
  identity: 'POP-Setup',
  version: '7.16.2 (stable)',
  board: 'CCR2004-1G-12S+2XS',
  apiPort: '8728',
  apiDisabled: 'false',
  apiOpenToAll: 'true',
  apiSslPort: '8729',
  apiSslDisabled: 'false',
  apiSslCertificate: 'true',
  natted: 'true',
  apiEnabledByScript: 'false',
  pools: ['pppoe-pool'],
  hotspotProfiles: ['default', 'hsprof1'],
  dhcpServers: ['dhcp-static'],
  pppoeInterfaces: ['vlan100'],
  uplinks: ['sfp-sfpplus1', 'ether1'],
};

const tokenOf = (url: string) => url.split('/nas-setup/')[1]!;
const pwOf = (script: string) => /:local apiPassword "([^"]*)"/.exec(script)?.[1];
const step = (body: Record<string, any>, key: string) =>
  (body.steps as { key: string; state: string }[]).find((x) => x.key === key);
const doc = (id: string) => h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });

beforeAll(async () => {
  h = await startHarness({
    RADIUS_PUBLIC_HOST: '198.51.100.5',
    ROUTER_API_SOURCE_IPS: '192.0.2.10,192.0.2.11',
  });
  const t = await seedTenant(h.db, 'setup', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: t,
      email: 'admin@setup.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 'sup@setup.in', roles: [await roleId(h.db, 'Support')] }),
  );
  anon = new Client(h, null);
});
afterAll(() => h?.close());

describe('one-line router setup', () => {
  it('issues a single-use link, serves the filled-in script once, takes the report and promotes the API login', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Setup', ip: '203.0.113.90' });
    const id: string = n.body.id;
    expect(n.body.setupState).toBe('none');
    expect((await support.req('POST', `/api/v1/nas/${id}/setup`, {})).status).toBe(403);

    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { hotspotProfiles: ['hsprof1'] });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.command).toContain(
      `/tool fetch url="${issued.body.scriptUrl}" check-certificate=yes-without-crl`,
    );
    expect(issued.body.command).toContain('/file remove isp-radius-setup.rsc');
    const secret = (await admin.req('GET', `/api/v1/nas/${id}/secret`)).body.radiusSecret as string;
    const script = issued.body.script as string;
    expect(script).toContain(`:local radiusSecret "${secret}"`);
    expect(script).toContain(':local radiusIp "198.51.100.5"');
    expect(script).toContain(':local srcAddress "203.0.113.90"');
    expect(script).toContain(':local apiIps {"192.0.2.10";"192.0.2.11"}');
    // CoA from the app IP and every outbound IP (F2); encrypted API by default, plain only on request (F4).
    expect(script).toContain(':local coaIps {"198.51.100.5";"192.0.2.10";"192.0.2.11"}');
    expect(script).toContain(':local apiTls true');
    expect(script).toContain(':local enablePlainApi false');
    expect(script).toContain(':local hotspotProfiles {"hsprof1"}');
    expect(script).toContain(':local apiUser "isp-radius-api"');

    const token = tokenOf(issued.body.scriptUrl);
    const stored = await doc(id);
    expect(stored?.setup?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(
      (await admin.req('GET', '/api/v1/nas?needsSetup=true')).body.items.map((x: { id: string }) => x.id),
    ).toContain(id);

    const fetched = await anon.req('GET', `/api/v1/nas-setup/${token}`);
    expect(fetched.status).toBe(200);
    expect(String(fetched.headers['content-type'])).toContain('text/plain');
    expect(fetched.raw.toString()).toContain(`:local reportUrl "${issued.body.scriptUrl}/report"`);
    expect((await anon.req('GET', `/api/v1/nas-setup/${token}`)).status).toBe(410);

    const r = await anon.req('POST', `/api/v1/nas-setup/${token}/report`, { ...report, errors: 'hotspot,' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await anon.req('POST', `/api/v1/nas-setup/${token}/report`, report)).status).toBe(410);

    const after = await doc(id);
    expect(after?.setup?.tokenHash).toBeUndefined();
    expect(after?.setup?.pendingApi).toBeUndefined();
    expect(after?.setup?.completedAt).toBeInstanceOf(Date);
    expect(after?.setup?.errors).toEqual(['hotspot']);
    expect(after?.api).toMatchObject({ enabled: true, port: 8729, tls: true, username: 'isp-radius-api' });
    expect(after?.routerOsVersion).toBe('7');
    expect(after?.monitorPorts).toEqual([
      { interface: 'sfp-sfpplus1', label: 'Uplink' },
      { interface: 'vlan100', label: 'PPPoE' },
    ]);
    expect(after?.discovered).toMatchObject({ natted: true, pools: ['pppoe-pool'], seenFrom: '127.0.0.1' });

    const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
    expect(view).toMatchObject({ setupState: 'done', routerOsBuild: '7.16.2 (stable)', apiEnabled: true });
    expect(view.setupCompletedAt).toBeTruthy();
    const api = (await admin.req('GET', `/api/v1/nas/${id}/api`)).body;
    expect(api).toMatchObject({ managed: true, openToAll: true, hasPassword: true });
    const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(step(st, 'script')).toMatchObject({ state: 'warn' });
    expect(st.attempt).toMatchObject({ state: 'reported', errors: ['hotspot'] });

    // A new link keeps the router "done", reuses the managed password (F5, F6) and starts a new attempt.
    const again = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
    expect(pwOf(again.body.script)).toBe(pwOf(script));
    const third = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
    expect(pwOf(third.body.script)).toBe(pwOf(script));
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({ setupState: 'pending' });
    const st2 = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(st2.completedAt).toBe(st.completedAt);
    expect(st2.attempt).toMatchObject({ state: 'active', link: 'unused' });
    expect(st2.waiting).toBe(true);
    // An abandoned attempt ends; the router stays set up.
    await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
      { _id: new ObjectId(id) },
      // radiusId: the sync worker does not run here; "Syncing" would keep the page waiting.
      { $set: { 'setup.issuedAt': new Date(Date.now() - 3 * 3_600_000), radiusId: 1 } },
    );
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({ setupState: 'done' });
    const st3 = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(st3.attempt).toMatchObject({ state: 'expired' });
    expect(step(st3, 'script')).toMatchObject({ state: 'warn' });
    expect(st3.waiting).toBe(false);

    const audit = await h.db
      .collection('audit_logs')
      .find({ 'entity.id': id, action: { $in: ['nas.setup_issue', 'nas.setup_fetch', 'nas.setup_report'] } })
      .toArray();
    expect(audit.filter((a) => a.action === 'nas.setup_report')).toHaveLength(1);
    expect(audit.find((a) => a.action === 'nas.setup_issue')?.after?.revealed).toContain('radiusSecret');
    const dump = JSON.stringify(audit);
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain(pwOf(script));
    expect(dump).not.toContain(token);
  });

  it('two reports at once: one is applied and audited, the other gets 410 (F9)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Race', ip: '203.0.113.93' });
    const issued = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
    const token = tokenOf(issued.body.scriptUrl);
    const rs = await Promise.all([
      anon.req('POST', `/api/v1/nas-setup/${token}/report`, report),
      anon.req('POST', `/api/v1/nas-setup/${token}/report`, report),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 410]);
    expect(
      await h.db
        .collection('audit_logs')
        .countDocuments({ 'entity.id': n.body.id, action: 'nas.setup_report' }),
    ).toBe(1);
  });

  it('status is read-only for everyone; re-test is write-only, rate limited, never enables or downgrades (F1, F4)', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Auto', ip: '203.0.113.91' });
      const id: string = n.body.id;
      const put = (body: object) =>
        admin.req('PUT', `/api/v1/nas/${id}/api`, {
          enabled: true,
          auto: true,
          host: '127.0.0.1',
          port: f.port,
          username: 'api',
          monitorPorts: [],
          ...body,
        });

      // Plain only because the admin allows it (tls:false); the login error names the step.
      const bad = await put({ tls: false, password: 'wrong' });
      expect(bad.status).toBe(200);
      expect(bad.body.check).toMatchObject({ ok: false, step: 'login' });
      const ok = await put({ tls: false, password: 'secret' });
      expect(ok.body.check).toMatchObject({ ok: true, port: f.port, tls: false });
      // Requiring TLS never falls back to plain: the router only speaks plain, so it fails and tls stays true.
      const tlsOnly = await put({ tls: true, password: 'secret' });
      expect(tlsOnly.body.check.ok).toBe(false);
      expect(tlsOnly.body.check.attempts.every((a: { tls: boolean }) => a.tls)).toBe(true);
      expect((await doc(id))?.api).toMatchObject({ tls: true, port: f.port });

      // Disabled login: status (Admin and Support) and re-test change nothing.
      await put({ tls: false, password: 'secret', enabled: false, auto: false });
      // Let the fire-and-forget health write of the earlier test land before taking the snapshot.
      await new Promise((r) => setTimeout(r, 300));
      const before = JSON.stringify(await doc(id));
      for (const c of [admin, support]) {
        const st = await c.req('GET', `/api/v1/nas/${id}/setup/status`);
        expect(st.status, JSON.stringify(st.body)).toBe(200);
        expect(step(st.body, 'api')).toMatchObject({ state: 'skip' });
      }
      expect(JSON.stringify(await doc(id))).toBe(before);
      expect((await support.req('POST', `/api/v1/nas/${id}/setup/verify`)).status).toBe(403);
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      expect(v.body).toMatchObject({ api: null, coaProbe: 'queued' });
      expect(v.body.apiSkipped).toMatch(/turned off/);
      const afterVerify = await doc(id);
      expect(afterVerify?.api?.enabled).toBe(false);
      expect(afterVerify?.coaProbe?.requestedAt).toBeInstanceOf(Date);
      expect(
        await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
      ).toBe(1);
      expect((await admin.req('POST', `/api/v1/nas/${id}/setup/verify`)).status).toBe(429);
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st.coa.probe).toBe('queued');
      expect(st.waiting).toBe(true);

      // Enabled plain login on a non-standard port: re-test keeps it (no downgrade, nothing to change).
      await put({ tls: false, password: 'secret' });
      await h.db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: new ObjectId(id) }, { $unset: { verifyAt: '' } });
      const v2 = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v2.body.api).toMatchObject({ ok: true, saved: false });
      expect((await doc(id))?.api).toMatchObject({ enabled: true, tls: false, port: f.port });
      expect(
        await h.db.collection('audit_logs').countDocuments({ 'entity.id': id, action: 'nas.setup_verify' }),
      ).toBe(2);

      const rm = await admin.req('GET', `/api/v1/nas/${id}/setup/remove-script`);
      expect(rm.body.script).toContain('/user remove [find where name="isp-radius-api"]');
    } finally {
      await f.close();
    }
  });

  it('re-test takes the script-made login into use when its report never arrived (F5)', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-File', ip: '203.0.113.94' });
      const id: string = n.body.id;
      await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
      // The fake router accepts user "api" / "secret": stand in for what the script created.
      const d = await doc(id);
      const fc = new FieldCrypto(h.config.FIELD_ENCRYPTION_KEY);
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            'setup.pendingApi': { username: 'api', password: fc.encrypt('secret', `nas.api:${id}`) },
            api: {
              enabled: true,
              host: '127.0.0.1',
              port: f.port,
              tls: false,
              username: 'isp-radius-api',
              password: d!.setup!.pendingApi!.password,
            },
          },
        },
      );
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.body.api, JSON.stringify(v.body)).toMatchObject({ ok: true, promoted: true });
      expect((await doc(id))?.api).toMatchObject({ username: 'api', enabled: true });
      expect((await doc(id))?.setup?.pendingApi).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it('router API destinations: reserved addresses refused; private ones only in approved networks (F7)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Dest', ip: '203.0.113.95' });
    const id: string = n.body.id;
    const put = (host: string) =>
      admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        host,
        port: 8729,
        tls: true,
        username: 'api',
        password: 'pw-123456',
        monitorPorts: [],
      });
    expect((await put('169.254.169.254')).status).toBe(403);
    expect((await put('0.0.0.0')).status).toBe(403);
    // ISP's own router, no approved list: private stays allowed (existing deployments).
    expect((await put('10.20.1.1')).status).toBe(200);
    const t = await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: ['10.30.0.0/16'] });
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    expect(t.body.routerApiNetworks).toEqual(['10.30.0.0/16']);
    expect((await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: ['nope'] })).status).toBe(400);
    const n2 = await admin.req('POST', '/api/v1/nas', { name: 'POP-Dest2', ip: '203.0.113.96' });
    const put2 = (host: string) =>
      admin.req('PUT', `/api/v1/nas/${n2.body.id}/api`, {
        enabled: true,
        host,
        port: 8729,
        tls: true,
        username: 'api',
        password: 'pw-123456',
        monitorPorts: [],
      });
    expect((await put2('10.30.4.4')).status).toBe(200);
    // Once the ISP lists its networks, other private ranges are refused, also for its own routers.
    expect((await put2('10.20.1.1')).status).toBe(403);
    await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: [] });
  });

  it('fallback IP change needs its secret; expired, unknown and malformed links are refused (F11)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Old', ip: '203.0.113.92' });
    const first = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {
      fallback: { ip: '198.51.100.20', secret: 'Old-Secret-1' },
    });
    expect(first.status).toBe(201);
    expect(
      (await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, { fallback: { ip: '198.51.100.21' } }))
        .status,
    ).toBe(400);
    const same = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {
      fallback: { ip: '198.51.100.20' },
    });
    expect(same.status).toBe(201);
    expect(same.body.script).toContain(':local fallbackSecret "Old-Secret-1"');

    const token = tokenOf(same.body.scriptUrl);
    await h.db
      .collection<NasDeviceDoc>('nas_devices')
      .updateOne(
        { _id: new ObjectId(n.body.id) },
        { $set: { 'setup.expiresAt': new Date(Date.now() - 1000) } },
      );
    expect((await anon.req('GET', `/api/v1/nas-setup/${token}`)).status).toBe(410);
    expect((await anon.req('GET', `/api/v1/nas-setup/${'A'.repeat(43)}`)).status).toBe(410);
    expect((await anon.req('GET', '/api/v1/nas-setup/short')).status).toBe(400);
    const st = await admin.req('GET', `/api/v1/nas/${n.body.id}/setup/status`);
    expect(st.body.attempt).toMatchObject({ state: 'active', link: 'expired' });
  });

  it('a RADIUS host that is not an IPv4 address never produces a script (F3)', async () => {
    const h2 = await startHarness({
      RADIUS_PUBLIC_HOST: 'radius.example.test',
      ROUTER_APP_IP: '198.51.100.5',
    });
    try {
      const t = await seedTenant(h2.db, 'setup2', HOST);
      const a = await signIn(
        h2,
        await seedUser(h2, {
          tenantId: t,
          email: 'a@setup2.in',
          roles: [await roleId(h2.db, 'ISP Admin')],
          totp: true,
        }),
      );
      const n = await a.req('POST', '/api/v1/nas', { name: 'POP-Host', ip: '203.0.113.97' });
      const r = await a.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
      expect(r.status).toBe(409);
      expect(r.body.error.message).toMatch(/IPv4/);
      expect(
        (await h2.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(n.body.id) }))
          ?.setup,
      ).toBeUndefined();
    } finally {
      await h2.close();
    }
  });
});
