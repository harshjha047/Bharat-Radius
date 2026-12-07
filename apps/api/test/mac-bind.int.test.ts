import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboxDoc, SubscriberDoc } from '@isp/db-mongo';
import { MacBindService } from '../src/subscribers/mac-bind.js';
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

let h: Harness;
let pgAdmin: pg.Pool;
let admin: Client;
let other: Client;
let tid: number;
let tenant: ObjectId;
const run = randomBytes(3).toString('hex');
const nasIp = `198.19.${Number.parseInt(run.slice(0, 2), 16)}.1`;

const sweep = () => h.app.get(MacBindService).learnDue();
const doc = (id: ObjectId) => h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: id });
const lastOutbox = async (id: ObjectId) =>
  (await h.db.collection<OutboxDoc>('outbox').find({ entityId: id }).sort({ _id: -1 }).limit(1).toArray())[0];
/** A login as FreeRADIUS logs it; `offset` is relative to the database clock. */
const login = (user: string, reply: 'Access-Accept' | 'Access-Reject', mac: string, offset: string) =>
  pgAdmin.query(
    `INSERT INTO radpostauth (tenant_id, username, reply, nasipaddress, callingstationid, authdate)
     VALUES ($1, $2, $3, $4, $5, now() + $6::interval)`,
    [tid, user, reply, nasIp, mac, offset],
  );

async function subscriber(name: string) {
  const user = `${name}-${run}`;
  const id = await seedSubscriber(h, tenant, user);
  await pgAdmin.query(
    `INSERT INTO subscribers (external_id, tenant_id, username, password_enc)
     VALUES ($1, $2, $3, radius_encrypt_password('x', 'k'))`,
    [id.toHexString(), tid, user],
  );
  return { id, user, path: `/api/v1/subscribers/${id.toHexString()}` };
}

beforeAll(async () => {
  h = await startHarness();
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  tenant = await seedTenant(h.db, `mac${run}`, HOST);
  const t2 = await seedTenant(h.db, `macx${run}`);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'a@mac.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  other = await signIn(
    h,
    await seedUser(h, {
      tenantId: t2,
      email: 'a@macx.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    `macx${run}`,
  );
  tid = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [tenant.toHexString(), `mac${run}`],
    )
  ).rows[0]!.id;
  await pgAdmin.query(
    "INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-M', 'secret-1234567')",
    [tid, nasIp],
  );
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

describe('MAC address management: delete and reset are separate', () => {
  it('Reset clears the binding, keeps the account, and binds to the next device that logs in', async () => {
    const s = await subscriber('reset');
    const lock = await admin.req('PATCH', s.path, { network: { macLock: 'AA:BB:CC:00:00:01' } });
    expect(lock.status, JSON.stringify(lock.body)).toBe(200);
    // An earlier login from the old router, before the reset.
    await login(s.user, 'Access-Accept', 'AA:BB:CC:00:00:01', '-1 hour');

    expect((await other.req('POST', `${s.path}/mac-reset`)).status).toBe(404);
    const r = await admin.req('POST', `${s.path}/mac-reset`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.network.macLock).toBeNull();
    expect(r.body.network.macBindPendingSince).toEqual(expect.any(String));
    expect(r.body).toMatchObject({ status: 'active', username: s.user });
    // The account is untouched; the old router's live session is disconnected so the customer logs in again.
    expect((await admin.req('GET', s.path)).status).toBe(200);
    expect((await lastOutbox(s.id))?.coa).toMatchObject({ action: 'disconnect', reason: 'network' });
    const audit = await h.db
      .collection('audit_logs')
      .findOne({ 'entity.id': s.id.toHexString(), action: 'subscriber.mac_reset' });
    expect(audit).not.toBeNull();

    // Nobody logged in yet: nothing to bind.
    expect(await sweep()).toBe(0);
    await login(s.user, 'Access-Reject', '99-99-99-99-99-99', '1 second');
    await login(s.user, 'Access-Accept', '11-22-33-44-55-66', '2 seconds');
    await login(s.user, 'Access-Accept', '77:77:77:77:77:77', '5 seconds');
    expect(await sweep()).toBe(1);
    const d = await doc(s.id);
    expect(d?.network.macLock).toBe('11:22:33:44:55:66');
    expect(d?.network.macBindPending).toBeUndefined();
    // The bound device is the one logged in: synced without a disconnect.
    const ob = await lastOutbox(s.id);
    expect(ob?.coa).toBeUndefined();
    expect(
      await h.db
        .collection('audit_logs')
        .countDocuments({ 'entity.id': s.id.toHexString(), action: 'subscriber.mac_bound' }),
    ).toBe(1);
    expect(await sweep()).toBe(0);
    expect((await admin.req('GET', s.path)).body.network).toMatchObject({
      macLock: '11:22:33:44:55:66',
      macBindPendingSince: null,
    });
  });

  it('Delete removes the lock for good (no re-binding); editing the MAC ends a pending reset', async () => {
    const s = await subscriber('delete');
    await admin.req('PATCH', s.path, { network: { macLock: 'AA:BB:CC:00:00:02' } });
    const del = await admin.req('PATCH', s.path, { network: { macLock: null } });
    expect(del.body.network).toMatchObject({ macLock: null, macBindPendingSince: null });
    await login(s.user, 'Access-Accept', '22-22-22-22-22-22', '1 second');
    expect(await sweep()).toBe(0);
    expect((await doc(s.id))?.network.macLock).toBeUndefined();

    // Reset, then the admin adds a MAC by hand: the pending bind ends and the typed MAC stays.
    await admin.req('POST', `${s.path}/mac-reset`);
    const add = await admin.req('PATCH', s.path, { network: { macLock: 'AA:BB:CC:00:00:03' } });
    expect(add.body.network).toMatchObject({ macLock: 'AA:BB:CC:00:00:03', macBindPendingSince: null });
    await login(s.user, 'Access-Accept', '33-33-33-33-33-33', '2 seconds');
    expect(await sweep()).toBe(0);
    expect((await doc(s.id))?.network.macLock).toBe('AA:BB:CC:00:00:03');

    // Reset, then Delete: no re-binding either.
    await admin.req('POST', `${s.path}/mac-reset`);
    await admin.req('PATCH', s.path, { network: { macLock: null } });
    await login(s.user, 'Access-Accept', '44-44-44-44-44-44', '3 seconds');
    expect(await sweep()).toBe(0);
    expect((await doc(s.id))?.network).not.toHaveProperty('macLock');
  });

  it('a newer reset wins over a bind found for an older one; static IP cannot be reset', async () => {
    const s = await subscriber('race');
    await admin.req('POST', `${s.path}/mac-reset`);
    const first = (await doc(s.id))!;
    await new Promise((r) => setTimeout(r, 20));
    await admin.req('POST', `${s.path}/mac-reset`);
    await login(s.user, 'Access-Accept', '55-55-55-55-55-55', '1 second');
    const svc = h.app.get(MacBindService) as unknown as {
      learnOne(x: Pick<SubscriberDoc, '_id' | 'tenantId' | 'username' | 'network'>): Promise<boolean>;
    };
    expect(await svc.learnOne(first)).toBe(false);
    expect((await doc(s.id))?.network.macBindPending).toBeDefined();
    expect(await sweep()).toBe(1);

    const st = await subscriber('static');
    await h.db.collection('subscribers').updateOne(
      { _id: st.id },
      {
        $set: {
          connectionType: 'static',
          'network.staticIp': '100.64.9.9',
          'network.macLock': 'AA:BB:CC:00:00:09',
        },
      },
    );
    const r = await admin.req('POST', `${st.path}/mac-reset`);
    expect(r.status).toBe(409);
    expect((await doc(st.id))?.network.macLock).toBe('AA:BB:CC:00:00:09');
  });
});
