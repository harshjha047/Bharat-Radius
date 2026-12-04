import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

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
  apiSslDisabled: 'true',
  apiSslCertificate: 'false',
  natted: 'true',
  apiEnabledByScript: 'false',
  pools: ['pppoe-pool'],
  hotspotProfiles: ['default', 'hsprof1'],
  dhcpServers: ['dhcp-static'],
  pppoeInterfaces: ['vlan100'],
  uplinks: ['sfp-sfpplus1', 'ether1'],
};

const tokenOf = (url: string) => url.split('/nas-setup/')[1]!;
const doc = (id: string) => h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });

beforeAll(async () => {
  h = await startHarness({
    RADIUS_PUBLIC_HOST: '198.51.100.5',
    ROUTER_API_SOURCE_IPS: '192.0.2.10,192.0.2.11',
  });
  const t = await seedTenant(h.db, 'setup', 'setup.example.test');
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
    expect(issued.body.command).toContain(`/tool fetch url="${issued.body.scriptUrl}"`);
    expect(issued.body.command).toContain('/file remove isp-radius-setup.rsc');
    const secret = (await admin.req('GET', `/api/v1/nas/${id}/secret`)).body.radiusSecret as string;
    expect(issued.body.script).toContain(`:local radiusSecret "${secret}"`);
    expect(issued.body.script).toContain(':local radiusIp "198.51.100.5"');
    expect(issued.body.script).toContain(':local srcAddress "203.0.113.90"');
    expect(issued.body.script).toContain(':local apiIps {"192.0.2.10";"192.0.2.11"}');
    expect(issued.body.script).toContain(':local hotspotProfiles {"hsprof1"}');
    expect(issued.body.script).toContain(':local apiUser "isp-radius-api"');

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

    const r = await anon.req('POST', `/api/v1/nas-setup/${token}/report`, report);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await anon.req('POST', `/api/v1/nas-setup/${token}/report`, report)).status).toBe(410);

    const after = await doc(id);
    expect(after?.setup?.tokenHash).toBeUndefined();
    expect(after?.setup?.pendingApi).toBeUndefined();
    expect(after?.api).toMatchObject({ enabled: true, port: 8728, tls: false, username: 'isp-radius-api' });
    expect(after?.routerOsVersion).toBe('7');
    expect(after?.monitorPorts).toEqual([
      { interface: 'sfp-sfpplus1', label: 'Uplink' },
      { interface: 'vlan100', label: 'PPPoE' },
    ]);
    expect(after?.discovered).toMatchObject({ natted: true, pools: ['pppoe-pool'], seenFrom: '127.0.0.1' });

    const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
    expect(view).toMatchObject({ setupState: 'done', routerOsBuild: '7.16.2 (stable)', apiEnabled: true });
    const api = (await admin.req('GET', `/api/v1/nas/${id}/api`)).body;
    expect(api).toMatchObject({ managed: true, openToAll: true, hasPassword: true });

    const audit = await h.db
      .collection('audit_logs')
      .find({ 'entity.id': id, action: { $in: ['nas.setup_issue', 'nas.setup_fetch', 'nas.setup_report'] } })
      .toArray();
    expect(audit.map((a) => a.action).sort()).toEqual([
      'nas.setup_fetch',
      'nas.setup_issue',
      'nas.setup_report',
    ]);
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  it('auto-detects the API port, names the failing step, and the status checklist reads it', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Auto', ip: '203.0.113.91' });
      const id: string = n.body.id;
      const bad = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        auto: true,
        host: '127.0.0.1',
        port: f.port,
        tls: true,
        username: 'api',
        password: 'wrong',
      });
      expect(bad.status).toBe(200);
      expect(bad.body.check).toMatchObject({ ok: false, step: 'login' });
      expect(bad.body.health).toMatchObject({ ok: false, step: 'login' });

      const ok = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        auto: true,
        host: '127.0.0.1',
        port: f.port,
        tls: true,
        username: 'api',
        password: 'secret',
      });
      expect(ok.body.check).toMatchObject({ ok: true, port: f.port, tls: false });
      expect(ok.body).toMatchObject({ port: f.port, tls: false });

      const st = await admin.req('GET', `/api/v1/nas/${id}/setup/status`);
      expect(st.status, JSON.stringify(st.body)).toBe(200);
      expect(st.body.steps.map((s: { key: string }) => s.key)).toEqual([
        'registered',
        'script',
        'radius',
        'api',
        'coa',
      ]);
      expect(st.body.steps.find((s: { key: string }) => s.key === 'api')).toMatchObject({ state: 'ok' });
      expect(st.body.steps.find((s: { key: string }) => s.key === 'script')).toMatchObject({ state: 'skip' });

      const rm = await admin.req('GET', `/api/v1/nas/${id}/setup/remove-script`);
      expect(rm.body.script).toContain('/user remove [find where name="isp-radius-api"]');
    } finally {
      await f.close();
    }
  });

  it('expired, unknown and malformed links are refused', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Old', ip: '203.0.113.92' });
    const issued = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
    const token = tokenOf(issued.body.scriptUrl);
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
    expect(st.body.steps.find((s: { key: string }) => s.key === 'script')).toMatchObject({ state: 'fail' });
  });
});
