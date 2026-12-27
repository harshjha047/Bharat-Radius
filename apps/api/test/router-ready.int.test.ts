import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { RouterReadyService } from '../src/network/router-ready.js';
import { RouterSetupService } from '../src/network/router-setup.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';
import { MemRouter } from './mem-routeros.js';

/** Operational means ready: our server first, services read back, PPPoE can serve; rechecked hourly. Synthetic data. */
const RADIUS_IP = '198.51.100.5';
const OTHER = '203.0.113.9';
const LOGIN = { username: 'noc-eng', password: 'Canary-Engineer-Pw-91x' };
let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;
let dir = '';
let tls: { key: string; cert: string };
const closers: (() => Promise<void>)[] = [];
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const at = (id: string) => ({ _id: new ObjectId(id) });
const panelWrites = (r: MemRouter) =>
  r.calls.filter((c) => c.user === 'isp-radius-api' && !c.words[0]!.endsWith('/print'));
/** What the router list and the setup page say. */
async function shown(id: string) {
  const n = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
  const s = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
  expect(s.ready).toEqual(n.ready);
  expect(s.push.outcome).toBe(n.oneClick);
  return { outcome: n.oneClick, ready: n.ready };
}
/** The test CoA answered, and the second readback done after a one-click setup. */
async function settle(id: string) {
  await col().updateOne(at(id), {
    $set: {
      'coaProbe.at': new Date(Date.now() + 1000),
      'coaProbe.result': 'nak',
      'apiPush.confirm.nextAt': new Date(0),
    },
  });
  await h.app.get(RouterSetupService).runPushConfirms();
}
/** One-click setup; a minute after any other check. */
async function oneClick(id: string, port: number) {
  await col().updateOne(at(id), { $unset: { verifyAt: '' } });
  const p = await admin.req('POST', `/api/v1/nas/${id}/setup/push`, { ...LOGIN, port });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  await settle(id);
}
/** An admin presses Verify. */
async function verify(id: string) {
  await col().updateOne(at(id), { $unset: { verifyAt: '' } });
  const p = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  await settle(id);
}
async function tickHotspot(id: string) {
  const t = await admin.req('POST', `/api/v1/nas/${id}/services`, { hotspotProfiles: ['hsp'] });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  await h.app.get(RouterReadyService).runDue();
}
const noPppoe = (r: MemRouter) => void r.t('/interface/pppoe-server/server').splice(0);
/** The hourly check, an hour later. */
async function hourLater(id: string) {
  await col().updateOne(at(id), { $set: { 'ready.nextAt': new Date(Date.now() - 1) } });
  return h.app.get(RouterReadyService).runDue();
}
let nextIp = 160;

/** Added and set up with one click, test CoA answered, second readback done. */
async function router(encrypted = true, prepare: (r: MemRouter) => void = () => {}) {
  const ip = `127.0.0.${nextIp++}`;
  const r = new MemRouter({ version: '7.24.7 (stable)' });
  r.user(LOGIN.username, LOGIN.password, 'full');
  r.add('/ip/hotspot/profile', { name: 'hsp', 'use-radius': 'false' });
  r.add('/ip/hotspot', { name: 'hs1', interface: 'ether3', profile: 'hsp', disabled: 'false' });
  prepare(r);
  const s = await r.serve({ host: ip, ...(encrypted ? { tls } : {}) });
  closers.push(s.close);
  const id: string = (await admin.req('POST', '/api/v1/nas', { name: `ready-${ip}`, ip })).body.id;
  await oneClick(id, s.port);
  return { r, id, ip, port: s.port, close: s.close };
}
const first = (id: string, c = admin) => c.req('POST', `/api/v1/nas/${id}/radius-first`);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ready-'));
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=ready.test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')],
    { stdio: 'ignore' },
  );
  tls = { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  h = await startHarness({ RADIUS_PUBLIC_HOST: RADIUS_IP, ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  const tenantId = await seedTenant(h.db, 'ready', HOST);
  const totp = { roles: [await roleId(h.db, 'ISP Admin')], totp: true };
  admin = await signIn(h, await seedUser(h, { tenantId, email: 'admin@ready.in', ...totp }));
  support = await signIn(
    h,
    await seedUser(h, { tenantId, email: 'sup@ready.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const o = await seedTenant(h.db, 'otherready');
  otherAdmin = await signIn(
    h,
    await seedUser(h, { tenantId: o, email: 'admin@otherready.in', ...totp }),
    'otherready',
  );
});
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await col().updateMany({}, { $set: { status: 'disabled' } });
  await h.db.collection('rate_limits').deleteMany({});
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await h?.close();
});

describe('Operational means ready', () => {
  it('another server first: not Operational, said; one confirmed click puts ours first, nothing else changes', async () => {
    const { r, id } = await router(true, (x) => {
      x.add('/radius', { address: OTHER, service: 'ppp', comment: 'old server', disabled: 'false' });
      x.add('/radius', { address: OTHER, service: 'login', disabled: 'false' });
    });
    expect(await shown(id)).toMatchObject({
      outcome: 'not_ready',
      ready: {
        ok: false,
        otherFirst: true,
        reason: `Another RADIUS server (${OTHER}) is before ours for PPPoE.`,
      },
    });
    // Never moved on its own.
    await hourLater(id);
    expect(r.t('/radius').map((x) => x.address)).toEqual([OTHER, OTHER, RADIUS_IP]);
    expect(panelWrites(r)).toEqual([]);

    expect((await first(id, support)).status).toBe(403);
    expect((await first(id, otherAdmin)).status).toBe(404);
    expect(panelWrites(r)).toEqual([]);

    const res = await first(id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ command: null, ready: { ok: true, otherFirst: false } });
    expect(r.t('/radius').map((x) => [x.address, x.service])).toEqual([
      [RADIUS_IP, 'ppp'],
      [OTHER, 'ppp'],
      [OTHER, 'login'],
    ]);
    expect(panelWrites(r).map((c) => c.words[0])).toEqual(['/radius/move']);
    expect((await shown(id)).outcome).toBe('operational');
    expect(
      await h.db.collection('audit_logs').countDocuments({ action: 'nas.radius_first', 'entity.id': id }),
    ).toBe(1);
  });

  it('plain api: never a write; the button answers with a command to paste', async () => {
    const { r, id } = await router(false, (x) => {
      x.add('/radius', { address: OTHER, service: 'ppp', disabled: 'false' });
    });
    const res = await first(id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.command).toContain('/radius move');
    expect(res.body.ready.otherFirst).toBe(true);
    expect(panelWrites(r)).toEqual([]);
  });

  it('hourly, read-only: a lost service leaves Operational with the reason, and comes back when it is fixed', async () => {
    const { r, id } = await router();
    const tick = await admin.req('POST', `/api/v1/nas/${id}/services`, { hotspotProfiles: ['hsp'] });
    expect(tick.status, JSON.stringify(tick.body)).toBe(201);
    // Due right after the tick, then not again for an hour.
    const ready = h.app.get(RouterReadyService);
    expect(await ready.runDue()).toBe(1);
    expect(await ready.runDue()).toBe(0);
    expect(await shown(id)).toMatchObject({ outcome: 'operational', ready: { ok: true, reason: '' } });
    const next = (await col().findOne(at(id)))!.ready!.nextAt.getTime() - Date.now();
    expect(next).toBeGreaterThan(59 * 60_000);
    expect(next).toBeLessThanOrEqual(60 * 60_000);

    const writes = panelWrites(r).length;
    const profile = r.t('/ip/hotspot/profile')[0]!;
    profile['use-radius'] = 'false';
    expect(await hourLater(id)).toBe(1);
    for (let i = 0; i < 2; i++) {
      expect(await shown(id)).toMatchObject({
        outcome: 'not_ready',
        ready: { ok: false, otherFirst: false, reason: 'Hotspot profile hsp no longer uses our RADIUS.' },
      });
      await hourLater(id); // stays reported
    }
    profile['use-radius'] = 'true';
    r.t('/ppp/profile')[0]!['local-address'] = '';
    await hourLater(id);
    expect((await shown(id)).ready.reason).toMatch(/profile default, which has no local address/);
    r.t('/ppp/profile')[0]!['local-address'] = '100.64.0.1';
    await hourLater(id);
    expect((await shown(id)).outcome).toBe('operational');
    expect(panelWrites(r)).toHaveLength(writes);
    // Only changes are audited: lost, back.
    const log = await h.db
      .collection('audit_logs')
      .find({ action: 'nas.ready_check', 'entity.id': id })
      .sort({ _id: 1 })
      .toArray();
    expect(log.map((x) => x.after.ready)).toEqual([false, true]);
  });

  it('a fixed pool saved while the router was offline: the hourly check learns the router’s own addresses, read-only', async () => {
    const { r, id, close } = await router();
    r.add('/ip/address', { address: '198.18.95.1/28', interface: 'ether4' });
    r.t('/ppp/profile')[0]!['local-address'] = '198.18.95.2';
    await h.db
      .collection('tenants')
      .updateOne({ slug: 'ready' }, { $set: { 'features.advancedAddressing': true } });
    await close();
    const p = await admin.req('POST', `/api/v1/nas/${id}/pools`, {
      name: 'fx-offline',
      cidr: '198.18.95.0/28',
      use: 'fixed',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const free = async () => {
      const f = await admin.req('GET', `/api/v1/nas/${id}/fixed-ips/free`);
      return JSON.stringify(f.body);
    };
    expect(await free()).toContain('198.18.95.1"');
    // Not answering: what is known stays.
    await hourLater(id);
    const s = await r.serve({
      host: (await col().findOne(at(id)))!.ip!,
      tls,
      port: (await col().findOne(at(id)))!.api!.port,
    });
    closers.push(s.close);
    const writes = panelWrites(r).length;
    await hourLater(id);
    expect(await free()).not.toContain('198.18.95.1"');
    expect(await free()).not.toContain('198.18.95.2"');
    expect(await free()).toContain('198.18.95.3"');
    expect(panelWrites(r).length).toBe(writes);
  });

  it('no PPPoE server: not ready before a Hotspot is ticked, Operational after', async () => {
    const { id } = await router(true, noPppoe);
    expect(await shown(id)).toMatchObject({
      outcome: 'not_ready',
      ready: { reason: 'The router has no PPPoE server that is on.' },
    });
    await tickHotspot(id);
    expect(await shown(id)).toMatchObject({ outcome: 'operational', ready: { ok: true, reason: '' } });
  });

  it('PPPoE and Hotspot: a lost PPPoE server is reported, also after one-click again', async () => {
    const { r, id, port } = await router();
    await tickHotspot(id);
    expect((await shown(id)).outcome).toBe('operational');
    noPppoe(r);
    const lost = { outcome: 'not_ready', ready: { reason: 'The router has no PPPoE server that is on.' } };
    await hourLater(id);
    expect(await shown(id)).toMatchObject(lost);
    await oneClick(id, port);
    expect(await shown(id)).toMatchObject(lost);
  });

  it('a Hotspot taken off our RADIUS: reported hourly and after one-click again, accepted by an admin’s Verify', async () => {
    const { r, id, port } = await router();
    await tickHotspot(id);
    r.t('/ip/hotspot/profile')[0]!['use-radius'] = 'false';
    const lost = {
      outcome: 'not_ready',
      ready: { reason: 'Hotspot profile hsp no longer uses our RADIUS.' },
    };
    for (let i = 0; i < 2; i++) {
      await hourLater(id);
      expect(await shown(id)).toMatchObject(lost);
    }
    await oneClick(id, port);
    expect(await shown(id)).toMatchObject(lost);
    // A menu that could not be read is not "switched off".
    r.trapOn = (w) => (w[0] === '/ip/hotspot/print' ? 'failure: busy' : null);
    await verify(id);
    r.trapOn = null;
    await hourLater(id);
    expect(await shown(id)).toMatchObject(lost);
    await verify(id);
    expect(await shown(id)).toMatchObject({ outcome: 'operational', ready: { ok: true, reason: '' } });
    await hourLater(id);
    expect((await shown(id)).outcome).toBe('operational');
  });

  it('offline: after the third try, tried every 15 minutes; Operational at the first answer', async () => {
    const { r, id, ip, port, close } = await router();
    await close();
    const nextIn = async () => ((await col().findOne(at(id)))!.ready!.nextAt.getTime() - Date.now()) / 60_000;
    for (let i = 0; i < 5; i++) {
      await hourLater(id);
      const next = await nextIn();
      expect(next).toBeGreaterThan(i < 2 ? 4 : 14);
      expect(next).toBeLessThanOrEqual(i < 2 ? 5 : 15);
    }
    expect((await shown(id)).outcome).toBe('not_ready');
    const back = await r.serve({ host: ip, port, tls });
    closers.push(back.close);
    await hourLater(id); // the next try is due
    expect((await shown(id)).outcome).toBe('operational');
    expect(await nextIn()).toBeGreaterThan(59);
  });

  it('a router that stops answering is tried three times before it leaves Operational; login off is not ready', async () => {
    const { id, close } = await router();
    expect((await shown(id)).outcome).toBe('operational');
    await close();
    await hourLater(id);
    await hourLater(id);
    expect((await shown(id)).outcome).toBe('operational');
    await hourLater(id);
    const s = await shown(id);
    expect(s.outcome).toBe('not_ready');
    expect(s.ready.reason).toMatch(/could not read the router/);
    await col().updateOne(at(id), { $set: { 'api.enabled': false } });
    expect((await shown(id)).ready).toMatchObject({ ok: false, reason: expect.stringMatching(/login.*off/) });
  });
});
