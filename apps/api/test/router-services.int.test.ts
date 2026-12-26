import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { RouterLiveService } from '../src/network/router-live.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';
import { MemRouter } from './mem-routeros.js';

/** Hotspots and DHCP servers of a router: listed after "Add router", connected to RADIUS by a tick. Synthetic data. */
const ENGINEER = 'noc-eng';
const ENGINEER_PW = 'Canary-Engineer-Pw-91x';
let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;
let dir = '';
let tls: { key: string; cert: string };
const closers: (() => Promise<void>)[] = [];
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const doc = async (id: string) => (await col().findOne({ _id: new ObjectId(id) }))!;
const panelWrites = (r: MemRouter) =>
  r.calls.filter((c) => c.user === 'isp-radius-api' && !c.words[0]!.endsWith('/print'));
let nextIp = 120;

/** Added and set up with one click, over api-ssl or over plain api. */
async function router(encrypted: boolean, version = '7.24.7 (stable)') {
  const ip = `127.0.0.${nextIp++}`;
  const r = new MemRouter({ version });
  r.user(ENGINEER, ENGINEER_PW, 'full');
  for (const p of ['hsp', 'other']) r.add('/ip/hotspot/profile', { name: p, 'use-radius': 'false' });
  r.add('/ip/hotspot', { name: 'hs1', interface: 'ether3', profile: 'hsp' });
  r.add('/ip/hotspot', { name: 'hs2', interface: 'ether4', profile: 'other' });
  r.add('/ip/dhcp-server', { name: 'dhcp1', interface: 'ether5', 'use-radius': 'no' });
  const s = await r.serve({ host: ip, ...(encrypted ? { tls } : {}) });
  closers.push(s.close);
  const n = await admin.req('POST', '/api/v1/nas', { name: `svc-${ip}`, ip });
  const id: string = n.body.id;
  const p = await admin.req('POST', `/api/v1/nas/${id}/setup/push`, {
    username: ENGINEER,
    password: ENGINEER_PW,
    port: s.port,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  expect(p.body.transport.tls).toBe(encrypted);
  return { r, id };
}
const list = (id: string, c = admin) => c.req('GET', `/api/v1/nas/${id}/services`);
const connect = (id: string, body: Record<string, unknown>, c = admin) =>
  c.req('POST', `/api/v1/nas/${id}/services`, body);
const policy = (r: MemRouter) => r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'svc-'));
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=svc.test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')],
    { stdio: 'ignore' },
  );
  tls = { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  h = await startHarness({ RADIUS_PUBLIC_HOST: '198.51.100.5', ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  const tenantId = await seedTenant(h.db, 'svc', HOST);
  const totp = { roles: [await roleId(h.db, 'ISP Admin')], totp: true };
  admin = await signIn(h, await seedUser(h, { tenantId, email: 'admin@svc.in', ...totp }));
  support = await signIn(
    h,
    await seedUser(h, { tenantId, email: 'sup@svc.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const o = await seedTenant(h.db, 'othersvc');
  otherAdmin = await signIn(
    h,
    await seedUser(h, { tenantId: o, email: 'admin@othersvc.in', ...totp }),
    'othersvc',
  );
});
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await h.db.collection('rate_limits').deleteMany({});
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await h?.close();
});

describe('Hotspots and DHCP servers after "Add router"', () => {
  it.each(['6.49.23 (long-term)', '7.24.7 (stable)'])(
    'api-ssl, RouterOS %s: the panel may write; only the ticked one is connected, read back and remembered',
    async (version) => {
      const { r, id } = await router(true, version);
      expect(policy(r)).toBe('api,read,write,test');
      const l = await list(id);
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      expect(l.body).toMatchObject({
        canWrite: true,
        hotspots: [
          { profile: 'hsp', servers: [{ name: 'hs1', interface: 'ether3' }], radius: false },
          { profile: 'other', radius: false },
        ],
        dhcpServers: [{ name: 'dhcp1', interface: 'ether5', radius: false }],
      });
      expect(panelWrites(r)).toEqual([]);

      const c = await connect(id, { hotspotProfiles: ['hsp'], dhcpServers: [] });
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(c.body).toMatchObject({
        commands: [],
        hotspots: [
          { profile: 'hsp', radius: true },
          { profile: 'other', radius: false },
        ],
        dhcpServers: [{ name: 'dhcp1', radius: false }],
      });
      expect(r.t('/radius')[0]!.service).toBe('ppp,hotspot');
      expect(r.t('/ip/dhcp-server')[0]!['use-radius']).toBe('no');
      expect((await doc(id)).radiusServices).toEqual({ hotspotProfiles: ['hsp'], dhcpServers: [] });
      // A later one-line setup keeps it (it rebuilds the RADIUS entry's service list).
      const st = await admin.req('GET', `/api/v1/nas/${id}/setup/status`);
      expect(st.body.options.hotspotProfiles).toEqual(['hsp']);
      expect(
        await h.db.collection('audit_logs').countDocuments({ action: 'nas.services', 'entity.id': id }),
      ).toBe(1);
    },
  );

  it('plain api: read-only login, no write ever; the tick answers with commands to paste', async () => {
    const { r, id } = await router(false);
    // even when the ISP lets the panel manage pools
    await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'setup.options.managePools': true } });
    expect(policy(r)).toBe('api,read,test');
    const l = await list(id);
    expect(l.body).toMatchObject({ canWrite: false });
    expect(l.body.note).toMatch(/unencrypted/i);
    const c = await connect(id, { hotspotProfiles: ['hsp'], dhcpServers: ['dhcp1'] });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.commands.map((x: { key: string }) => x.key)).toEqual(['hotspot', 'dhcp']);
    expect(c.body.commands[0].command).toContain('{"hsp"}');
    expect((await doc(id)).radiusServices).toBeUndefined();

    // The one path the panel writes through refuses plain api, whatever the router would allow.
    r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy = 'api,read,write,test';
    await expect(
      h.app.get(RouterLiveService).command(await doc(id), ['/ip/pool/add', '=name=x']),
    ).rejects.toThrow(/api-ssl/);
    // IP pools: the same answer, nothing sent.
    const p = await admin.req('POST', `/api/v1/nas/${id}/pools`, { name: 'home', cidr: '100.64.9.0/24' });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.sync).toMatchObject({ state: 'manual' });
    expect(p.body.sync.message).toMatch(/api-ssl/);
    expect(panelWrites(r)).toEqual([]);
  });

  it('a read-only login over api-ssl gets commands too', async () => {
    const { r, id } = await router(true);
    r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy = 'api,read,test';
    expect((await list(id)).body).toMatchObject({ canWrite: false });
    const c = await connect(id, { hotspotProfiles: [], dhcpServers: ['dhcp1'] });
    expect(c.body.commands.map((x: { key: string }) => x.key)).toEqual(['dhcp']);
    expect(panelWrites(r)).toEqual([]);
  });

  it('refuses nothing ticked, a name that is not on the router, other ISPs and users without nas.write', async () => {
    const { r, id } = await router(true);
    expect((await connect(id, { hotspotProfiles: [], dhcpServers: [] })).status).toBe(400);
    const gone = await connect(id, { hotspotProfiles: ['nope'], dhcpServers: [] });
    expect(gone.status).toBe(400);
    expect(gone.body.error.message).toMatch(/nope/);
    expect((await list(id, otherAdmin)).status).toBe(404);
    expect((await connect(id, { hotspotProfiles: ['hsp'] }, otherAdmin)).status).toBe(404);
    expect((await connect(id, { hotspotProfiles: ['hsp'] }, support)).status).toBe(403);
    expect(panelWrites(r)).toEqual([]);
  });
});
