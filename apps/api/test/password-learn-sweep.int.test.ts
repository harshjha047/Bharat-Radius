import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc, SubscriberDoc } from '@isp/db-mongo';
import { renderMetrics } from '../src/metrics.js';
import { PasswordLearnSweep } from '../src/resellers/password-learn-sweep.js';
import { fakeRouterOs } from './fake-routeros.js';
import {
  HOST,
  roleId,
  seedNas,
  seedSubscriber,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

// Confirm mode, API side (docs/design/password-learning.md). Needs PostgreSQL (RADIUS_DB_URL, RADIUS_ADMIN_URL).
// Synthetic data only; candidates are inserted as FreeRADIUS' radius_learn would.
let h: Harness;
let pgAdmin: pg.Pool;
let admin: Client;
let tenant: ObjectId;
let tid: number;
let r1: string;
let router: Awaited<ReturnType<typeof fakeRouterOs>>;
let dead: Awaited<ReturnType<typeof fakeRouterOs>>;
const run = randomBytes(3).toString('hex');
const nasIp = `198.18.${Number.parseInt(run.slice(0, 2), 16)}.7`;
const DEAD_IP = `198.18.${Number.parseInt(run.slice(0, 2), 16)}.8`;

const sweep = () => h.app.get(PasswordLearnSweep);
const state = async (id: string) =>
  (
    await pgAdmin.query<{ state: string; reason: string | null }>(
      'SELECT state, reason FROM password_learn WHERE id = $1',
      [id],
    )
  ).rows[0];

/** A pending subscriber of r1, in MongoDB and PostgreSQL. */
async function pending(name: string) {
  const user = `${name}-${run}`;
  const id = await seedSubscriber(h, tenant, user);
  await h.db.collection<SubscriberDoc>('subscribers').updateOne(
    { _id: id },
    {
      $set: {
        resellerId: new ObjectId(r1),
        ancestors: [new ObjectId(r1)],
        passwordState: 'pending',
        learnEpoch: 0,
      },
      $unset: { pppoePassword: '' },
    },
  );
  const pgId = (
    await pgAdmin.query<{ id: string }>(
      `INSERT INTO subscribers (external_id, tenant_id, username, password_enc, pw_state, reseller_ext)
       VALUES ($1, $2, $3, NULL, 'pending', $4) RETURNING id::text`,
      [id.toHexString(), tid, user, r1],
    )
  ).rows[0]!.id;
  return { id, user, pgId };
}

/** A candidate as radius_learn stores it, `ageSecs` old. */
async function candidate(
  s: { pgId: string; id: ObjectId; user: string },
  pw: string,
  calling: string,
  ageSecs: number,
  ip = nasIp,
) {
  return (
    await pgAdmin.query<{ id: string }>(
      `INSERT INTO password_learn (tenant_id, subscriber_id, external_id, username, nas, mode, epoch, pw_enc, pw_digest,
                                   calling, state, created_at)
       VALUES ($1, $2, $3, $4, $5, 'confirm', 0, radius_encrypt_password($6, 'k'), hmac($6, 'k', 'sha256'), $7,
               'candidate', now() - make_interval(secs => $8))
       RETURNING id::text`,
      [tid, s.pgId, s.id.toHexString(), s.user, ip, pw, calling, ageSecs],
    )
  ).rows[0]!.id;
}

async function routerOf(ip: string, port: number) {
  const id = (await seedNas(h, tenant, ip)).toHexString();
  const put = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
    enabled: true,
    host: '127.0.0.1',
    port,
    username: 'api',
    password: 'secret',
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  await h.db
    .collection<NasDeviceDoc>('nas_devices')
    .updateOne({ _id: new ObjectId(id) }, { $set: { resellerId: new ObjectId(r1), ancestors: [] } });
}

beforeAll(async () => {
  h = await startHarness();
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  tenant = await seedTenant(h.db, `pls${run}`, HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'a@pls.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    `pls${run}`,
  );
  tid = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [tenant.toHexString(), `pls${run}`],
    )
  ).rows[0]!.id;
  r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Old Billing Partner', ownerName: 'O' })).body
    .id;
  expect(
    (await admin.req('PUT', `/api/v1/resellers/${r1}/password-learning`, { mode: 'confirm' })).status,
  ).toBe(200);
  router = await fakeRouterOs();
  await routerOf(nasIp, router.port);
  // A router whose API goes away (closed in its test): the confirm check cannot reach it.
  dead = await fakeRouterOs();
  await routerOf(DEAD_IP, dead.port);
});
afterAll(async () => {
  await router?.close();
  await pgAdmin?.end();
  await h?.close();
});

describe('password learning sweep (confirm mode)', () => {
  it('a session from the candidate device confirms it (the worker then copies it)', async () => {
    const s = await pending('ok');
    router.setPppActive([{ name: s.user, 'caller-id': 'AA:BB:CC:00:00:01' }]);
    const c = await candidate(s, 'Right-Pass-1', 'AA-BB-CC-00-00-01', 5);
    await sweep().tick();
    expect(await state(c)).toEqual({ state: 'confirmed', reason: null });
    expect(router.calls.some((w) => w.includes(`?name=${s.user}`))).toBe(true);
  });

  it('different passwords from two attempts are ambiguous: both discarded, ciphertext wiped', async () => {
    const s = await pending('amb');
    router.setPppActive([{ name: s.user, 'caller-id': 'AA:BB:CC:00:00:02' }]);
    const a = await candidate(s, 'First-Pass-1', 'AA-BB-CC-00-00-02', 6);
    const b = await candidate(s, 'Second-Pass-2', 'AA-BB-CC-00-00-02', 5);
    await sweep().tick();
    expect(await state(a)).toEqual({ state: 'discarded', reason: 'ambiguous' });
    expect(await state(b)).toEqual({ state: 'discarded', reason: 'ambiguous' });
    const left = await pgAdmin.query(
      'SELECT 1 FROM password_learn WHERE id = ANY($1::bigint[]) AND pw_enc IS NOT NULL',
      [[a, b]],
    );
    expect(left.rowCount).toBe(0);
  });

  it('no session: waits while young, discards as expired after 30 s', async () => {
    const s = await pending('none');
    router.setPppActive([]);
    const young = await candidate(s, 'Wait-Pass-1', 'AA-BB-CC-00-00-03', 5);
    await sweep().tick();
    expect((await state(young))!.state).toBe('candidate');
    await pgAdmin.query(
      `UPDATE password_learn SET created_at = now() - interval '31 seconds' WHERE id = $1`,
      [young],
    );
    await sweep().tick();
    expect(await state(young)).toEqual({ state: 'discarded', reason: 'expired' });
  });

  it('router API down: discarded as router_api once past the window', async () => {
    await dead.close();
    const s = await pending('dead');
    const c = await candidate(s, 'Dead-Pass-1', 'AA-BB-CC-00-00-04', 31, DEAD_IP);
    await sweep().tick();
    expect(await state(c)).toEqual({ state: 'discarded', reason: 'router_api' });
  });

  it('reset meanwhile (newer epoch in MongoDB): discarded as reset', async () => {
    const s = await pending('reset');
    await h.db.collection<SubscriberDoc>('subscribers').updateOne({ _id: s.id }, { $set: { learnEpoch: 1 } });
    const c = await candidate(s, 'Reset-Pass-1', 'AA-BB-CC-00-00-05', 5);
    await sweep().tick();
    expect(await state(c)).toEqual({ state: 'discarded', reason: 'reset' });
  });

  it('gauges: last-hour rows by state and pending subscribers on /metrics', async () => {
    await sweep().gauges();
    const m = renderMetrics();
    expect(m).toMatch(/isp_pw_learn_pending \d+/);
    expect(m).toContain('isp_pw_learn_events_1h{state="discarded",reason="ambiguous"}');
  });
});
