import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IpPoolDoc, NasDeviceDoc } from '@isp/db-mongo';
import { RouterReadyService } from '../src/network/router-ready.js';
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

/** A new Hotspot from a port and an address block. Synthetic data. */
const ENGINEER = 'noc-eng';
const ENGINEER_PW = 'Canary-Engineer-Pw-91x';
const V7 = '7.24.7 (stable)';
let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;
let tenant: ObjectId;
let dir = '';
let tls: { key: string; cert: string };
const closers: (() => Promise<void>)[] = [];
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const poolsOf = (id: string) =>
  h.db
    .collection<IpPoolDoc>('ip_pools')
    .find({ nasId: new ObjectId(id) })
    .toArray();
const writes = (r: MemRouter) =>
  r.calls.filter((c) => c.user === 'isp-radius-api' && !c.words[0]!.endsWith('/print')).map((c) => c.words);
/** Everything on the router except row ids. */
const config = (r: MemRouter) =>
  Object.fromEntries([...r.tables].map(([m, rows]) => [m, rows.map(({ '.id': _id, ...x }) => x)]));
let nextIp = 200;
const nat = (r: MemRouter, row: Record<string, string>) =>
  r.add('/ip/firewall/nat', { chain: 'srcnat', action: 'masquerade', ...row });

/** Set up with one click; ether1 is the internet port, ether5 is free, the others are in use. */
async function router({
  encrypted = true,
  version = V7,
  prepare = () => {},
}: { encrypted?: boolean; version?: string; prepare?: (r: MemRouter) => void } = {}) {
  const ip = `127.0.0.${nextIp++}`;
  const r = new MemRouter({ version });
  r.user(ENGINEER, ENGINEER_PW, 'full');
  for (const p of ['ether1', 'ether2', 'ether3', 'ether4', 'ether5', 'ether6', 'ether7'])
    r.add('/interface', {
      name: p,
      type: 'ether',
      disabled: 'false',
      ...(p === 'ether3' ? { slave: 'true' } : {}),
    });
  r.add('/interface', { name: 'bridge1', type: 'bridge', disabled: 'false' });
  r.add('/interface', { name: 'lo', type: 'loopback', disabled: 'false' });
  r.add('/interface/bridge/port', { interface: 'ether3', bridge: 'bridge1' });
  r.add('/ip/route', {
    'dst-address': '0.0.0.0/0',
    gateway: '192.0.2.1',
    ...(version[0] === '7'
      ? { active: 'true', 'immediate-gw': '192.0.2.1%ether1' }
      : { active: 'true', 'gateway-status': '192.0.2.1 reachable via  ether1' }),
  });
  r.add('/ip/address', { address: '192.0.2.20/24', network: '192.0.2.0', interface: 'ether1' });
  r.add('/ip/address', { address: '192.168.88.1/24', network: '192.168.88.0', interface: 'bridge1' });
  prepare(r);
  const s = await r.serve({ host: ip, ...(encrypted ? { tls } : {}) });
  closers.push(s.close);
  const n = await admin.req('POST', '/api/v1/nas', { name: `hot-${ip}`, ip });
  const id: string = n.body.id;
  const p = await admin.req('POST', `/api/v1/nas/${id}/setup/push`, {
    username: ENGINEER,
    password: ENGINEER_PW,
    port: s.port,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  return { r, id, port: s.port };
}
const create = (id: string, body: object = {}, c = admin) =>
  c.req('POST', `/api/v1/nas/${id}/hotspot`, { port: 'ether5', cidr: '10.50.0.0/24', ...body });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hot-'));
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=hot.test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')],
    { stdio: 'ignore' },
  );
  tls = { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  h = await startHarness({ RADIUS_PUBLIC_HOST: '198.51.100.5', ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  tenant = await seedTenant(h.db, 'hot', HOST);
  await h.db
    .collection('tenants')
    .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
  const totp = { roles: [await roleId(h.db, 'ISP Admin')], totp: true };
  admin = await signIn(h, await seedUser(h, { tenantId: tenant, email: 'admin@hot.in', ...totp }));
  support = await signIn(
    h,
    await seedUser(h, { tenantId: tenant, email: 'sup@hot.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const o = await seedTenant(h.db, 'otherhot');
  otherAdmin = await signIn(
    h,
    await seedUser(h, { tenantId: o, email: 'admin@otherhot.in', ...totp }),
    'otherhot',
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

describe('a new Hotspot over api-ssl', () => {
  it.each(['6.49.23 (long-term)', V7])(
    'RouterOS %s: everything created, the pool live, the Hotspot remembered and the router Operational',
    async (version) => {
      // No PPPoE: a Hotspot-only router.
      const { r, id } = await router({
        version,
        prepare: (x) => void x.t('/interface/pppoe-server/server').splice(0),
      });
      const c = await create(id);
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(c.body).toMatchObject({ done: true, commands: [] });
      expect(r.t('/ip/address').at(-1)).toMatchObject({ address: '10.50.0.1/24', interface: 'ether5' });
      expect(r.t('/ip/pool')).toMatchObject([{ name: 'hs-ether5', ranges: '10.50.0.2-10.50.0.254' }]);
      expect(r.t('/ip/dhcp-server')).toMatchObject([
        { name: 'hs-ether5', interface: 'ether5', 'address-pool': 'hs-ether5', disabled: 'false' },
      ]);
      // Its leases are not asked from RADIUS (that is for Static IP customers).
      expect(r.t('/ip/dhcp-server')[0]!['use-radius']).toBeUndefined();
      expect(r.t('/ip/dhcp-server/network')).toMatchObject([
        { address: '10.50.0.0/24', gateway: '10.50.0.1', 'dns-server': '10.50.0.1' },
      ]);
      expect(r.t('/ip/hotspot')).toMatchObject([
        { name: 'hs-ether5', interface: 'ether5', profile: 'hs-ether5', disabled: 'false' },
      ]);
      expect(r.t('/ip/hotspot/profile')).toMatchObject([
        {
          name: 'hs-ether5',
          'hotspot-address': '10.50.0.1',
          'use-radius': 'true',
          'radius-accounting': 'true',
        },
      ]);
      expect(r.t('/ip/firewall/nat')).toMatchObject([
        // One-click makes the pay-page rule for every customer; the Hotspot adds none.
        { chain: 'dstnat', 'src-address-list': 'expired', comment: 'isp-radius: expired -> pay page' },
        { chain: 'srcnat', action: 'masquerade', 'src-address': '10.50.0.0/24' },
      ]);
      expect(r.t('/radius')[0]!.service).toBe('ppp,hotspot');
      // DNS is not opened: the Hotspot answers its own customers without it.
      expect(writes(r).some((w) => w[0]!.startsWith('/ip/dns'))).toBe(false);

      const list = (await admin.req('GET', `/api/v1/nas/${id}/pools`)).body.items;
      // Live, but never what PPPoE customers get.
      expect(list).toMatchObject([{ name: 'hs-ether5', live: true, default: false, provisioning: false }]);
      expect((await col().findOne({ _id: new ObjectId(id) }))!.radiusServices).toEqual({
        hotspotProfiles: ['hs-ether5'],
        dhcpServers: [],
      });
      await h.app.get(RouterReadyService).runDue();
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.ready).toMatchObject({ ok: true });

      // Again: the same answer, nothing written.
      const before = writes(r).length;
      const again = await create(id);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(again.body).toMatchObject({ done: true });
      expect(writes(r).length).toBe(before);
      expect(await poolsOf(id)).toHaveLength(1);

      // The first real private pool still becomes the default.
      const home = await admin.req('POST', `/api/v1/nas/${id}/pools`, {
        name: 'home',
        cidr: '100.64.60.0/24',
      });
      expect(home.body).toMatchObject({ live: true, default: true });
    },
  );

  it('a router set up before one-click made the pay-page rule: the block gets its own, which a later setup leaves', async () => {
    const { r, id, port } = await router();
    r.t('/ip/firewall/nat').splice(0);
    expect((await create(id)).body).toMatchObject({ done: true });
    const own = structuredClone(r.t('/ip/firewall/nat'));
    expect(own).toMatchObject([
      { chain: 'srcnat', action: 'masquerade', 'src-address': '10.50.0.0/24' },
      {
        chain: 'dstnat',
        action: 'dst-nat',
        'src-address': '10.50.0.0/24',
        'src-address-list': 'expired',
        'dst-port': '80',
        'to-addresses': '198.51.100.5',
      },
    ]);
    // A setup replaces every NAT rule with its own tag.
    for (const x of own) expect(x.comment).not.toContain('isp-radius');
    for (let i = 0; i < 2; i++) {
      const p = await admin.req('POST', `/api/v1/nas/${id}/setup/push`, {
        username: ENGINEER,
        password: ENGINEER_PW,
        port,
      });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      expect(r.t('/ip/firewall/nat')).toEqual([
        expect.objectContaining({ comment: 'isp-radius: expired -> pay page' }),
        ...own,
      ]);
    }
  });

  it('two at the same moment: one Hotspot', async () => {
    const { r, id } = await router();
    const both = await Promise.all([create(id), create(id)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    for (const m of ['/ip/address', '/ip/hotspot', '/ip/hotspot/profile', '/ip/pool', '/ip/dhcp-server'])
      expect(r.t(m), m).toHaveLength(m === '/ip/address' ? 3 : 1);
    expect(r.t('/ip/firewall/nat')).toHaveLength(2);
  });

  it('NAT and pay-page rules that already cover the block are used, not doubled', async () => {
    const { r, id } = await router({
      prepare: (x) => {
        x.add('/ip/firewall/nat', { chain: 'srcnat', action: 'masquerade', 'out-interface': 'ether1' });
      },
    });
    expect((await create(id)).body).toMatchObject({ done: true });
    expect(r.t('/ip/firewall/nat')).toHaveLength(2);
  });

  it.each<[string, (r: MemRouter) => void, boolean]>([
    ['for another port', (r) => void nat(r, { 'out-interface': 'ether6' }), false],
    ['for every port but one', (r) => void nat(r, { 'out-interface': '!ether6' }), false],
    ['for an interface list', (r) => void nat(r, { 'out-interface-list': 'WAN' }), false],
    [
      'for the port under a PPPoE internet connection',
      (r) => {
        r.t('/ip/route')[0]!['immediate-gw'] = 'pppoe-out1';
        r.add('/interface/pppoe-client', { name: 'pppoe-out1', interface: 'ether1' });
        nat(r, { 'out-interface': 'ether1' });
      },
      false,
    ],
    ['for the internet port', (r) => void nat(r, { 'out-interface': 'ether1' }), true],
    ['for every port', (r) => void nat(r, {}), true],
  ])('an existing NAT rule %s', async (_name, prepare, enough) => {
    const { r, id } = await router({ prepare });
    const theirs = structuredClone(r.t('/ip/firewall/nat').find((x) => x.chain === 'srcnat'));
    expect((await create(id)).body).toMatchObject({ done: true });
    const ours = r.t('/ip/firewall/nat').filter((x) => x.chain === 'srcnat' && x['src-address']);
    expect(ours).toHaveLength(enough ? 0 : 1);
    if (!enough) expect(ours[0]).toMatchObject({ action: 'masquerade', 'src-address': '10.50.0.0/24' });
    expect(r.t('/ip/firewall/nat')).toContainEqual(theirs);
    // Our own rule is known again: a second run adds nothing.
    const n = writes(r).length;
    expect((await create(id)).body).toMatchObject({ done: true });
    expect(writes(r).length).toBe(n);
  });

  it('a failure at any step, said or not answered: the router is as before, and a new try works', async () => {
    const { r, id } = await router();
    // Set up before one-click made the pay-page rule: every step there is.
    r.t('/ip/firewall/nat').splice(0);
    const before = config(r);
    const steps: string[] = [];
    for (const mode of ['refused', 'done but not answered'] as const)
      for (let at = 1; ; at++) {
        let n = 0;
        r.trapOn = (w, user) => {
          if (user !== 'isp-radius-api' || w[0]!.endsWith('/print') || ++n !== at) return null;
          steps.push(w[0]!);
          if (mode === 'done but not answered') {
            r.trapOn = null;
            void r.exec(user, w);
          }
          return 'failure: out of memory';
        };
        const c = await create(id);
        r.trapOn = null;
        if (c.status === 201) {
          expect(n).toBeLessThan(at);
          // Back to before, for the next mode.
          for (const [m, rows] of Object.entries(before))
            r.tables.set(
              m,
              structuredClone(rows).map((x, i) => ({ '.id': `*r${m}${i}`, ...x })),
            );
          await h.db.collection('ip_pools').deleteMany({ nasId: new ObjectId(id) });
          await col().updateOne({ _id: new ObjectId(id) }, { $unset: { radiusServices: '' } });
          break;
        }
        expect(c.body.error.message, `${mode} ${at}`).toMatch(/out of memory.*removed/is);
        expect(config(r), `${mode} ${at}`).toEqual(before);
        expect(await poolsOf(id), `${mode} ${at}`).toEqual([]);
        expect((await col().findOne({ _id: new ObjectId(id) }))!.radiusServices).toBeUndefined();
      }
    const all = [
      '/ip/address/add',
      '/ip/dhcp-server/add',
      '/ip/dhcp-server/network/add',
      '/ip/firewall/nat/add',
      '/ip/firewall/nat/add',
      '/ip/hotspot/add',
      '/ip/hotspot/profile/add',
      '/ip/hotspot/profile/set',
      '/ip/pool/add',
      '/radius/set',
    ];
    expect(steps.sort()).toEqual([...all, ...all].sort());
  });
});

describe('refused, with the reason and nothing written', () => {
  const cases: [string, (r: MemRouter) => void, object, RegExp][] = [
    ['the internet port', () => {}, { port: 'ether1' }, /internet/i],
    [
      'the port under a PPPoE internet connection on a VLAN',
      (r) => {
        r.t('/ip/route')[0]!['immediate-gw'] = 'pppoe-out1';
        r.add('/interface/pppoe-client', { name: 'pppoe-out1', interface: 'vlan10' });
        r.add('/interface/vlan', { name: 'vlan10', interface: 'ether6' });
      },
      { port: 'ether6' },
      /internet/i,
    ],
    [
      'the port of a backup internet route',
      (r) =>
        void r.add('/ip/route', {
          'dst-address': '0.0.0.0/0',
          distance: '2',
          active: 'false',
          'immediate-gw': '203.0.113.1%ether7',
        }),
      { port: 'ether7' },
      /internet/i,
    ],
    ['no internet port known', (r) => void r.t('/ip/route').splice(0), {}, /default route/i],
    ['a bridged port', () => {}, { port: 'ether3' }, /bridge/i],
    ['a port with a PPPoE server', () => {}, { port: 'ether2' }, /PPPoE/],
    [
      'a port with a DHCP server',
      (r) => void r.add('/ip/dhcp-server', { name: 'office', interface: 'ether4' }),
      { port: 'ether4' },
      /DHCP server office/,
    ],
    [
      'a port with a Hotspot',
      (r) => void r.add('/ip/hotspot', { name: 'cafe', interface: 'ether4', profile: 'default' }),
      { port: 'ether4' },
      /Hotspot cafe/,
    ],
    [
      'a port with an address of its own',
      (r) => void r.add('/ip/address', { address: '192.0.2.129/30', interface: 'ether4' }),
      { port: 'ether4' },
      /192\.0\.2\.129/,
    ],
    ['a port that is not there', () => {}, { port: 'ether99' }, /ether99/],
    ['not a port', () => {}, { port: 'lo' }, /lo/],
    ['a block the router uses', () => {}, { cidr: '192.168.88.0/25' }, /192\.168\.88\.1/],
    [
      'a block a pool on the router uses',
      (r) => void r.add('/ip/pool', { name: 'office', ranges: '10.50.0.100-10.50.0.120' }),
      {},
      /office/,
    ],
    ['a public block', () => {}, { cidr: '203.0.113.0/24' }, /private/i],
    ['a block without room', () => {}, { cidr: '10.50.0.0/31' }, /\/30/],
    [
      'no DNS server on the router',
      (r) => void Object.assign(r.t('/ip/dns')[0]!, { servers: '' }),
      {},
      /DNS/,
    ],
    ['a RADIUS entry the panel did not make', () => {}, { radius: 'by hand' }, /RADIUS entry/],
  ];
  it.each(cases)('%s', async (_name, prepare, { radius, ...body }: { radius?: string }, reason) => {
    const { r, id } = await router({ prepare });
    if (radius) r.t('/radius')[0]!.comment = radius;
    const before = config(r);
    const n = writes(r).length;
    const c = await create(id, body);
    expect([400, 409], JSON.stringify(c.body)).toContain(c.status);
    expect(c.body.error.message).toMatch(reason);
    expect(writes(r).length).toBe(n);
    expect(config(r)).toEqual(before);
    expect(await poolsOf(id)).toEqual([]);
  });

  it('a block that covers a customer’s static IP; other ISPs; users without nas.write', async () => {
    const { r, id } = await router();
    const s = await seedSubscriber(h, tenant, 'hot-static');
    await h.db.collection('subscribers').updateOne({ _id: s }, { $set: { 'network.staticIp': '10.50.0.9' } });
    const c = await create(id);
    expect(c.status).toBe(409);
    expect(c.body.error.message).toContain('10.50.0.9');
    expect((await create(id, {}, otherAdmin)).status).toBe(404);
    expect((await create(id, {}, support)).status).toBe(403);
    expect(writes(r)).toEqual([]);
    await h.db.collection('subscribers').updateOne({ _id: s }, { $unset: { 'network.staticIp': '' } });
  });
});

describe('a router the panel only reads', () => {
  it('gets commands to paste; once they are there, the same button finishes it', async () => {
    const { r, id } = await router({ encrypted: false });
    r.t('/ip/firewall/nat').splice(0);
    const c = await create(id);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body).toMatchObject({ done: false });
    expect(c.body.note).toMatch(/unencrypted/);
    const text: string = c.body.commands[0].command;
    expect(text).toContain('ranges="10.50.0.2-10.50.0.254"');
    expect(text).not.toContain('/ip dns');
    expect(await poolsOf(id)).toEqual([]);
    // Refusals come before any commands.
    expect((await create(id, { port: 'ether1' })).status).toBe(409);

    // What the commands make (the lab pastes them on real routers).
    const mark = 'Bharat Radius hotspot ether5';
    expect(text).toContain(`comment="${mark}"`);
    r.add('/ip/address', { address: '10.50.0.1/24', interface: 'ether5', comment: mark });
    r.add('/ip/pool', { name: 'hs-ether5', ranges: '10.50.0.2-10.50.0.254', comment: 'isp-radius pool' });
    expect((await create(id)).body).toMatchObject({ done: false });
    r.add('/ip/dhcp-server/network', {
      address: '10.50.0.0/24',
      gateway: '10.50.0.1',
      'dns-server': '10.50.0.1',
      comment: mark,
    });
    r.add('/ip/hotspot/profile', {
      name: 'hs-ether5',
      'hotspot-address': '10.50.0.1',
      'use-radius': 'true',
      'radius-accounting': 'true',
    });
    const on = { name: 'hs-ether5', interface: 'ether5', disabled: 'false' };
    r.add('/ip/hotspot', { ...on, profile: 'hs-ether5' });
    r.add('/ip/dhcp-server', { ...on, 'address-pool': 'hs-ether5' });
    r.add('/ip/firewall/nat', {
      chain: 'srcnat',
      action: 'masquerade',
      'src-address': '10.50.0.0/24',
      comment: mark,
    });
    r.add('/ip/firewall/nat', {
      chain: 'dstnat',
      'src-address': '10.50.0.0/24',
      'src-address-list': 'expired',
      protocol: 'tcp',
      'dst-port': '80',
      action: 'dst-nat',
      'to-addresses': '198.51.100.5',
      'to-ports': /to-ports="(\d+)"/.exec(text)![1]!,
      comment: `${mark}: expired -> pay page`,
    });
    r.t('/radius')[0]!.service = 'ppp,hotspot';
    const done = await create(id);
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ done: true, commands: [] });
    expect((await admin.req('GET', `/api/v1/nas/${id}/pools`)).body.items).toMatchObject([
      { name: 'hs-ether5', live: true, default: false },
    ]);
    expect((await col().findOne({ _id: new ObjectId(id) }))!.radiusServices?.hotspotProfiles).toEqual([
      'hs-ether5',
    ]);
    expect(writes(r)).toEqual([]);
  });

  it('also a read-only login over api-ssl', async () => {
    const { r, id } = await router();
    r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy = 'api,read,test';
    const c = await create(id);
    expect(c.body).toMatchObject({ done: false });
    expect(c.body.commands).toHaveLength(1);
    expect(writes(r)).toEqual([]);
  });
});

describe('the pool of a new Hotspot', () => {
  const edit = (id: string, body: object) => admin.req('PATCH', `/api/v1/ip-pools/${id}`, body);
  const del = (id: string) => admin.req('DELETE', `/api/v1/ip-pools/${id}`);
  const made = async (opts: Parameters<typeof router>[0] = {}) => {
    const x = await router(opts);
    expect((await create(x.id)).body).toMatchObject({ done: true });
    const [pool] = await poolsOf(x.id);
    return { ...x, pool: pool!._id.toHexString() };
  };

  it('stays while the router uses it; once the Hotspot is gone from the router it can be deleted', async () => {
    const { r, id, pool } = await made();
    const before = config(r);
    const saved = await poolsOf(id);
    const n = writes(r).length;
    const refusals = [
      await del(pool),
      await edit(pool, { cidr: '10.51.0.0/24' }),
      await edit(pool, { allIps: true }),
    ];
    for (const c of refusals) {
      expect(c.status, JSON.stringify(c.body)).toBe(409);
      expect(c.body.error.message).toContain('DHCP server hs-ether5');
    }
    const renamed = await edit(pool, { name: 'other' });
    expect(renamed.status).toBe(409);
    expect(renamed.body.error.message).toMatch(/New Hotspot/);
    expect(writes(r).length).toBe(n);
    expect(config(r)).toEqual(before);
    expect(await poolsOf(id)).toEqual(saved);
    // What does not touch the addresses still works.
    expect((await edit(pool, { remark: 'cafe' })).status).toBe(200);

    r.t('/ip/hotspot').splice(0);
    r.t('/ip/dhcp-server').splice(0);
    expect((await edit(pool, { name: 'other' })).status).toBe(409);
    expect((await del(pool)).status).toBe(200);
    expect(await poolsOf(id)).toEqual([]);
    expect(r.t('/ip/pool')).toEqual([]);
  });

  it('is not deleted or moved while the router cannot be read', async () => {
    const { id, pool } = await made();
    for (const c of closers.splice(0)) await c();
    for (const c of [await del(pool), await edit(pool, { cidr: '10.51.0.0/24' })]) {
      expect(c.status, JSON.stringify(c.body)).toBe(409);
      expect(c.body.error.message).toMatch(/could not be read/);
    }
    expect(await poolsOf(id)).toMatchObject([{ name: 'hs-ether5', cidr: '10.50.0.0/24' }]);
  });
});
