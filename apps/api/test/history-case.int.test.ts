import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  roleId,
  seedSubscriber,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

/** Session and login history of one customer, whatever capitalization the record carries. */
let h: Harness;
let pgAdmin: pg.Pool;
let ispA: Client;
let ispB: Client;
let owner: Client;
let sibling: Client;
let subA: ObjectId;
let subB: ObjectId;
const run = randomBytes(3).toString('hex');
const name = `Ravi.K-${run}`;
const nasIp = '192.0.2.10';

const pgTenant = async (externalId: string, slug: string) =>
  (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [externalId, slug],
    )
  ).rows[0]!.id;

/** One stopped session and one rejected login, `minutes` ago, stored under `username`. */
async function record(tenantId: number, username: string, ip: string, minutes: number) {
  await pgAdmin.query(
    `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime,
                          acctupdatetime, acctstoptime, framedipaddress)
     VALUES ($1, 'x', $2, $3, $4, now() - make_interval(mins => $6), now() - make_interval(mins => $6),
             now() - make_interval(mins => $6), $5)`,
    [tenantId, randomBytes(8).toString('hex'), username, nasIp, ip, minutes],
  );
  await pgAdmin.query(
    `INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress, authdate)
     VALUES ($1, $2, 'Access-Reject', $3, $4, now() - make_interval(mins => $5))`,
    [tenantId, username, ip, nasIp, minutes],
  );
}

const sessions = async (c: Client, id: ObjectId, query = '') =>
  c.req('GET', `/api/v1/subscribers/${id.toHexString()}/sessions${query}`);
const logins = async (c: Client, id: ObjectId, query = '') =>
  c.req('GET', `/api/v1/subscribers/${id.toHexString()}/auth-log${query}`);
const ips = (r: { body: Record<string, any> }) =>
  (r.body.items as { framedIp: string }[]).map((x) => x.framedIp);
const reasons = (r: { body: Record<string, any> }) =>
  (r.body.items as { reason: string }[]).map((x) => x.reason);

beforeAll(async () => {
  h = await startHarness();
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  const a = await seedTenant(h.db, `casea${run}`, 'new.example.test');
  const b = await seedTenant(h.db, `caseb${run}`);
  // The same login in two ISPs, written differently.
  subA = await seedSubscriber(h, a, name);
  subB = await seedSubscriber(h, b, name.toLowerCase());

  ispA = await signIn(
    h,
    await seedUser(h, {
      tenantId: a,
      email: 'admin@a.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  ispB = await signIn(
    h,
    await seedUser(h, { tenantId: b, email: 's@b.in', roles: [await roleId(h.db, 'Support')] }),
    `caseb${run}`,
  );

  const reseller = async (label: string) => {
    const made = await ispA.req('POST', '/api/v1/resellers', { name: label, ownerName: label });
    const id = new ObjectId(made.body.id as string);
    const u = await seedUser(h, {
      tenantId: a,
      email: `${label.toLowerCase()}@a.in`,
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: id } });
    return { id, client: await signIn(h, u) };
  };
  const mine = await reseller('Owner');
  owner = mine.client;
  sibling = (await reseller('Sibling')).client;
  await h.db
    .collection('subscribers')
    .updateOne({ _id: subA }, { $set: { resellerId: mine.id, ancestors: [mine.id] } });

  const ta = await pgTenant(a.toHexString(), `casea${run}`);
  const tb = await pgTenant(b.toHexString(), `caseb${run}`);
  for (const [tid, sub, username] of [
    [ta, subA, name],
    [tb, subB, name.toLowerCase()],
  ] as const) {
    await pgAdmin.query(
      `INSERT INTO subscribers (external_id, tenant_id, username, password_enc)
       VALUES ($1, $2, $3, radius_encrypt_password('x', 'k'))`,
      [sub.toHexString(), tid, username],
    );
  }

  // Older records keep whatever the router sent.
  await record(ta, name.toUpperCase(), '100.66.1.1', 10);
  await record(ta, name.toLowerCase(), '100.66.1.2', 20);
  await record(ta, name, '100.66.1.3', 30);
  await record(ta, `${name}x`, '100.66.1.9', 5); // another login
  await record(tb, name.toUpperCase(), '100.66.2.1', 1);
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

describe('history of a login written in mixed case', () => {
  it('sessions include every capitalization, linked to the subscriber, and page in order', async () => {
    const all = await sessions(ispA, subA);
    expect(ips(all)).toEqual(['100.66.1.1', '100.66.1.2', '100.66.1.3']);
    expect((all.body.items as { subscriberId: string }[]).map((x) => x.subscriberId)).toEqual(
      Array(3).fill(subA.toHexString()),
    );
    const first = await sessions(ispA, subA, '?limit=2');
    const next = await sessions(
      ispA,
      subA,
      `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor as string)}`,
    );
    expect([...ips(first), ...ips(next)]).toEqual(ips(all));
  });

  it('login log includes every capitalization, newest first', async () => {
    expect(reasons(await logins(ispA, subA))).toEqual(['100.66.1.1', '100.66.1.2', '100.66.1.3']);
    expect(reasons(await logins(ispA, subA, '?limit=1'))).toEqual(['100.66.1.1']);
  });

  it('keeps the same username in another ISP separate', async () => {
    expect(ips(await sessions(ispB, subB))).toEqual(['100.66.2.1']);
    expect(reasons(await logins(ispB, subB))).toEqual(['100.66.2.1']);
    for (const [client, id] of [
      [ispA, subB],
      [ispB, subA],
    ] as const) {
      expect((await sessions(client, id)).status).toBe(404);
      expect((await logins(client, id)).status).toBe(404);
    }
  });

  it('keeps reseller scope', async () => {
    expect(ips(await sessions(owner, subA))).toHaveLength(3);
    expect(reasons(await logins(owner, subA))).toHaveLength(3);
    expect((await sessions(sibling, subA)).status).toBe(404);
    expect((await logins(sibling, subA)).status).toBe(404);
  });

  it('looks the username up through an index', async () => {
    const tid = await pgTenant(new ObjectId().toHexString(), `casep${run}`);
    const many = `SELECT $1::int, 'u' || g, now() - interval '2 days' FROM generate_series(1, 5000) g`;
    await pgAdmin.query(
      `INSERT INTO radacct (tenant_id, username, acctstarttime, acctsessionid, acctuniqueid, nasipaddress,
                            acctupdatetime, acctstoptime)
       SELECT t, u, at, 'p', md5(u || $2), $3, at, at FROM (${many}) m(t, u, at)`,
      [tid, run, nasIp],
    );
    await pgAdmin.query(
      `INSERT INTO radpostauth (tenant_id, username, authdate, reply, nasipaddress)
       SELECT t, u, at, 'Access-Accept', $2 FROM (${many}) m(t, u, at)`,
      [tid, nasIp],
    );
    try {
      await pgAdmin.query('ANALYZE radacct');
      await pgAdmin.query('ANALYZE radpostauth');
      for (const [table, at] of [
        ['radacct', 'acctstarttime'],
        ['radpostauth', 'authdate'],
      ]) {
        const plan = await pgAdmin.query(
          `EXPLAIN (FORMAT JSON) SELECT * FROM ${table}
            WHERE tenant_id = ${tid} AND lower(username) = lower('U42') AND ${at} >= now() - interval '90 days'
            ORDER BY ${at} DESC LIMIT 50`,
        );
        expect(JSON.stringify(plan.rows)).toMatch(/"Index Cond":"[^"]*lower\(/);
      }
    } finally {
      await pgAdmin.query('DELETE FROM radacct WHERE tenant_id = $1', [tid]);
      await pgAdmin.query('DELETE FROM radpostauth WHERE tenant_id = $1', [tid]);
    }
  });
});
