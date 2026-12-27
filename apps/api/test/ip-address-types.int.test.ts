import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IpPoolDoc, OutboxDoc, PlanDoc } from '@isp/db-mongo';
import { L1_ONLY_PERMISSIONS, RESELLER_PERMISSIONS } from '@isp/shared';
import { SessionsService } from '../src/sessions/sessions.js';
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

/** Per-router address pools, part (a): plan address type, router defaults, overlap rules (docs/design/per-router-ip-pools.md). */
let h: Harness;
let admin: Client;
let rUser: Client;
let tenant: ObjectId;
const id: Record<string, string> = {};
const N = '/api/v1/nas';
const pools = () => h.db.collection<IpPoolDoc>('ip_pools');
const outbox = () => h.db.collection<OutboxDoc>('outbox');
const nasRows = (nasId: string) => outbox().countDocuments({ entity: 'nas', entityId: new ObjectId(nasId) });

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'addrtypes', HOST);
  // Advanced addressing is per ISP (platform CLI tenant-feature); on for these tests.
  await h.db
    .collection('tenants')
    .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@at.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  id.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Fibre One', ownerName: 'Om' })).body.id;
  const u = await seedUser(h, {
    tenantId: tenant,
    email: 'owner@at-r1.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(id.r1) } });
  rUser = await signIn(h, u);
  for (const [k, ip, owner] of [
    ['a', '192.0.2.1', undefined],
    ['b', '192.0.2.2', undefined],
    ['r', '192.0.2.3', id.r1],
  ] as const) {
    const r = await admin.req('POST', N, {
      name: `Router ${k}`,
      ip,
      // Not MikroTik: the panel cannot read its pools, so a saved pool is live at once (ip-pools.int.test.ts has the rest).
      vendor: 'other',
      ...(owner ? { resellerId: owner } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    id[k] = r.body.id;
  }
});
afterAll(() => h?.close());

const addPool = (c: Client, nas: string, body: Record<string, unknown>) =>
  c.req('POST', `${N}/${nas}/pools`, body);

describe('overlap rules', () => {
  it('public pools are refused across the whole ISP; private pools only within the same router', async () => {
    expect((await addPool(admin, id.a!, { name: 'pub-a', cidr: '203.0.113.0/28' })).status).toBe(201);
    const far = await addPool(admin, id.b!, { name: 'pub-b', cidr: '203.0.113.8/29' });
    expect(far.status).toBe(409);
    expect(far.body.error.details.issues[0]).toMatchObject({ path: 'cidr' });
    expect(far.body.error.message).toContain('on router Router a');

    expect((await addPool(admin, id.a!, { name: 'priv-a', cidr: '100.64.0.0/24' })).status).toBe(201);
    // The same private block behind another router's NAT is fine; on the same router it overlaps.
    expect((await addPool(admin, id.b!, { name: 'priv-b', cidr: '100.64.0.0/24' })).status).toBe(201);
    expect((await addPool(admin, id.a!, { name: 'priv-a2', cidr: '100.64.0.128/25' })).status).toBe(409);

    // A block tagged private may repeat a public block elsewhere; making it public is then refused.
    const tagged = await addPool(admin, id.b!, { name: 'odd-b', cidr: '203.0.113.0/28', tag: 'private' });
    expect(tagged.status, JSON.stringify(tagged.body)).toBe(201);
    expect((await admin.req('PATCH', `/api/v1/ip-pools/${tagged.body.id}`, { tag: 'public' })).status).toBe(
      409,
    );
  });
});

describe('router default pools', () => {
  it('one default per router and tag; a default must be active and offered; changes queue the router sync', async () => {
    const p1 = await pools().findOne({ nasId: new ObjectId(id.a), name: 'priv-a' });
    // The first pool of its kind became the default when it was added.
    expect(p1?.default).toBe(true);
    await admin.req('PATCH', `/api/v1/ip-pools/${p1!._id.toHexString()}`, { default: false });
    const before = await nasRows(id.a!);
    const set1 = await admin.req('PATCH', `/api/v1/ip-pools/${p1!._id.toHexString()}`, { default: true });
    expect(set1.status, JSON.stringify(set1.body)).toBe(200);
    expect(set1.body.default).toBe(true);
    expect(await nasRows(id.a!)).toBe(before + 1);

    const p2 = await addPool(admin, id.a!, { name: 'priv-a3', cidr: '10.20.0.0/24', default: true });
    expect(p2.status, JSON.stringify(p2.body)).toBe(201);
    expect(p2.body.default).toBe(true);
    expect((await pools().findOne({ _id: p1!._id }))?.default).toBeUndefined();
    expect(await pools().countDocuments({ nasId: new ObjectId(id.a), tag: 'private', default: true })).toBe(
      1,
    );
    expect(await nasRows(id.a!)).toBe(before + 2);

    // A remark edit does not touch RADIUS.
    await admin.req('PATCH', `/api/v1/ip-pools/${p2.body.id}`, { remark: 'core' });
    expect(await nasRows(id.a!)).toBe(before + 2);

    expect((await admin.req('PATCH', `/api/v1/ip-pools/${p2.body.id}`, { status: 'inactive' })).status).toBe(
      400,
    );
    expect(
      (await addPool(admin, id.a!, { name: 'off', cidr: '10.21.0.0/24', default: true, provisioning: false }))
        .status,
    ).toBe(400);
    const off = await admin.req('PATCH', `/api/v1/ip-pools/${p2.body.id}`, {
      status: 'inactive',
      default: false,
    });
    expect(off.body).toMatchObject({ status: 'inactive', default: false });
    expect(await nasRows(id.a!)).toBe(before + 3);

    // Deleting a default pool re-syncs the router (it then has no default of that tag).
    const pub = await pools().findOne({ nasId: new ObjectId(id.a), name: 'pub-a' });
    expect(pub?.default).toBe(true);
    expect((await admin.req('DELETE', `/api/v1/ip-pools/${pub!._id.toHexString()}`)).status).toBe(200);
    expect(await nasRows(id.a!)).toBe(before + 4);
  });

  it('resellers set defaults on their own routers only, audited', async () => {
    const own = await addPool(rUser, id.r!, { name: 'r-priv', cidr: '10.30.0.0/24', default: true });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(own.body.default).toBe(true);
    expect((await addPool(rUser, id.a!, { name: 'x', cidr: '10.31.0.0/24', default: true })).status).toBe(
      404,
    );
    const p = await pools().findOne({ nasId: new ObjectId(id.a), name: 'priv-a' });
    expect(
      (await rUser.req('PATCH', `/api/v1/ip-pools/${p!._id.toHexString()}`, { default: true })).status,
    ).toBe(404);
    expect(
      await h.db.collection('audit_logs').countDocuments({ action: 'pool.create', 'entity.id': own.body.id }),
    ).toBe(1);
  });

  it('Reconnect queues a disconnect for the router, never on its own; scope-checked', async () => {
    const r = await admin.req('POST', `${N}/${id.a}/pools/reconnect`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const row = await outbox().findOne({
      entity: 'nas',
      entityId: new ObjectId(id.a),
      coa: { $exists: true },
    });
    expect(row?.coa).toEqual({ action: 'disconnect', reason: 'network' });
    expect((await rUser.req('POST', `${N}/${id.a}/pools/reconnect`)).status).toBe(404);
    expect((await rUser.req('POST', `${N}/${id.r}/pools/reconnect`)).status).toBe(201);
    // Default changes above queued plain syncs only.
    expect(await outbox().countDocuments({ entity: 'nas', coa: { $exists: true } })).toBe(2);
  });
});

describe('plan address type', () => {
  const base = { downloadKbps: 50_000, uploadKbps: 20_000, pricePaise: 49_900 };

  it('takes an address type or a pool name, never both; existing pool-name plans are unchanged', async () => {
    const legacy = await admin.req('POST', '/api/v1/plans', { ...base, name: 'Legacy', ipPool: 'pool-home' });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
    expect(legacy.body).toMatchObject({ ipPool: 'pool-home', addressType: null });
    expect(
      (
        await admin.req('POST', '/api/v1/plans', {
          ...base,
          name: 'Both',
          ipPool: 'x',
          addressType: 'public_dynamic',
        })
      ).status,
    ).toBe(400);
    const typed = await admin.req('POST', '/api/v1/plans', {
      ...base,
      name: 'Public',
      addressType: 'public_dynamic',
    });
    expect(typed.body).toMatchObject({ ipPool: null, addressType: 'public_dynamic' });
    id.typed = typed.body.id;
    id.legacy = legacy.body.id;

    // Switching modes clears the other field (and changes the type, so it is confirmed).
    const toType = await admin.req('PATCH', `/api/v1/plans/${id.legacy}`, {
      addressType: 'private_dynamic',
      confirmDisconnect: true,
    });
    expect(toType.body).toMatchObject({ ipPool: null, addressType: 'private_dynamic' });
    const unconfirmed = await admin.req('PATCH', `/api/v1/plans/${id.legacy}`, { ipPool: 'pool-home' });
    expect(unconfirmed.status).toBe(409);
    const back = await admin.req('PATCH', `/api/v1/plans/${id.legacy}`, {
      ipPool: 'pool-home',
      confirmDisconnect: true,
    });
    expect(back.body).toMatchObject({ ipPool: 'pool-home', addressType: null });
    const doc = await h.db.collection<PlanDoc>('plans').findOne({ _id: new ObjectId(id.legacy) });
    expect(doc && 'addressType' in doc).toBe(false);
  });

  it('a new address type disconnects online users (address cannot change by CoA); a speed change stays CoA', async () => {
    const rows = (planId: string) =>
      outbox()
        .find({ entity: 'plan', entityId: new ObjectId(planId), coa: { $exists: true } })
        .sort({ _id: 1 })
        .toArray();
    await admin.req('PATCH', `/api/v1/plans/${id.typed}`, { downloadKbps: 60_000 });
    // Without the confirm flag: 409 with the count (null when RADIUS cannot be read), nothing saved or queued.
    const ask = await admin.req('PATCH', `/api/v1/plans/${id.typed}`, { addressType: 'private_dynamic' });
    expect(ask.status).toBe(409);
    expect(ask.body.error.details).toMatchObject({ confirm: 'confirmDisconnect' });
    expect(
      (await h.db.collection<PlanDoc>('plans').findOne({ _id: new ObjectId(id.typed) }))?.addressType,
    ).toBe('public_dynamic');
    expect((await rows(id.typed!)).length).toBe(1);
    const ok = await admin.req('PATCH', `/api/v1/plans/${id.typed}`, {
      addressType: 'private_dynamic',
      confirmDisconnect: true,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await rows(id.typed!)).map((r) => r.coa)).toEqual([
      { action: 'update', reason: 'plan_change' },
      { action: 'disconnect', reason: 'plan_change' },
    ]);
    // A legacy pool-name edit queues no CoA, as before.
    const n = (await rows(id.legacy!)).length;
    await admin.req('PATCH', `/api/v1/plans/${id.legacy}`, { ipPool: 'pool-other' });
    expect((await rows(id.legacy!)).length).toBe(n);
  });
});

// The live count needs the RADIUS database (CI); scope: a reseller counts only its own branch's users.
describe.skipIf(!process.env.RADIUS_ADMIN_URL)(
  'address type change: "This disconnects N online users"',
  () => {
    it('counts fresh sessions on the plan, scope-aware; confirmed change goes through', async () => {
      const run = randomBytes(3).toString('hex');
      const pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
      try {
        // A top-level reseller with Manage plans makes its own plan.
        const perms = RESELLER_PERMISSIONS.filter((p) => !L1_ONLY_PERMISSIONS.includes(p));
        expect(
          (await admin.req('PATCH', `/api/v1/resellers/${id.r1}`, { permissions: [...perms, 'plans.write'] }))
            .status,
        ).toBe(200);
        const own = await rUser.req('POST', '/api/v1/plans', {
          name: `Branch ${run}`,
          downloadKbps: 20_000,
          uploadKbps: 20_000,
          pricePaise: 30_000,
        });
        expect(own.status, JSON.stringify(own.body)).toBe(201);
        const mine = `at-mine-${run}`;
        const sid = await seedSubscriber(h, tenant, mine);
        await h.db
          .collection('subscribers')
          .updateOne({ _id: sid }, { $set: { resellerId: new ObjectId(id.r1) } });

        // What the worker and FreeRADIUS would have written: 2 fresh sessions on the plan (one outside the reseller's
        // branch), 1 stale, 1 on another plan.
        const tid = (
          await pgAdmin.query<{ id: number }>(
            'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
            [tenant.toHexString(), `addrtypes${run}`],
          )
        ).rows[0]!.id;
        const planRow = async (ext: string, name: string) =>
          (
            await pgAdmin.query<{ id: number }>(
              `INSERT INTO plans (external_id, tenant_id, name, rate_limit) VALUES ($1, $2, $3, '1M/1M') RETURNING id`,
              [ext, tid, name],
            )
          ).rows[0]!.id;
        const onPlan = await planRow(own.body.id, `b-${run}`);
        const other = await planRow(new ObjectId().toHexString(), `o-${run}`);
        const users: [string, number, string][] = [
          [mine, onPlan, '1 minute'],
          [`at-foreign-${run}`, onPlan, '1 minute'],
          [`at-stale-${run}`, onPlan, '3 hours'],
          [`at-other-${run}`, other, '1 minute'],
        ];
        for (const [u, planId, age] of users) {
          await pgAdmin.query(
            `INSERT INTO subscribers (external_id, tenant_id, username, password_enc, plan_id)
           VALUES ($1, $2, $3, radius_encrypt_password('x', 'k'), $4)`,
            [new ObjectId().toHexString(), tid, u, planId],
          );
          await pgAdmin.query(
            `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
           VALUES ($1, 'x', $2, $3, '192.0.2.3', now() - interval '4 hours', now() - $4::interval)`,
            [tid, randomBytes(8).toString('hex'), u, age],
          );
        }
        // The reseller's branch (its customers) is cached for a minute; this one was just added.
        h.app.get(SessionsService).forgetBranches();
        const path = `/api/v1/plans/${own.body.id}`;
        const isp = await admin.req('PATCH', path, { addressType: 'public_dynamic' });
        expect(isp.status).toBe(409);
        expect(isp.body.error).toMatchObject({
          message: 'This disconnects 2 online users; confirm to save.',
          details: { online: 2 },
        });
        const branch = await rUser.req('PATCH', path, { addressType: 'public_dynamic' });
        expect(branch.body.error).toMatchObject({
          message: 'This disconnects 1 online user; confirm to save.',
          details: { online: 1 },
        });
        const done = await rUser.req('PATCH', path, {
          addressType: 'public_dynamic',
          confirmDisconnect: true,
        });
        expect(done.status, JSON.stringify(done.body)).toBe(200);
        expect(done.body.addressType).toBe('public_dynamic');
      } finally {
        await pgAdmin.end();
      }
    });
  },
);
