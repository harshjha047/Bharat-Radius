import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc, ImportRowDoc, OutboxDoc, SubscriberDoc } from '@isp/db-mongo';
import { COLUMNS, XLSX_MIME } from '../src/subscribers/excel.js';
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

// Synthetic data only. Password learning: docs/design/password-learning.md.
let h: Harness;
let tenant: ObjectId;
let admin: Client;
let support: Client;
let owner: Client;
let r1: string;
let code: string;
const S = {} as Record<'pending' | 'learned' | 'set', ObjectId>;

const W = (id = r1) => `/api/v1/resellers/${id}/password-learning`;
const subs = () => h.db.collection<SubscriberDoc>('subscribers');
const DAY = 86_400_000;

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'pwl', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'a@pwl.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: tenant, email: 's@pwl.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const r = await admin.req('POST', '/api/v1/resellers', { name: 'Migrating Partner', ownerName: 'Owner' });
  r1 = r.body.id;
  code = r.body.code;
  const u = await seedUser(h, {
    tenantId: tenant,
    email: 'owner@pwl.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(r1) } });
  owner = await signIn(h, u);
  for (const k of ['pending', 'learned', 'set'] as const) {
    S[k] = await seedSubscriber(h, tenant, `pwl.${k}`);
    await subs().updateOne(
      { _id: S[k] },
      {
        $set: {
          resellerId: new ObjectId(r1),
          ancestors: [new ObjectId(r1)],
          phone: `+91900000000${k.length}`,
        },
      },
    );
  }
  await subs().updateOne(
    { _id: S.pending },
    { $set: { passwordState: 'pending', learnEpoch: 0 }, $unset: { pppoePassword: '' } },
  );
  await subs().updateOne(
    { _id: S.learned },
    {
      $set: {
        passwordState: 'learned',
        learnEpoch: 0,
        learned: { at: new Date(), mac: 'AA:BB:CC:00:00:01', mode: 'trust_first', nas: '192.0.2.10' },
      },
    },
  );
});
afterAll(() => h?.close());

describe('password learning window (ISP admins only; default 14 days, at most 30)', () => {
  it('starts closed; the reseller can read its own window and lists', async () => {
    const v = await owner.req('GET', W());
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ open: false, mode: null, counts: { pending: 1, learned: 1 } });
  });

  it('only ISP staff with password_learning.manage open it; the length is checked', async () => {
    expect((await owner.req('PUT', W(), { mode: 'confirm' })).status).toBe(403);
    expect((await support.req('PUT', W(), { mode: 'confirm' })).status).toBe(403);
    expect((await admin.req('PUT', W(), { mode: 'confirm', days: 31 })).status).toBe(400);
    expect((await admin.req('PUT', W(), { mode: 'confirm', days: 0 })).status).toBe(400);
  });

  it('opens for 14 days by default, syncs the window to RADIUS and is audited', async () => {
    const before = Date.now();
    const r = await admin.req('PUT', W(), { mode: 'confirm' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ open: true, mode: 'confirm' });
    const until = new Date(r.body.until).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 14 * DAY);
    expect(until).toBeLessThan(Date.now() + 14 * DAY + 1000);
    expect(
      await h.db
        .collection<OutboxDoc>('outbox')
        .countDocuments({ entity: 'learn_window', entityId: new ObjectId(r1) }),
    ).toBe(1);
    const a = await h.db
      .collection<AuditLogDoc>('audit_logs')
      .findOne({ action: 'reseller.password_learning_open' });
    expect(a?.entity.id).toBe(r1);
  });

  it('extending sets a new end (up to 30 days) and may change the mode', async () => {
    const r = await admin.req('PUT', W(), { mode: 'trust_first', days: 30 });
    expect(r.body).toMatchObject({ open: true, mode: 'trust_first' });
    expect(new Date(r.body.until).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
  });

  it('lists pending and learned customers with when, which device and how; never a password', async () => {
    const p = await owner.req('GET', `${W()}/subscribers?state=pending`);
    expect(p.body.items).toEqual([
      expect.objectContaining({ username: 'pwl.pending', state: 'pending', learnedAt: null, mac: null }),
    ]);
    const l = await admin.req('GET', `${W()}/subscribers?state=learned`);
    expect(l.body.items).toEqual([
      expect.objectContaining({ username: 'pwl.learned', mac: 'AA:BB:CC:00:00:01', mode: 'trust_first' }),
    ]);
    expect(JSON.stringify([p.body, l.body])).not.toMatch(/seeded-pw|pppoePassword/);
    const s = await admin.req('GET', `/api/v1/subscribers/${S.pending.toHexString()}`);
    expect(s.body.passwordState).toBe('pending');
    expect((await admin.req('GET', '/api/v1/subscribers/summary')).body.pendingPasswords).toBe(1);
  });

  it('a pending password cannot be revealed', async () => {
    const r = await admin.req('GET', `/api/v1/subscribers/${S.pending.toHexString()}/password`);
    expect(r.status).toBe(409);
  });

  it('reset to pending: ISP only; clears the password, bumps the epoch, disconnects', async () => {
    const path = `/api/v1/subscribers/${S.learned.toHexString()}/password/reset-pending`;
    expect((await owner.req('POST', path)).status).toBe(403);
    const r = await admin.req('POST', path);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const d = await subs().findOne({ _id: S.learned });
    expect(d).toMatchObject({ passwordState: 'pending', learnEpoch: 1 });
    expect(d!.pppoePassword).toBeUndefined();
    expect(d!.learned).toBeUndefined();
    const o = await h.db.collection<OutboxDoc>('outbox').findOne({ entityId: S.learned });
    expect(o?.coa).toEqual({ action: 'disconnect', reason: 'password' });
  });

  it('a password set by staff ends pending', async () => {
    const r = await admin.req('PATCH', `/api/v1/subscribers/${S.learned.toHexString()}`, {
      pppoePassword: 'Staff-Set-1',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.passwordState).toBe('set');
    expect((await subs().findOne({ _id: S.learned }))!.passwordState).toBeUndefined();
  });

  it('Excel import: an empty password becomes pending only for a reseller with an open window', async () => {
    const xlsx = (rows: (string | number | null)[][]) =>
      writeXlsxFile([COLUMNS.map((c) => c.key), ...rows] as SheetData).toBuffer();
    const row = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const base = {
      name: 'Import Pending',
      address_line1: 'x',
      city: 'Noida',
      state: 'UP',
      pincode: '201301',
    };
    const file = await xlsx([
      row({ ...base, username: 'pwl.imp1', phone: '9000000101', reseller_code: code }),
      row({ ...base, username: 'pwl.imp2', phone: '9000000102' }),
    ]);
    const up = (q: string) =>
      admin.req('POST', `/api/v1/subscribers/import${q}`, file, {
        'content-type': XLSX_MIME,
        'x-file-name': 'p.xlsx',
      });
    // Row 3 belongs to the ISP itself (no reseller window).
    const dry = await up('?dryRun=true&pendingPasswords=true');
    expect(dry.body.errors).toEqual([
      {
        row: 3,
        column: 'reseller_code',
        message: 'Only a reseller’s customers can learn their password. Turn the option off for this file.',
      },
    ]);
    const ok = await admin.req(
      'POST',
      '/api/v1/subscribers/import?pendingPasswords=true',
      await xlsx([row({ ...base, username: 'pwl.imp1', phone: '9000000101', reseller_code: code })]),
      { 'content-type': XLSX_MIME, 'x-file-name': 'p.xlsx' },
    );
    expect(ok.body.status, JSON.stringify(ok.body)).toBe('queued');
    const queued = await h.db
      .collection<ImportRowDoc>('import_rows')
      .findOne({ batchId: new ObjectId(ok.body.id) });
    expect(queued!.input.pppoePassword).toBeUndefined();
    // Without the option an empty password is still generated, as before.
    expect((await up('?dryRun=true')).body.errors).toEqual([]);
  });

  it('strict import: with pendingPasswords any problem still rejects the whole file; a shared phone is only a note', async () => {
    const xlsx = (rows: (string | number | null)[][]) =>
      writeXlsxFile([COLUMNS.map((c) => c.key), ...rows] as SheetData).toBuffer();
    const row = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const base = {
      name: 'Strict Pending',
      address_line1: 'x',
      city: 'Noida',
      state: 'UP',
      pincode: '201301',
    };
    const before = await h.db.collection('import_rows').countDocuments();
    const r = await admin.req(
      'POST',
      '/api/v1/subscribers/import?pendingPasswords=true&skipInvalid=true',
      await xlsx([
        row({ ...base, username: 'pwl.strict1', phone: '9000000201', reseller_code: code }),
        row({ ...base, username: 'pwl.strict2', phone: '9000000201', reseller_code: code }),
        row({ ...base, username: 'pwl.strict3', phone: '9000000202', reseller_code: code, pincode: '12' }),
      ]),
      { 'content-type': XLSX_MIME, 'x-file-name': 'p.xlsx' },
    );
    // One bad row still rejects the whole file (skipInvalid ignored); the shared phone is only a note.
    expect(r.body).toMatchObject({ status: 'rejected', id: null });
    expect(r.body.errors).toEqual([expect.objectContaining({ row: 4, column: 'pincode' })]);
    expect(r.body.info).toEqual([{ row: 2, message: 'Phone +919000000201 is shared by rows 2, 3' }]);
    expect(await h.db.collection('import_rows').countDocuments()).toBe(before);
  });

  it('ending the window closes it; pending stays listed; reset then needs an open window', async () => {
    const r = await admin.req('DELETE', W());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ open: false });
    expect(r.body.endedAt).not.toBeNull();
    expect((await admin.req('DELETE', W())).status).toBe(409);
    expect(
      (await admin.req('GET', `${W()}/subscribers?state=pending`)).body.items.length,
    ).toBeGreaterThanOrEqual(1);
    const reset = await admin.req(
      'POST',
      `/api/v1/subscribers/${S.set.toHexString()}/password/reset-pending`,
    );
    expect(reset.status).toBe(409);
  });
});
