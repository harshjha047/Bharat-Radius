import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { IpPoolsService } from '../src/network/ip-pools.js';
import { RouterLiveService } from '../src/network/router-live.js';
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

/** Step 2: read-only router check of the pools RADIUS may name, and the 90% pool usage alert. Synthetic data. */
let h: Harness;
let admin: Client;
let tenant: ObjectId;
const id: Record<string, string> = {};
const N = '/api/v1/nas';
const flag = (on: boolean) =>
  h.db.collection('tenants').updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': on } });

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'poolcheck', HOST);
  await flag(true);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@pc.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  const r = await admin.req('POST', N, { name: 'Router a', ip: '192.0.2.41' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  id.a = r.body.id;
});
afterAll(() => {
  vi.restoreAllMocks();
  return h?.close();
});

describe('pool check (read-only)', () => {
  it('lists default pools and plan pool names the router lacks; not checked without an API login', async () => {
    expect(
      (
        await admin.req('POST', `${N}/${id.a}/pools`, {
          name: 'home-priv',
          cidr: '100.64.50.0/24',
          default: true,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin.req('POST', '/api/v1/plans', {
          name: 'Legacy',
          downloadKbps: 1000,
          uploadKbps: 1000,
          pricePaise: 100,
          ipPool: 'old-pool',
        })
      ).status,
    ).toBe(201);
    const noApi = await admin.req('GET', `${N}/${id.a}/pools/check`);
    expect(noApi.status, JSON.stringify(noApi.body)).toBe(200);
    expect(noApi.body).toMatchObject({ checked: false, missing: [] });
    expect(noApi.body.problem).toContain('No API login');

    await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
      { _id: new ObjectId(id.a) },
      {
        $set: {
          api: {
            enabled: true,
            port: 8729,
            tls: true,
            username: 'api',
            password: { iv: 'a', tag: 'b', data: 'c', keyId: 'k1' },
          },
        },
      },
    );
    const words: string[][] = [];
    vi.spyOn(h.app.get(RouterLiveService), 'command').mockImplementation(async (_n, w) => {
      words.push(w);
      return {
        re: w[0] === '/ip/pool/print' ? [{ name: 'home-priv' }, { name: 'dhcp', ranges: '10.5.0.2' }] : [],
      } as never;
    });
    const r = await admin.req('GET', `${N}/${id.a}/pools/check`);
    expect(r.body).toEqual({
      checked: true,
      problem: null,
      missing: [{ name: 'old-pool', usedBy: ['plan Legacy'] }],
      onRouter: [
        { name: 'home-priv', ranges: '', panel: false },
        { name: 'dhcp', ranges: '10.5.0.2', panel: false },
      ],
      noNat: ['home-priv'],
    });
    // Read-only: prints, nothing else.
    expect(words.map((w) => w[0])).toEqual(['/ip/pool/print', '/ip/firewall/nat/print']);
  });

  it('a router that does not answer: not checked, with the reason (never an error for the page)', async () => {
    vi.spyOn(h.app.get(RouterLiveService), 'command').mockRejectedValue(new Error('Router API timed out'));
    const r = await admin.req('GET', `${N}/${id.a}/pools/check`);
    expect(r.body).toEqual({
      checked: false,
      problem: 'Router API timed out',
      missing: [],
      onRouter: [],
      noNat: [],
    });
  });

  it('works without advanced addressing too: plans name pools there', async () => {
    await flag(false);
    expect((await admin.req('GET', `${N}/${id.a}/pools/check`)).status).toBe(200);
    await flag(true);
  });
});

describe('90% pool usage', () => {
  it('a fixed pool with 90% of its addresses assigned is listed; below 90% is not', async () => {
    // 203.0.113.0/28: 14 usable addresses; 13 assigned = 92%.
    const pool = await admin.req('POST', `${N}/${id.a}/pools`, {
      name: 'fixed-a',
      cidr: '203.0.113.0/28',
      use: 'fixed',
    });
    expect(pool.status, JSON.stringify(pool.body)).toBe(201);
    const assignN = async (k: number) => {
      for (let i = 1; i <= k; i++) {
        const s = await seedSubscriber(h, tenant, `pc-${i}-${k}`);
        await h.db.collection('subscribers').updateOne(
          { _id: s },
          {
            $set: {
              'network.staticIp': `203.0.113.${i}`,
              'network.fixedPoolId': new ObjectId(pool.body.id),
              'network.fixedNasId': new ObjectId(id.a),
            },
          },
        );
      }
    };
    await assignN(12); // 86%
    const svc = h.app.get(IpPoolsService);
    expect(await svc.fullPools(tenant)).toEqual([]);
    const extra = await seedSubscriber(h, tenant, 'pc-13');
    await h.db.collection('subscribers').updateOne(
      { _id: extra },
      {
        $set: {
          'network.staticIp': '203.0.113.13',
          'network.fixedPoolId': new ObjectId(pool.body.id),
          'network.fixedNasId': new ObjectId(id.a),
        },
      },
    );
    expect(await svc.fullPools(tenant)).toEqual([
      { pool: 'fixed-a', router: 'Router a', used: 13, total: 14 },
    ]);
  });
});
