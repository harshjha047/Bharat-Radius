import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS, integrationClients, type AuditLogDoc } from '@isp/db-mongo';
import { RESELLER_PERMISSIONS } from '@isp/shared';
import {
  createIntegrationClient,
  setIntegrationStatus,
  setIntegrationSetting,
} from '../src/integrations/clients.js';
import { API_PREFIX } from '../src/app.js';
import { listRoutes } from '../src/http/openapi.js';
import { IntegrationAuth } from '../src/integrations/integration-auth.js';
import { HOST, seedNas, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

// PR 156 Phase B: the `reseller` scope. Rights and scope come from the panel's view-as derivation for X-Reseller-Id.
let h: Harness;
let alpha: ObjectId;
let bravo: ObjectId;
const R = {} as Record<'r1' | 'r1a' | 'r2' | 'r3' | 'r4', ObjectId>;
const S = {} as Record<'r1' | 'r1a' | 'r2' | 'isp' | 'del', ObjectId>;
let nasR1: ObjectId;
let resellerKey: { key: string; id: string };
let staffKey: { key: string; id: string };
let customerKey: string;
let opsKey: string;
let bravoReseller: string;
let bravoR: ObjectId;
const base = '/api/v1/integrations/reseller';
const SECRET = 'Seeded-Secret-1234';

const H = (rid?: ObjectId | string, actor = true): Record<string, string> => ({
  ...(actor ? { 'x-actor-id': 'agent-1', 'x-actor-name': 'Meera (Drishyam)' } : {}),
  ...(rid ? { 'x-reseller-id': String(rid) } : {}),
});

async function call(
  key: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  headers: Record<string, string> = {},
  payload?: unknown,
) {
  const res = await h.app.inject({
    method,
    url,
    headers: { host: HOST, authorization: `Bearer ${key}`, ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, headers: res.headers, body: json && res.body ? JSON.parse(res.body) : {} };
}

async function reseller(
  id: ObjectId,
  code: string,
  parent: ObjectId | null,
  o: { status?: string; permissions?: readonly string[] } = {},
) {
  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: id,
    tenantId: alpha,
    parentId: parent,
    ancestors: parent ? [parent] : [],
    level: parent ? 2 : 1,
    code,
    name: `Reseller ${code}`,
    ownerName: 'Owner',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: o.status ?? 'active',
    ...(o.permissions ? { permissions: [...o.permissions] } : {}),
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
}

async function owned(username: string, owner: ObjectId | null, ancestors: ObjectId[]) {
  const id = await seedSubscriber(h, alpha, username);
  await h.db.collection('subscribers').updateOne({ _id: id }, { $set: { resellerId: owner, ancestors } });
  return id;
}

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'resalpha');
  bravo = await seedTenant(h.db, 'resbravo');
  for (const k of ['r1', 'r1a', 'r2', 'r3', 'r4'] as const) R[k] = new ObjectId();
  await reseller(R.r1, 'R-0101', null, { permissions: RESELLER_PERMISSIONS });
  await reseller(R.r1a, 'R-0102', R.r1);
  await reseller(R.r2, 'R-0201', null, { permissions: RESELLER_PERMISSIONS });
  await reseller(R.r3, 'R-0301', null, { status: 'suspended' });
  await reseller(R.r4, 'R-0302', R.r3);
  S.r1 = await owned('res-r1', R.r1, [R.r1]);
  S.r1a = await owned('res-r1a', R.r1a, [R.r1, R.r1a]);
  S.r2 = await owned('res-r2', R.r2, [R.r2]);
  S.isp = await owned('res-isp', null, []);
  S.del = await owned('res-del', R.r1, [R.r1]);
  nasR1 = await seedNas(h, alpha, '10.255.1.1');
  await h.db
    .collection('nas_devices')
    .updateOne({ _id: nasR1 }, { $set: { resellerId: R.r1, ancestors: [] } });
  const mk = async (
    tenantId: ObjectId,
    name: string,
    scopes: ('staff' | 'customer' | 'ops' | 'reseller')[],
  ) => {
    const r = await createIntegrationClient(h.db, h.crypto, { tenantId, name, scopes, ipAllow: [] });
    return { key: r.key, id: r.client._id.toHexString() };
  };
  resellerKey = await mk(alpha, 'Drishyam', ['reseller']);
  staffKey = await mk(alpha, 'Drishyam staff', ['staff']);
  customerKey = (await mk(alpha, 'Customer app', ['customer'])).key;
  opsKey = (await mk(alpha, 'NOC', ['ops'])).key;
  bravoReseller = (await mk(bravo, 'Other ISP', ['reseller'])).key;
  bravoR = new ObjectId();
  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: bravoR,
    tenantId: bravo,
    parentId: null,
    ancestors: [],
    level: 1,
    code: 'R-0901',
    name: 'Bravo reseller',
    ownerName: 'Owner',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    permissions: [...RESELLER_PERMISSIONS],
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
});
afterAll(async () => {
  await h?.close();
});

const ids = (b: { items: { id: string }[] }) => b.items.map((x) => x.id);

describe('scopes', () => {
  it('customer and ops keys get 403 on reseller routes; reseller and staff keys reach them', async () => {
    for (const k of [customerKey, opsKey])
      expect((await call(k, 'GET', `${base}/customers`, H(R.r1))).status).toBe(403);
    expect((await call(resellerKey.key, 'GET', `${base}/customers`, H(R.r1))).status).toBe(200);
    expect((await call(staffKey.key, 'GET', `${base}/customers`, H(R.r1))).status).toBe(200);
  });

  it('a reseller key cannot call the customer, staff or ops routes', async () => {
    const c = '/api/v1/integrations/customers';
    expect((await call(resellerKey.key, 'GET', `${c}/${S.r1}`, H())).status).toBe(403);
    expect((await call(resellerKey.key, 'GET', `${c}/${S.r1}/password`, H())).status).toBe(403);
    expect((await call(resellerKey.key, 'POST', `${c}/${S.r1}/kick`, H())).status).toBe(403);
  });
});

describe('headers', () => {
  it('X-Reseller-Id: required for reseller keys, 24-hex, in this ISP; actor headers required', async () => {
    expect((await call(resellerKey.key, 'GET', `${base}/customers`, H())).status).toBe(400);
    expect((await call(resellerKey.key, 'GET', `${base}/customers`, H('not-an-id'))).status).toBe(400);
    expect((await call(resellerKey.key, 'GET', `${base}/customers`, H(R.r1, false))).status).toBe(400);
    expect((await call(resellerKey.key, 'GET', `${base}/customers`, H(new ObjectId()))).status).toBe(404);
    // Another ISP's key cannot open this ISP's reseller.
    expect((await call(bravoReseller, 'GET', `${base}/customers`, H(R.r1))).status).toBe(404);
  });
});

describe('tenant isolation', () => {
  it("every reseller :id route: another ISP's key with its own reseller gets 404 for this ISP's records", async () => {
    const record: Record<string, string> = {
      customers: String(S.r1),
      nas: String(nasR1),
      resellers: String(R.r1),
    };
    const paths = listRoutes(API_PREFIX)
      .filter((r) => r.path.startsWith(`${base}/`) && r.path.includes('/:id') && r.method === 'GET')
      .map((r) => r.path);
    expect(paths.length).toBeGreaterThanOrEqual(8);
    for (const p of paths) {
      const kind = p.slice(base.length + 1).split('/')[0]!;
      // This ISP's real record where the test has one; any other kind (mirrored panel routes): an unknown id.
      const url = p
        .replace(':id', record[kind] ?? String(new ObjectId()))
        .replace(':docId', String(new ObjectId()));
      expect((await call(bravoReseller, 'GET', url, H(bravoR))).status, url).toBe(404);
    }
    for (const a of ['kick', 'mac-reset', 'activate'])
      expect((await call(bravoReseller, 'POST', `${base}/customers/${S.r1}/${a}`, H(bravoR))).status, a).toBe(
        404,
      );
  });
});

describe('branch isolation', () => {
  it('a reseller lists its branch only', async () => {
    const r = await call(resellerKey.key, 'GET', `${base}/customers?limit=100`, H(R.r1));
    expect(ids(r.body)).toEqual(expect.arrayContaining([String(S.r1), String(S.r1a)]));
    expect(ids(r.body)).not.toContain(String(S.r2));
    expect(ids(r.body)).not.toContain(String(S.isp));
  });

  it('siblings cannot see each other; a parent sees its child; a child sees nothing above it', async () => {
    const get = (rid: ObjectId, path: string) => call(resellerKey.key, 'GET', `${base}/${path}`, H(rid));
    expect((await get(R.r1, `customers/${S.r2}`)).status).toBe(404);
    expect((await get(R.r2, `customers/${S.r1}`)).status).toBe(404);
    expect((await get(R.r2, `customers/${S.r1}/password`)).status).toBe(404);
    expect((await get(R.r1, `customers/${S.r1a}`)).status).toBe(200);
    expect((await get(R.r1a, `customers/${S.r1a}`)).status).toBe(200);
    expect((await get(R.r1a, `customers/${S.r1}`)).status).toBe(404);
    expect((await get(R.r1a, `customers/${S.isp}`)).status).toBe(404);
    expect((await get(R.r1a, `resellers/${R.r1}`)).status).toBe(404);
    expect((await get(R.r1, `resellers/${R.r1a}`)).status).toBe(200);
    expect((await get(R.r2, `nas/${nasR1}`)).status).toBe(404);
  });
});

describe('suspended resellers (D4)', () => {
  it('403 RESELLER_SUSPENDED for a suspended reseller and below a suspended one, reads included', async () => {
    for (const rid of [R.r3, R.r4]) {
      const r = await call(resellerKey.key, 'GET', `${base}/customers`, H(rid));
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('RESELLER_SUSPENDED');
      const w = await call(resellerKey.key, 'POST', `${base}/customers/${S.r1}/kick`, H(rid));
      expect(w.body.error.code).toBe('RESELLER_SUSPENDED');
    }
  });
});

describe('staff keys (D3)', () => {
  it('without X-Reseller-Id: ISP-wide reads only; every write needs the header', async () => {
    const r = await call(staffKey.key, 'GET', `${base}/customers?limit=100`, H());
    expect(r.status).toBe(200);
    expect(ids(r.body)).toEqual(expect.arrayContaining([String(S.isp), String(S.r2), String(S.r1)]));
    expect((await call(staffKey.key, 'POST', `${base}/customers/${S.r1}/suspend`, H(), {})).status).toBe(400);
    expect((await call(staffKey.key, 'GET', `${base}/nas/${nasR1}/secret`, H())).status).toBe(403);
    expect((await call(staffKey.key, 'GET', `${base}/customers/export`, H())).status).toBe(403);
  });

  it('with X-Reseller-Id: acts inside that branch, audited as the app user for that reseller', async () => {
    const r = await call(staffKey.key, 'POST', `${base}/customers/${S.r1}/suspend`, H(R.r1), {});
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('suspended');
    expect((await call(staffKey.key, 'POST', `${base}/customers/${S.r1}/activate`, H(R.r1))).status).toBe(
      200,
    );
    expect((await call(staffKey.key, 'POST', `${base}/customers/${S.r2}/suspend`, H(R.r1), {})).status).toBe(
      404,
    );
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'subscriber.suspend', 'entity.id': String(S.r1) });
    expect(a?.actor).toMatchObject({ id: `${staffKey.id}:agent-1`, type: 'integration' });
    expect(a?.actor.name).toContain('(as R-0101)');
  });

  it('terminate: own branch only, audited; activate brings the customer back', async () => {
    const post = (s: unknown, action: string) =>
      call(resellerKey.key, 'POST', `${base}/customers/${String(s)}/${action}`, H(R.r1));
    expect((await post(S.r2, 'terminate')).status).toBe(404);
    const r = await post(S.r1, 'terminate');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe('terminated');
    expect(
      await h.db
        .collection<AuditLogDoc>('audit_logs')
        .countDocuments({ action: 'subscriber.terminate', 'entity.id': String(S.r1) }),
    ).toBe(1);
    await h.db.collection('subscribers').updateOne({ _id: S.r1 }, { $set: { planId: new ObjectId() } });
    expect((await post(S.r1, 'activate')).body.status).toBe('active');
  });
});

describe('level-1-only rights', () => {
  it('delete and export: level-1 reseller (ticked) yes, level 2 no', async () => {
    expect((await call(resellerKey.key, 'DELETE', `${base}/customers/${S.r1a}`, H(R.r1a))).status).toBe(403);
    expect((await call(resellerKey.key, 'GET', `${base}/customers/export`, H(R.r1a))).status).toBe(403);
    const x = await call(resellerKey.key, 'GET', `${base}/customers/export`, H(R.r1));
    expect(x.status).toBe(200);
    expect(String(x.headers['content-type'])).toContain('spreadsheetml');
    expect((await call(resellerKey.key, 'DELETE', `${base}/customers/${S.del}`, H(R.r1))).status).toBe(200);
  });
});

describe('sensitive reads (D5)', () => {
  it('password: access-log row with actor and reseller, sensitive counter, never in the audit log', async () => {
    const r = await call(resellerKey.key, 'GET', `${base}/customers/${S.r1}/password`, H(R.r1));
    expect(r.status).toBe(200);
    expect(r.body.pppoePassword).toBe('seeded-pw');
    await expect
      .poll(() =>
        h.db
          .collection('access_logs')
          .findOne({ 'entity.id': String(S.r1), route: { $regex: '/reseller/' } }),
      )
      .toMatchObject({
        actor: { id: `${resellerKey.id}:agent-1`, type: 'integration' },
        reseller: { id: String(R.r1), code: 'R-0101' },
      });
    expect(
      await h.db
        .collection('rate_limits')
        .findOne({ _id: `integration:sensitive:${resellerKey.id}` as never }),
    ).toMatchObject({ count: expect.any(Number) });
    const audits = await h.db.collection('audit_logs').find({}).toArray();
    expect(JSON.stringify(audits)).not.toContain('seeded-pw');
  });

  it('KYC list counts as sensitive', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'KYC app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    expect((await call(k.key, 'GET', `${base}/customers/${S.r1}/kyc`, H(R.r1))).status).toBe(200);
    expect(
      await h.db.collection('rate_limits').findOne({ _id: `integration:bulk:${k.client._id}` as never }),
    ).toMatchObject({ count: 1 });
  });

  it('past 20 sensitive calls in 10 minutes: the bulk alert (once)', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Bulk app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    await h.db.collection('rate_limits').insertOne({
      _id: `integration:bulk:${k.client._id}` as never,
      count: 20,
      expiresAt: new Date(Date.now() + 600_000),
    });
    expect((await call(k.key, 'GET', `${base}/customers/${S.r1}/password`, H(R.r1))).status).toBe(200);
    expect(
      await h.db.collection<AuditLogDoc>('audit_logs').countDocuments({
        action: 'integration.alert',
        'entity.id': k.client._id.toHexString(),
        'after.kind': 'bulk_sensitive',
      }),
    ).toBe(1);
  });

  it('router secret: own router only, access-logged, never in the audit log; the ISP can switch it off', async () => {
    const r = await call(resellerKey.key, 'GET', `${base}/nas/${nasR1}/secret`, H(R.r1));
    expect(r.status).toBe(200);
    expect(r.body.radiusSecret).toBe(SECRET);
    await expect
      .poll(() =>
        h.db.collection('access_logs').findOne({ 'entity.type': 'nas', 'entity.id': String(nasR1) }),
      )
      .toMatchObject({ reseller: { id: String(R.r1), code: 'R-0101' } });
    const audits = await h.db.collection('audit_logs').find({ action: 'nas.secret_reveal' }).toArray();
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(await h.db.collection('audit_logs').find({}).toArray())).not.toContain(SECRET);
    await setIntegrationSetting(h.db, alpha, 'resellerNasSecret', false);
    const off = await call(resellerKey.key, 'GET', `${base}/nas/${nasR1}/secret`, H(R.r1));
    expect(off.status).toBe(403);
    expect(off.body).not.toHaveProperty('radiusSecret');
    await setIntegrationSetting(h.db, alpha, 'resellerNasSecret', true);
    expect((await call(resellerKey.key, 'GET', `${base}/nas/${nasR1}/secret`, H(R.r1))).status).toBe(200);
  });
});

describe('per-reseller limit', () => {
  it('20 a second per X-Reseller-Id per route: a burst gets 429, another reseller is unaffected', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Busy reseller app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const burst = await Promise.all(
      Array.from({ length: 40 }, () => call(k.key, 'GET', `${base}/plans`, H(R.r2))),
    );
    const limited = burst.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited[0]!.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect((await call(k.key, 'GET', `${base}/plans`, H(R.r1))).status).toBe(200);
  });
});

describe('kill switch', () => {
  it('a disabled key is refused once its 30 s cache entry is gone', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Leaked',
      scopes: ['reseller'],
      ipAllow: [],
    });
    expect((await call(k.key, 'GET', `${base}/plans`, H(R.r1))).status).toBe(200);
    await setIntegrationStatus(h.db, k.client._id.toHexString(), 'disabled');
    h.app.get(IntegrationAuth).forget(); // stands in for the 30 s cache expiry
    expect((await call(k.key, 'GET', `${base}/plans`, H(R.r1))).status).toBe(401);
  });
});

describe('migration 030', () => {
  it('runs twice cleanly and lets keys hold reseller; an unknown scope is still refused', async () => {
    const m = MIGRATIONS.find((x) => x.id === '030_integration_reseller_scope')!;
    await m.up(h.db);
    await m.up(h.db);
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'After 030',
      scopes: ['reseller', 'staff'],
      ipAllow: [],
    });
    expect((await integrationClients(h.db).findOne({ _id: k.client._id }))?.scopes).toEqual([
      'reseller',
      'staff',
    ]);
    await expect(
      integrationClients(h.db).updateOne({ _id: k.client._id }, { $set: { scopes: ['admin' as never] } }),
    ).rejects.toThrow(/validation/i);
  });
});
