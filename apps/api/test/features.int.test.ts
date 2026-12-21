import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PlanDoc } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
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

/**
 * Advanced IP addressing off (the default for every ISP): address types, default pools, fixed pools and IPs and the
 * static-IP report are refused with 403 FEATURE_OFF, in the panel API and the reseller app API; data saved earlier
 * keeps working. Synthetic data.
 */
let h: Harness;
let admin: Client;
let tenant: ObjectId;
const id: Record<string, string> = {};
const N = '/api/v1/nas';
const off = (r: { status: number; body: { error?: { code?: string } } }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(403);
  expect(r.body.error?.code).toBe('FEATURE_OFF');
};
const plan = (name: string, extra: object = {}) => ({
  name,
  downloadKbps: 50_000,
  uploadKbps: 20_000,
  pricePaise: 49_900,
  ...extra,
});

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'featoff', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@featoff.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  id.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Fibre One', ownerName: 'Om' })).body.id;
  for (const [k, ip] of [
    ['a', '192.0.2.31'],
    ['b', '192.0.2.32'],
  ] as const) {
    const r = await admin.req('POST', N, { name: `Router ${k}`, ip });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
  }
});
afterAll(() => h?.close());

describe('advanced addressing off', () => {
  it('the panel is told (me.features)', async () => {
    const me = await admin.req('GET', '/api/v1/auth/me');
    expect(me.body.features).toEqual({ advancedAddressing: false });
  });

  it('plans: no address type; a plan saved with one before keeps it and can be edited or cleared', async () => {
    off(await admin.req('POST', '/api/v1/plans', plan('Typed', { addressType: 'public_dynamic' })));
    const legacy = await admin.req('POST', '/api/v1/plans', plan('Legacy', { ipPool: 'pool-home' }));
    expect(legacy.status).toBe(201);
    off(
      await admin.req('PATCH', `/api/v1/plans/${legacy.body.id}`, {
        addressType: 'private_dynamic',
        confirmDisconnect: true,
      }),
    );
    // Saved while the feature was on (inserted as it would be): still shown, editable, and can go back to a pool name.
    const old = await admin.req('POST', '/api/v1/plans', plan('Old typed'));
    await h.db
      .collection<PlanDoc>('plans')
      .updateOne({ _id: new ObjectId(old.body.id) }, { $set: { addressType: 'private_dynamic' } });
    const rename = await admin.req('PATCH', `/api/v1/plans/${old.body.id}`, {
      name: 'Old typed 2',
      addressType: 'private_dynamic',
    });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
    expect(rename.body.addressType).toBe('private_dynamic');
    const back = await admin.req('PATCH', `/api/v1/plans/${old.body.id}`, {
      ipPool: 'pool-home',
      confirmDisconnect: true,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });

  it('pools: plain pools as before; no default, no fixed pool, no Reconnect; overlaps checked per router only', async () => {
    const p = await admin.req('POST', `${N}/${id.a}/pools`, { name: 'pub-a', cidr: '203.0.113.0/28' });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    // Before advanced addressing, a public block on another router was not checked.
    expect(
      (await admin.req('POST', `${N}/${id.b}/pools`, { name: 'pub-b', cidr: '203.0.113.0/28' })).status,
    ).toBe(201);
    off(await admin.req('POST', `${N}/${id.a}/pools`, { name: 'd', cidr: '100.64.0.0/24', default: true }));
    off(await admin.req('POST', `${N}/${id.a}/pools`, { name: 'f', cidr: '198.51.100.0/28', use: 'fixed' }));
    off(await admin.req('PATCH', `/api/v1/ip-pools/${p.body.id}`, { default: true }));
    expect((await admin.req('PATCH', `/api/v1/ip-pools/${p.body.id}`, { default: false })).status).toBe(200);
    off(await admin.req('POST', `${N}/${id.a}/pools/reconnect`));
  });

  it('fixed IPs, the static-IP report and create with a router are refused; static IPs are free text again', async () => {
    const s = (await seedSubscriber(h, tenant, 'feat-sub')).toHexString();
    off(await admin.req('GET', `${N}/${id.a}/fixed-ips/free`));
    off(await admin.req('POST', `/api/v1/subscribers/${s}/fixed-ip`, { nasId: id.a }));
    off(await admin.req('DELETE', `/api/v1/subscribers/${s}/fixed-ip`));
    off(await admin.req('GET', '/api/v1/ip-pools/static-ips'));
    off(
      await admin.req('POST', '/api/v1/subscribers', {
        username: 'feat-new',
        name: 'Synthetic',
        phone: '+919000000601',
        address: { line1: 'x', city: 'Delhi', state: 'Delhi', pincode: '110001' },
        routerId: id.a,
      }),
    );
    // Inside a public pool: allowed without a warning, as before the feature.
    const typed = await admin.req('PATCH', `/api/v1/subscribers/${s}`, {
      network: { staticIp: '203.0.113.5' },
    });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    expect(typed.body.warnings).toBeUndefined();
  });

  it('the reseller app API refuses the same', async () => {
    const { key } = await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Partner app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/v1/integrations/reseller/ip-pools/static-ips',
      headers: {
        host: HOST,
        authorization: `Bearer ${key}`,
        'x-reseller-id': id.r1!,
        'x-actor-id': 'agent-1',
        'x-actor-name': 'Agent',
      },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('FEATURE_OFF');
  });

  it('turned on (as the CLI does): the same calls work', async () => {
    await h.db
      .collection('tenants')
      .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
    const me = await admin.req('GET', '/api/v1/auth/me');
    expect(me.body.features).toEqual({ advancedAddressing: true });
    expect((await admin.req('GET', '/api/v1/ip-pools/static-ips')).status).toBe(200);
    expect(
      (await admin.req('POST', '/api/v1/plans', plan('Typed now', { addressType: 'public_dynamic' }))).status,
    ).toBe(201);
  });
});
