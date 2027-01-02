import { randomBytes } from 'node:crypto';
import readXlsxFile from 'read-excel-file/node';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc, ImportRowDoc, OutboxDoc, ResellerDoc, SubscriberDoc } from '@isp/db-mongo';
import { COLUMNS, XLSX_MIME } from '../src/subscribers/excel.js';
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

// Moving a reseller's customers in safely. Needs PostgreSQL (RADIUS_DB_URL, RADIUS_ADMIN_URL). Synthetic data only.
let h: Harness;
let pgAdmin: pg.Pool;
let tenant: ObjectId;
let tid: number;
let admin: Client;
let support: Client;
let owner: Client;
let other: Client;
const R = {} as Record<'r1' | 'r2', { id: string; code: string }>;
const run = randomBytes(3).toString('hex');
const oct = Number.parseInt(run.slice(0, 2), 16);
const NAS = { r1: `198.19.${oct}.7`, r2: `198.19.${oct}.8` };
const subs = () => h.db.collection<SubscriberDoc>('subscribers');
const W = (id = R.r1.id) => `/api/v1/resellers/${id}/password-learning`;

let n = 0;
const sheet = (rows: Record<string, string>[]) =>
  writeXlsxFile([
    COLUMNS.map((c) => c.key),
    ...rows.map((o) => {
      const r: Record<string, string> = {
        name: 'Move Test',
        phone: String(9100000000 + ++n),
        address_line1: '12 Test Road',
        city: 'Noida',
        state: 'UP',
        pincode: '201301',
        ...o,
      };
      return COLUMNS.map((c) => r[c.key] ?? null);
    }),
  ] as SheetData).toBuffer();
const upload = async (c: Client, rows: Record<string, string>[], query = '') =>
  c.req('POST', `/api/v1/subscribers/import?${query}`, await sheet(rows), {
    'content-type': XLSX_MIME,
    'x-file-name': 'move.xlsx',
  });

/** A customer of a reseller, in MongoDB and PostgreSQL. */
async function customer(name: string, r: 'r1' | 'r2', set: Partial<SubscriberDoc> = {}) {
  const user = `${name}-${run}`;
  const id = await seedSubscriber(h, tenant, user);
  const rid = new ObjectId(R[r].id);
  const pending = set.passwordState === 'pending';
  await subs().updateOne(
    { _id: id },
    {
      $set: {
        resellerId: rid,
        ancestors: [rid],
        planId: new ObjectId(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...set,
      },
      ...(pending ? { $unset: { pppoePassword: '' as const } } : {}),
    },
  );
  await pgAdmin.query(
    `INSERT INTO subscribers (external_id, tenant_id, username, password_enc, pw_state, reseller_ext)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id.toHexString(), tid, user, pending ? null : Buffer.from('x'), set.passwordState ?? 'set', R[r].id],
  );
  return { id, user };
}
const answered = (user: string, reply: string, reason: string | null = null, nas = NAS.r1, ago = '1 hour') =>
  pgAdmin.query(
    `INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress, authdate)
     VALUES ($1, $2, $3, $4, $5, now() - $6::interval)`,
    [tid, user, reply, reason, nas, ago],
  );

beforeAll(async () => {
  h = await startHarness();
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  tenant = await seedTenant(h.db, `mv${run}`, HOST);
  const staff = async (email: string, role: string, totp = false) =>
    signIn(
      h,
      await seedUser(h, { tenantId: tenant, email, roles: [await roleId(h.db, role)], totp }),
      `mv${run}`,
    );
  admin = await staff('a@mv.in', 'ISP Admin', true);
  support = await staff('s@mv.in', 'Support');
  tid = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [tenant.toHexString(), `mv${run}`],
    )
  ).rows[0]!.id;
  for (const k of ['r1', 'r2'] as const) {
    const r = await admin.req('POST', '/api/v1/resellers', { name: `Partner ${k}`, ownerName: 'O' });
    R[k] = { id: r.body.id, code: r.body.code };
    await pgAdmin.query(
      `INSERT INTO nas (tenant_id, nasname, shortname, secret, reseller_ext) VALUES ($1, $2, $3, 'synthetic-secret', $4)`,
      [tid, NAS[k], `${k}-${run}`, r.body.id],
    );
    const u = await seedUser(h, {
      tenantId: tenant,
      email: `${k}@mv.in`,
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(R[k].id) } });
    const c = await signIn(h, u, `mv${run}`);
    if (k === 'r1') owner = c;
    else other = c;
  }
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

describe('import: learn passwords from the customer’s router', () => {
  it('names the resellers whose window is not open, once each, and imports nothing', async () => {
    const r = await upload(
      admin,
      [
        { username: 'mv.a1', pppoe_password: 'From-Sheet-1', reseller_code: R.r1.code },
        { username: 'mv.a2', pppoe_password: 'From-Sheet-2', reseller_code: R.r1.code },
      ],
      'dryRun=true&pendingPasswords=true',
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.learningClosed).toEqual([{ id: R.r1.id, code: R.r1.code, name: 'Partner r1' }]);
    expect(r.body.counts.valid).toBe(0);
  });

  it('window open: the passwords in the sheet are ignored, even unusable ones, and the customers wait', async () => {
    expect((await admin.req('PUT', W(), { mode: 'confirm' })).status).toBe(200);
    const r = await upload(
      admin,
      [
        { username: 'mv.a1', pppoe_password: 'From-Sheet-1', reseller_code: R.r1.code },
        { username: 'mv.a2', pppoe_password: 'x y', reseller_code: R.r1.code },
        {
          username: 'mv.a3',
          reseller_code: R.r1.code,
          connection_type: 'static',
          static_ip: '100.64.9.9',
          mac_lock: 'AA:BB:CC:00:09:09',
        },
      ],
      'pendingPasswords=true',
    );
    expect(r.body.status, JSON.stringify(r.body)).toBe('queued');
    expect(r.body.learningClosed).toEqual([]);
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) }, { sort: { row: 1 } })
      .toArray();
    // A static IP customer logs in by MAC: nothing to learn.
    expect(rows.map((x) => !!x.input.pppoePassword)).toEqual([false, false, true]);
  });

  it('a direct ISP customer cannot learn: its row says so', async () => {
    const r = await upload(admin, [{ username: 'mv.direct' }], 'dryRun=true&pendingPasswords=true');
    expect(r.body.learningClosed).toEqual([]);
    expect(r.body.errors).toEqual([
      {
        row: 2,
        column: 'reseller_code',
        message: 'Only a reseller’s customers can learn their password. Turn the option off for this file.',
      },
    ]);
  });
});

describe('import with the passwords of the sheet', () => {
  const rows = (k: number, pw: (i: number) => string) =>
    Array.from({ length: k }, (_, i) => ({ username: `mv.w${i}`, pppoe_password: pw(i) }));

  it('more than 5% share one password or use the username: a warning, and a tick is needed', async () => {
    // 2 of 20 share one password, 1 of 20 uses its username: 15%.
    const bad = rows(20, (i) => (i < 2 ? 'Shared-One' : i === 2 ? 'MV.W2' : `Own-Pass-${i}`));
    const dry = await upload(admin, bad, 'dryRun=true');
    expect(dry.body.weakPasswords).toEqual({ rows: 3, shared: 2, username: 1 });
    expect(JSON.stringify(dry.body)).not.toContain('Shared-One');
    const no = await upload(admin, bad);
    expect(no.status).toBe(409);
    expect(JSON.stringify(no.body)).toMatch(/tested/);
    expect((await upload(admin, bad, 'passwordsTested=true')).body.status).toBe('queued');
  });

  it('5% or less: no warning and no tick', async () => {
    const r = await upload(
      admin,
      rows(20, (i) => (i === 0 ? 'mv.w0' : `Own-Pass-${i}`)).map((x) => ({
        ...x,
        username: `${x.username}b`,
      })),
    );
    expect(r.body).toMatchObject({ status: 'queued', weakPasswords: null });
  });
});

describe('learn passwords again', () => {
  const C = {} as Record<string, { id: ObjectId; user: string }>;
  beforeAll(async () => {
    C.never = await customer('never', 'r1');
    C.refused = await customer('refused', 'r1');
    await answered(C.refused.user, 'Access-Reject', 'Wrong password');
    C.in = await customer('in', 'r1');
    // The router may send the name in another case; an old login counts as much as a new one.
    await answered(C.in.user.toUpperCase(), 'Access-Accept', null, NAS.r1, '200 days');
    // Online through the old RADIUS: the router accounts to us too, which is no login here.
    C.session = await customer('session', 'r1');
    await pgAdmin.query(
      `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
       VALUES ($1, $2, $2, $3, $4, now(), now())`,
      [tid, `s-${run}`, C.session.user, NAS.r1],
    );
    C.waiting = await customer('waiting', 'r1', { passwordState: 'pending' });
    C.learned = await customer('learned', 'r1', { passwordState: 'learned' });
    C.suspended = await customer('suspended', 'r1', { status: 'suspended' });
    C.foreign = await customer('foreign', 'r2');
  });

  it('shows the number first: only customers who never logged in here and can log in', async () => {
    const r = await admin.req('GET', `${W()}/again`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ count: 3 });
  });

  it('ISP admins only, and only while the window is open', async () => {
    expect((await owner.req('GET', `${W()}/again`)).status).toBe(403);
    expect((await owner.req('POST', `${W()}/again`)).status).toBe(403);
    expect((await support.req('POST', `${W()}/again`)).status).toBe(403);
    expect((await admin.req('POST', `${W(R.r2.id)}/again`)).status).toBe(409);
    expect((await subs().findOne({ _id: C.foreign!.id }))!.passwordState).toBeUndefined();
  });

  it('resets those, without disconnecting anyone, and never one who logged in here', async () => {
    const before = await subs()
      .find({ _id: { $in: ['in', 'waiting', 'learned', 'suspended'].map((k) => C[k]!.id) } })
      .toArray();
    const r = await admin.req('POST', `${W()}/again`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toEqual({ count: 3 });
    for (const k of ['never', 'refused', 'session']) {
      const d = (await subs().findOne({ _id: C[k]!.id }))!;
      expect(d).toMatchObject({ passwordState: 'pending', learnEpoch: 1 });
      expect(d.pppoePassword).toBeUndefined();
      const o = await h.db.collection<OutboxDoc>('outbox').find({ entityId: d._id }).toArray();
      expect(o).toHaveLength(1);
      expect(o[0]).not.toHaveProperty('coa');
    }
    expect(
      await subs()
        .find({ _id: { $in: before.map((d) => d._id) } })
        .toArray(),
    ).toEqual(before);
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'reseller.password_learn_again' });
    expect(a).toMatchObject({ entity: { id: R.r1.id }, after: { customers: 3 } });
    expect((await admin.req('GET', `${W()}/again`)).body).toEqual({ count: 0 });
  });
});

describe('ready to move', () => {
  const M = (id = R.r1.id) => `/api/v1/resellers/${id}/ready-to-move`;
  beforeAll(async () => {
    await answered(`ghost-${run}`, 'Access-Reject', 'User not found');
    await answered(`GHOST-${run}`, 'Access-Reject', 'User not found', NAS.r1, '5 minutes');
    await answered(`ghost-r2-${run}`, 'Access-Reject', 'User not found', NAS.r2);
    await answered(`never-${run}`, 'Access-Reject', 'User not found');
    await answered(`long-ago-${run}`, 'Access-Reject', 'User not found', NAS.r1, '60 days');
    // Another customer had this name before: its login proves nothing about this one.
    await customer('reused', 'r1');
    await answered(`reused-${run}`, 'Access-Accept', null, NAS.r1, '90 days');
    const now = await customer('now', 'r1');
    await answered(now.user, 'Access-Accept', null, NAS.r1, '-1 minutes');
    // Left to the old RADIUS during the window (reply 0), each after an earlier login here: no longer ready.
    const LEFT = ' - left to the old RADIUS';
    const left = async (name: string, reason: string, set: Partial<SubscriberDoc> = {}, online = false) => {
      const c = await customer(name, 'r1', set);
      await answered(c.user, 'Access-Accept', null, NAS.r1, '-1 minutes');
      await answered(c.user, '0', reason + LEFT, NAS.r1, '-2 minutes');
      if (online)
        await pgAdmin.query(
          `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime)
           VALUES ($1, $2, $2, $3, $4, now(), now())`,
          [tid, `${name}-${run}`, c.user, NAS.r1],
        );
    };
    await left(
      'expired',
      'Subscriber account expired',
      { expiresAt: new Date(Date.now() - 86_400_000) },
      true,
    );
    await left('noplan', 'Account not activated', { status: 'new' });
    await subs().updateOne({ username: `noplan-${run}` }, { $unset: { planId: '' } });
    await left('wrongpw', 'Wrong password', {}, true);
    await left('mac', 'MAC address not allowed', {
      network: { macLock: 'AA:BB:CC:00:00:77' } as SubscriberDoc['network'],
    });
    await answered(`ghost-left-${run}`, '0', 'User not found' + LEFT);
  });
  const names = async (c: Client, list: string) => {
    const r = await c.req('GET', `${M()}?list=${list}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.items.map((i: { username: string }) => i.username).sort();
  };

  it('ready: logged in here or learned; waiting: everyone else, with the reason', async () => {
    expect(await names(owner, 'ready')).toEqual([`learned-${run}`, `now-${run}`]);
    const r = await admin.req('GET', `${M()}?list=waiting`);
    const why = Object.fromEntries(
      r.body.items.map((i: { username: string; note: string }) => [i.username, i.note]),
    );
    expect(why[`waiting-${run}`]).toMatch(/first login/);
    expect(why[`reused-${run}`]).toMatch(/never used here/);
    expect(why[`suspended-${run}`]).toMatch(/suspended/i);
    expect(why[`expired-${run}`]).toBe('Expired here, but online through the old system');
    expect(why[`noplan-${run}`]).toMatch(/^No plan here/);
    expect(why[`wrongpw-${run}`]).toBe('Wrong password here, but online through the old system');
    expect(why[`mac-${run}`]).toMatch(/^MAC address not allowed here/);
    expect(r.body.counts.ready).toBe(2);
    expect(r.body.counts.waiting).toBe(Object.keys(why).length);
  });

  it('unknown: what this reseller’s own routers asked for lately and nobody here has', async () => {
    const r = await owner.req('GET', `${M()}?list=unknown`);
    expect(r.body.items.map((i: { username: string }) => i.username.toLowerCase()).sort()).toEqual([
      `ghost-${run}`,
      `ghost-left-${run}`,
    ]);
    expect(r.body.items[0].id).toBeNull();
    expect(r.body.counts.unknown).toBe(2);
  });

  it('each list downloads as Excel; another reseller sees nothing of it', async () => {
    for (const [list, user] of [
      ['ready', `now-${run}`],
      ['waiting', `waiting-${run}`],
      ['unknown', `ghost-left-${run}`],
    ] as const) {
      const r = await owner.req('GET', `${M()}/export?list=${list}`);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe(XLSX_MIME);
      const cells = (await readXlsxFile(r.raw))[0]!.data.flat();
      expect(cells).toContain(user);
      expect(JSON.stringify(cells)).not.toMatch(/seeded-pw/);
    }
    expect((await other.req('GET', M())).status).toBe(404);
    expect((await other.req('GET', `${M()}/export?list=ready`)).status).toBe(404);
  });
});

describe('check list after an import', () => {
  const P = (id = R.r2.id) => `/api/v1/resellers/${id}/check-list`;
  const addr = (line1: string) => ({
    address: {
      line1,
      city: 'Noida',
      district: 'Gautam Buddha Nagar',
      state: 'UP',
      stateCode: '09',
      pincode: '201301',
    },
  });

  it('a phone on more than 5 customers, and an address that is empty or only the town', async () => {
    for (let i = 0; i < 6; i++)
      await customer(`six${i}`, 'r2', { phone: '+919200000006', ...addr('1 Lane') });
    for (let i = 0; i < 5; i++)
      await customer(`five${i}`, 'r2', { phone: '+919200000005', ...addr('1 Lane') });
    await customer('town', 'r2', { phone: '+919200000001', ...addr('NOIDA, UP - 201301') });
    await customer('blank', 'r2', { phone: '+919200000002', ...addr('-') });
    await customer('fine', 'r2', { phone: '+919200000003', ...addr('Sector 5, Noida') });
    const r = await other.req('GET', P());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const by = Object.fromEntries(
      r.body.items.map((i: { username: string; problems: string[] }) => [i.username, i.problems]),
    );
    expect(by[`six0-${run}`]).toEqual(['Phone used by 6 customers']);
    expect(by[`town-${run}`]).toEqual(['Address is only the town']);
    expect(by[`blank-${run}`]).toEqual(['Address is empty']);
    for (const ok of ['five0', 'fine']) expect(by[`${ok}-${run}`]).toBeUndefined();
  });

  it('the reseller corrects its own customer and the row goes; nothing about the login changes', async () => {
    const town = (await subs().findOne({ username: `town-${run}` }))!;
    const r = await other.req('PATCH', `/api/v1/subscribers/${town._id.toHexString()}`, {
      address: { line1: 'Flat 4, Sector 5', city: 'Noida', state: 'UP', pincode: '201301' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = (await subs().findOne({ _id: town._id }))!;
    expect(after.status).toBe(town.status);
    expect(after.pppoePassword).toEqual(town.pppoePassword);
    const list = await other.req('GET', P());
    expect(JSON.stringify(list.body)).not.toContain(`town-${run}`);
    expect((await owner.req('GET', P())).status).toBe(404);
  });
});

it('the reseller record itself is untouched by all of this', async () => {
  const r = await h.db.collection<ResellerDoc>('resellers').findOne({ _id: new ObjectId(R.r2.id) });
  expect(r!.passwordLearning).toBeUndefined();
});
