import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IpPoolDoc, OutboxDoc } from '@isp/db-mongo';
import {
  HOST,
  roleId,
  seedSubscriber,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';
import { MemRouter } from './mem-routeros.js';

/** IP pools on a router: the operator's stay untouched, ours go live once read back. Synthetic data. */
const ENGINEER = 'noc-eng';
const ENGINEER_PW = 'Canary-Engineer-Pw-91x';
const OURS = 'isp-radius pool';
let h: Harness;
let admin: Client;
let tenant: ObjectId;
let dir = '';
let tls: { key: string; cert: string };
const closers: (() => Promise<void>)[] = [];
const pools = () => h.db.collection<IpPoolDoc>('ip_pools');
const doc = async (id: string) => (await pools().findOne({ _id: new ObjectId(id) }))!;
const nasRows = (id: string) =>
  h.db.collection<OutboxDoc>('outbox').countDocuments({ entity: 'nas', entityId: new ObjectId(id) });
const poolWrites = (r: MemRouter) =>
  r.calls.filter((c) => c.words[0]!.startsWith('/ip/pool/') && !c.words[0]!.endsWith('/print'));
let nextIp = 160;

async function router(encrypted = true, version = '7.24.7 (stable)') {
  const ip = `127.0.0.${nextIp++}`;
  const r = new MemRouter({ version });
  r.user(ENGINEER, ENGINEER_PW, 'full');
  const s = await r.serve({ host: ip, ...(encrypted ? { tls } : {}) });
  closers.push(s.close);
  const n = await admin.req('POST', '/api/v1/nas', { name: `pool-${ip}`, ip });
  const id: string = n.body.id;
  const p = await admin.req('POST', `/api/v1/nas/${id}/setup/push`, {
    username: ENGINEER,
    password: ENGINEER_PW,
    port: s.port,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  return { r, id };
}
const add = (id: string, body: Record<string, unknown>) => admin.req('POST', `/api/v1/nas/${id}/pools`, body);
const edit = (id: string, body: Record<string, unknown>) =>
  admin.req('PATCH', `/api/v1/ip-pools/${id}`, body);
const del = (id: string) => admin.req('DELETE', `/api/v1/ip-pools/${id}`);
const sync = (id: string) => admin.req('POST', `/api/v1/nas/${id}/pools/sync`);
const check = (id: string) => admin.req('GET', `/api/v1/nas/${id}/pools/check`);
const plan = (name: string, extra: object = {}) =>
  admin.req('POST', '/api/v1/plans', {
    name,
    downloadKbps: 50_000,
    uploadKbps: 20_000,
    pricePaise: 49_900,
    ...extra,
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pool-'));
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=pool.test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')],
    { stdio: 'ignore' },
  );
  tls = { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  h = await startHarness({ RADIUS_PUBLIC_HOST: '198.51.100.5', ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  tenant = await seedTenant(h.db, 'pools', HOST);
  await h.db
    .collection('tenants')
    .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@pools.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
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

describe('a new pool', () => {
  it.each(['6.49.23 (long-term)', '7.24.7 (stable)'])(
    'over api-ssl, RouterOS %s: written without a switch, without the router’s own addresses, and live once read back',
    async (version) => {
      const { r, id } = await router(true, version);
      r.add('/ip/address', { address: '100.64.10.1/24', interface: 'ether2' });
      r.t('/ppp/profile')[0]!['local-address'] = '100.64.10.254';
      const before = await nasRows(id);
      const p = await add(id, { name: 'home', cidr: '100.64.10.0/24' });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      expect(p.body).toMatchObject({
        live: true,
        sync: { state: 'synced' },
        ranges: '100.64.10.2-100.64.10.253',
        total: 252,
        // The first pool of its kind is the default.
        default: true,
      });
      expect(r.t('/ip/pool')).toEqual([
        expect.objectContaining({ name: 'home', ranges: '100.64.10.2-100.64.10.253', comment: OURS }),
      ]);
      expect(r.calls.at(-1)!.words[0]).toBe('/ip/pool/print');
      expect(await nasRows(id)).toBeGreaterThan(before);
      const second = await add(id, { name: 'home2', cidr: '100.64.11.0/24' });
      expect(second.body).toMatchObject({ live: true, default: false });
      const pub = await add(id, { name: 'pub', cidr: `198.18.${version[0]}.0/28` });
      expect(pub.body).toMatchObject({ live: true, tag: 'public', default: true });
    },
  );

  it('is not live when the router does not keep it, and gets live on the next check', async () => {
    const { r, id } = await router();
    r.trapOn = (w) => {
      // Says done, keeps other ranges.
      if (w[0] === '/ip/pool/add') setImmediate(() => (r.t('/ip/pool')[0]!.ranges = '100.64.12.9'));
      return null;
    };
    const p = await add(id, { name: 'lost', cidr: '100.64.12.0/24' });
    expect(p.body).toMatchObject({ live: false, sync: { state: 'failed' } });
    expect((await doc(p.body.id)).liveName).toBe('');
    const names = (await admin.req('GET', '/api/v1/ip-pools/names')).body as { name: string }[];
    expect(names.map((n) => n.name)).not.toContain('lost');
    r.trapOn = null;
    const before = await nasRows(id);
    const s = await sync(id);
    expect(s.body.items[0]).toMatchObject({ live: true, default: true, sync: { state: 'synced' } });
    // RADIUS now gets its name.
    expect(await nasRows(id)).toBe(before + 1);
  });

  it('plain api: nothing is written; the commands leave the router’s addresses out; live after the paste', async () => {
    const { r, id } = await router(false);
    r.add('/ip/address', { address: '100.64.13.1/24', interface: 'ether2' });
    const p = await add(id, { name: 'paste', cidr: '100.64.13.0/24' });
    expect(p.body).toMatchObject({ live: false, sync: { state: 'manual' } });
    expect(p.body.sync.message).toMatch(/api-ssl/);
    const script = (await admin.req('GET', `/api/v1/nas/${id}/pools/script`)).raw.toString('utf8');
    expect(script).toContain('ranges="100.64.13.2-100.64.13.254"');
    expect((await sync(id)).body.items[0].live).toBe(false);
    r.add('/ip/pool', { name: 'paste', ranges: '100.64.13.2-100.64.13.254', comment: OURS });
    expect((await sync(id)).body.items[0]).toMatchObject({ live: true, sync: { state: 'synced' } });
    expect(poolWrites(r)).toEqual([]);
    // A second default waits for the router too: the one in use stays.
    const next = await add(id, { name: 'paste2', cidr: '100.64.14.0/24', default: true });
    expect(next.body).toMatchObject({ live: false, default: false });
    expect(next.body.sync.message).toMatch(/default/);
    const early = await edit(next.body.id, { default: true });
    expect(early.status).toBe(409);
    expect((await doc(p.body.id)).default).toBe(true);
  });

  it('an older pool the operator typed in by hand: its remark can still be edited, the router’s stays', async () => {
    const { r, id } = await router();
    const p = await add(id, { name: 'old', cidr: '100.64.30.0/24' });
    delete r.t('/ip/pool')[0]!.comment;
    const e = await edit(p.body.id, {
      remark: 'north',
      status: 'active',
      name: 'old',
      cidr: '100.64.30.0/24',
    });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body).toMatchObject({ remark: 'north', sync: { state: 'failed' } });
    expect(r.t('/ip/pool')[0]).not.toHaveProperty('comment');
  });

  it('a fixed pool learns the router’s own addresses on Check the router', async () => {
    const { r, id } = await router();
    const p = await add(id, { name: 'fx', cidr: '198.18.90.0/28', use: 'fixed' });
    r.add('/ip/address', { address: '198.18.90.1/28', interface: 'ether2' });
    await sync(id);
    expect((await doc(p.body.id)).ownIps).toEqual(['198.18.90.1']);
    expect(r.t('/ip/pool')).toEqual([]);
  });

  it('a read-only login over api-ssl gets commands to paste', async () => {
    const { r, id } = await router();
    r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy = 'api,read,test';
    const p = await add(id, { name: 'ro', cidr: '100.64.15.0/24' });
    expect(p.body).toMatchObject({ live: false, sync: { state: 'manual' } });
    expect(p.body.sync.message).toMatch(/read-only/);
    expect(p.body.sync.message).not.toMatch(/Let the panel manage/);
    expect(r.t('/ip/pool')).toEqual([]);
  });
});

describe('pools the panel did not create', () => {
  it('are shown, never changed or deleted; the same name or a shared address is refused', async () => {
    const { r, id } = await router();
    r.add('/ip/pool', { name: 'office', ranges: '192.168.88.10-192.168.88.254' });
    const was = structuredClone(r.t('/ip/pool'));
    const c = await check(id);
    expect(c.body).toMatchObject({
      checked: true,
      onRouter: [{ name: 'office', ranges: '192.168.88.10-192.168.88.254', panel: false }],
    });
    const name = await add(id, { name: 'Office', cidr: '100.64.16.0/24' });
    expect(name.status).toBe(409);
    expect(name.body.error.details.issues[0].path).toBe('name');
    const range = await add(id, { name: 'x', cidr: '192.168.88.0/24' });
    expect(range.status).toBe(409);
    expect(range.body.error.details.issues[0].path).toBe('cidr');
    expect(await pools().countDocuments({ nasId: new ObjectId(id) })).toBe(0);

    const mine = await add(id, { name: 'mine', cidr: '100.64.17.0/24' });
    expect((await edit(mine.body.id, { cidr: '192.168.88.0/24' })).status).toBe(409);
    expect((await edit(mine.body.id, { name: 'office' })).status).toBe(409);

    // Saved in the panel before this check existed, with a pool of the operator under the same name.
    await pools().updateOne(
      { _id: new ObjectId(mine.body.id) },
      { $set: { name: 'office', cidr: '100.64.18.0/24' }, $unset: { liveName: '' } },
    );
    expect((await sync(id)).body.items[0].sync.state).toBe('failed');
    expect((await del(mine.body.id)).status).toBe(200);
    expect(r.t('/ip/pool').filter((p) => !p.comment)).toEqual(was);
  });

  it('ours is changed and removed on the router; a rename stays on the old name until the router has it', async () => {
    const { r, id } = await router();
    const p = await add(id, { name: 'one', cidr: '100.64.19.0/24' });
    r.trapOn = (w) => (w[0] === '/ip/pool/set' ? 'busy' : null);
    const failed = await edit(p.body.id, { name: 'two' });
    expect(failed.body).toMatchObject({ name: 'two', live: false, sync: { state: 'failed' } });
    expect((await doc(p.body.id)).liveName).toBe('one');
    const script = (await admin.req('GET', `/api/v1/nas/${id}/pools/script`)).raw.toString('utf8');
    expect(script).toContain('"one"');
    r.trapOn = null;
    expect((await sync(id)).body.items[0]).toMatchObject({ name: 'two', live: true });
    expect(r.t('/ip/pool').map((x) => x.name)).toEqual(['two']);
    expect((await del(p.body.id)).status).toBe(200);
    expect(r.t('/ip/pool')).toEqual([]);
  });
});

describe('refused pools', () => {
  it('covering customers’ static IPs, or a private block marked Public', async () => {
    const { r, id } = await router();
    const s = await seedSubscriber(h, tenant, 'pool-static');
    await h.db
      .collection('subscribers')
      .updateOne({ _id: s }, { $set: { 'network.staticIp': '100.64.20.9' } });
    const st = await add(id, { name: 'st', cidr: '100.64.20.0/24' });
    expect(st.status).toBe(409);
    expect(st.body.error.message).toMatch(/1 customer.*100\.64\.20\.9/);
    const beside = await add(id, { name: 'st', cidr: '100.64.20.16/28' });
    expect(beside.status, JSON.stringify(beside.body)).toBe(201);
    expect((await edit(beside.body.id, { cidr: '100.64.20.0/28' })).status).toBe(409);

    for (const cidr of ['10.1.0.0/24', '172.16.0.0/24', '192.168.7.0/24', '100.64.21.0/24']) {
      const p = await add(id, { name: 'priv', cidr, tag: 'public' });
      expect(p.status, cidr).toBe(400);
      expect(p.body.error.details.issues[0].path).toBe('tag');
    }
    expect((await edit(beside.body.id, { tag: 'public' })).status).toBe(400);
    expect(r.t('/ip/pool').map((x) => x.name)).toEqual(['st']);
  });

  it('a pool an active plan names is not renamed or deleted', async () => {
    const { r, id } = await router();
    const p = await add(id, { name: 'gold', cidr: '100.64.22.0/24' });
    const pl = await plan('Gold', { ipPool: 'gold' });
    expect(pl.body.warnings).toBeUndefined();
    const ren = await edit(p.body.id, { name: 'silver' });
    expect(ren.status).toBe(409);
    expect(ren.body.error.message).toContain('Gold');
    expect((await del(p.body.id)).status).toBe(409);
    expect((await edit(p.body.id, { remark: 'x' })).status).toBe(200);
    await admin.req('PATCH', `/api/v1/plans/${pl.body.id}`, { status: 'archived' });
    expect((await del(p.body.id)).status).toBe(200);
    expect(r.t('/ip/pool')).toEqual([]);
  });
});

describe('warnings', () => {
  it('a plan that names a pool no router has; the operator’s own pools count', async () => {
    const { r } = await router();
    r.add('/ip/pool', { name: 'by-hand', ranges: '10.77.0.2-10.77.0.254' });
    const bad = await plan('Typo', { ipPool: 'by-hnd' });
    expect(bad.status).toBe(201);
    expect(bad.body.warnings).toEqual([expect.stringContaining('"by-hnd"')]);
    const fixed = await admin.req('PATCH', `/api/v1/plans/${bad.body.id}`, { ipPool: 'by-hand' });
    expect(fixed.body.warnings).toBeUndefined();
    const again = await admin.req('PATCH', `/api/v1/plans/${bad.body.id}`, { ipPool: 'nope' });
    expect(again.body.warnings).toHaveLength(1);
    await admin.req('PATCH', `/api/v1/plans/${bad.body.id}`, { status: 'archived' });
  });

  it('a private pool without a NAT rule; not a public one', async () => {
    const { r, id } = await router();
    await add(id, { name: 'n1', cidr: '100.64.23.0/24' });
    await add(id, { name: 'n2', cidr: '198.18.23.0/28' });
    expect((await check(id)).body.noNat).toEqual(['n1']);
    r.add('/ip/firewall/nat', { chain: 'srcnat', action: 'masquerade', 'out-interface': 'ether1' });
    expect((await check(id)).body.noNat).toEqual([]);
  });
});

describe('a pool a Hotspot or DHCP server on the router uses', () => {
  it.each([
    ['/ip/dhcp-server', 'DHCP server cafe'],
    ['/ip/hotspot', 'Hotspot cafe'],
    ['/ip/hotspot/user/profile', 'Hotspot user profile cafe'],
  ])('%s: not deleted or moved, and says what uses it; renaming stays allowed', async (menu, by) => {
    const { r, id } = await router();
    const p = (await add(id, { name: 'cafe-pool', cidr: '10.60.0.0/24' })).body;
    expect(p).toMatchObject({ live: true });
    const row = r.add(menu, { name: 'cafe', 'address-pool': 'cafe-pool' });
    // A menu that is not there (package off) hides nothing in the others.
    if (menu === '/ip/dhcp-server') r.tables.delete('/ip/hotspot');
    const n = poolWrites(r).length;
    for (const c of [await del(p.id), await edit(p.id, { cidr: '10.61.0.0/24' })]) {
      expect(c.status, JSON.stringify(c.body)).toBe(409);
      expect(c.body.error.message).toContain(by);
    }
    expect(poolWrites(r)).toHaveLength(n);
    expect(await doc(p.id)).toMatchObject({ cidr: '10.60.0.0/24' });
    expect((await edit(p.id, { name: 'cafe-2' })).body).toMatchObject({ name: 'cafe-2', live: true });
    r.t(menu).splice(
      r.t(menu).findIndex((x) => x['.id'] === row),
      1,
    );
    expect((await del(p.id)).status).toBe(200);
  });

  it('a router that cannot be read does not hold up other pools', async () => {
    const { id } = await router();
    const p = (await add(id, { name: 'home', cidr: '10.62.0.0/24' })).body;
    for (const c of closers.splice(0)) await c();
    expect((await del(p.id)).status).toBe(200);
  });
});
