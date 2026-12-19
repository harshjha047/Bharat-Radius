import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc, OutboxDoc, SubscriberDoc } from '@isp/db-mongo';
import { RESELLER_PERMISSIONS } from '@isp/shared';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { XLSX_MIME } from '../src/subscribers/excel.js';
import { NOT_FOUND } from '../src/subscribers/password-import.js';
import { SubscribersService } from '../src/subscribers/subscribers.js';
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

// Synthetic data only: usernames, passwords and resellers below are made up for the test.
let h: Harness;
let tenant: ObjectId;
let admin: Client;
let accountant: Client;
let resellerUser: Client;
let r1: string;
const S = {} as Record<'a' | 'b' | 'c' | 'mine' | 'isp', ObjectId>;

const PATH = '/api/v1/subscribers/passwords/import';
const xlsx = (rows: (string | number | null)[][], head = ['username', 'pppoe_password']) =>
  writeXlsxFile([head, ...rows] as SheetData).toBuffer();
const upload = (c: Client, file: Buffer, dryRun = false) =>
  c.req('POST', `${PATH}?dryRun=${dryRun}`, file, { 'content-type': XLSX_MIME, 'x-file-name': 'pw.xlsx' });
const passwordOf = async (id: ObjectId) => {
  const s = await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: id });
  return h.crypto.decrypt(s!.pppoePassword!, `subscribers.pppoe:${id.toHexString()}`);
};
const outboxRows = (id: ObjectId) => h.db.collection<OutboxDoc>('outbox').countDocuments({ entityId: id });

beforeAll(async () => {
  h = await startHarness();
  tenant = await seedTenant(h.db, 'pwi', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'a@pwi.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  accountant = await signIn(
    h,
    await seedUser(h, { tenantId: tenant, email: 'acc@pwi.in', roles: [await roleId(h.db, 'Accountant')] }),
  );
  for (const k of ['a', 'b', 'c', 'isp'] as const) S[k] = await seedSubscriber(h, tenant, `pwi.${k}`);
  r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Test Partner', ownerName: 'Owner' })).body.id;
  await h.db
    .collection('resellers')
    .updateOne({ _id: new ObjectId(r1) }, { $set: { permissions: [...RESELLER_PERMISSIONS] } });
  S.mine = await seedSubscriber(h, tenant, 'pwi.mine');
  await h.db
    .collection('subscribers')
    .updateOne({ _id: S.mine }, { $set: { resellerId: new ObjectId(r1), ancestors: [new ObjectId(r1)] } });
  const u = await seedUser(h, {
    tenantId: tenant,
    email: 'owner@pwi.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(r1) } });
  resellerUser = await signIn(h, u);
});
afterAll(() => h?.close());

describe('bulk PPPoE password change (Excel)', () => {
  it('dry run returns counts only, never a password, and changes nothing', async () => {
    const r = await upload(
      admin,
      await xlsx([
        ['pwi.a', 'Fresh-Pass-1'],
        ['PWI.B', 'Fresh-Pass-2'],
      ]),
      true,
    );
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      status: 'validated',
      counts: { read: 2, valid: 2, changed: 0 },
      errors: [],
      errorsTruncated: false,
    });
    expect(JSON.stringify(r.body)).not.toMatch(/Fresh-Pass/);
    expect(await passwordOf(S.a)).toBe('seeded-pw');
    expect(await outboxRows(S.a)).toBe(0);
  });

  it('any problem rejects the whole file; errors name row and column, never the value', async () => {
    const before = await h.db.collection('outbox').countDocuments();
    const r = await upload(
      admin,
      await xlsx([
        ['pwi.a', 'Good-Pass-1'],
        ['no.such.user', 'Good-Pass-2'],
        ['PWI.A', 'Good-Pass-3'],
        ['pwi.b', 'has space'],
        ['pwi.c', 'abc'],
        ['', 'Orphan-Pass-9'],
        ['pwi.isp', null],
      ]),
    );
    expect(r.body.status).toBe('rejected');
    expect(r.body.counts).toEqual({ read: 7, valid: 1, changed: 0 });
    expect(r.body.errors).toEqual([
      { row: 3, column: 'username', message: NOT_FOUND },
      { row: 4, column: 'username', message: 'Same username as row 2' },
      { row: 5, column: 'pppoe_password', message: '4-64 characters, no spaces' },
      { row: 6, column: 'pppoe_password', message: '4-64 characters, no spaces' },
      { row: 7, column: 'username', message: 'Required' },
      { row: 8, column: 'pppoe_password', message: 'Required' },
    ]);
    expect(JSON.stringify(r.body)).not.toMatch(/Good-Pass|has space|Orphan-Pass|no\.such\.user/);
    expect(await passwordOf(S.a)).toBe('seeded-pw');
    expect(await h.db.collection('outbox').countDocuments()).toBe(before);
  });

  it('commit: every password through the normal path (encrypted, version bump, RADIUS sync) and audited without values', async () => {
    const r = await upload(
      admin,
      await xlsx([
        ['pwi.a', 'Commit-Pass-1'],
        ['pwi.b', 'Commit-Pass-2'],
      ]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'done', counts: { read: 2, valid: 2, changed: 2 } });
    expect(await passwordOf(S.a)).toBe('Commit-Pass-1');
    expect(await passwordOf(S.b)).toBe('Commit-Pass-2');
    const doc = await h.db.collection<SubscriberDoc>('subscribers').findOne({ _id: S.a });
    expect(doc).toMatchObject({ version: 1, syncStatus: 'pending' });
    expect(JSON.stringify(doc)).not.toContain('Commit-Pass-1');
    expect(await h.db.collection<OutboxDoc>('outbox').findOne({ entityId: S.a })).toMatchObject({
      entity: 'subscriber',
      status: 'pending',
    });
    expect((await h.db.collection<OutboxDoc>('outbox').findOne({ entityId: S.a }))?.coa).toBeUndefined();
    // The panel reveal shows the new password (same encryption as PATCH).
    expect(
      (await admin.req('GET', `/api/v1/subscribers/${S.b.toHexString()}/password`)).body.pppoePassword,
    ).toBe('Commit-Pass-2');

    const audit = h.db.collection<AuditLogDoc>('audit_logs');
    const batch = await audit.find({ action: 'subscriber.password_import' }).toArray();
    expect(batch.at(-1)?.after).toMatchObject({ fileName: 'pw.xlsx', status: 'done' });
    const each = await audit.find({ action: 'subscriber.password_change' }).toArray();
    expect(each.map((e) => e.entity.id).sort()).toEqual([S.a.toHexString(), S.b.toHexString()].sort());
    expect(each[0]!.after).toMatchObject({ change: 'password changed by import' });
    const all = JSON.stringify(await audit.find({}).toArray());
    expect(all).not.toMatch(/Commit-Pass|Fresh-Pass|Good-Pass/);
  });

  it('ends password learning exactly like one edit: state set, learned cleared, epoch bumped', async () => {
    const col = h.db.collection<SubscriberDoc>('subscribers');
    const viaBulk = await seedSubscriber(h, tenant, 'pwi.end.bulk');
    const viaEdit = await seedSubscriber(h, tenant, 'pwi.end.edit');
    const learnedState = {
      passwordState: 'learned' as const,
      learnEpoch: 2,
      learned: { at: new Date(), mac: 'AA:BB:CC:00:00:01', mode: 'trust_first' as const },
    };
    await col.updateMany({ _id: { $in: [viaBulk, viaEdit] } }, { $set: learnedState });
    const bulk = await upload(admin, await xlsx([['pwi.end.bulk', 'Bulk-End-1']]));
    expect(bulk.body.status, JSON.stringify(bulk.body)).toBe('done');
    const one = await admin.req('PATCH', `/api/v1/subscribers/${viaEdit.toHexString()}`, {
      pppoePassword: 'Edit-End-1',
    });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    const [b, e] = await Promise.all([col.findOne({ _id: viaBulk }), col.findOne({ _id: viaEdit })]);
    for (const d of [b!, e!]) {
      expect(d.passwordState).toBeUndefined();
      expect(d.learned).toBeUndefined();
      expect(d.learnEpoch).toBe(3);
    }
  });

  it('needs the same permission as a password change (subscribers.write)', async () => {
    expect((await upload(accountant, await xlsx([['pwi.c', 'Denied-Pass-1']]), true)).status).toBe(403);
  });

  it('at most 5,000 rows', async () => {
    const rows = Array.from({ length: 5001 }, (_, i) => [`cap.${i}`, 'Cap-Pass-1']);
    const r = await upload(admin, await xlsx(rows), true);
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/5000 rows/);
  });

  it('a file without the two columns is refused', async () => {
    const r = await upload(admin, await xlsx([['pwi.c', 'X-Pass-1']], ['user', 'password']), true);
    expect(r.status).toBe(400);
  });

  it('a reseller changes only its own customers; others read as unknown', async () => {
    const out = await upload(
      resellerUser,
      await xlsx([
        ['pwi.mine', 'Res-Pass-1'],
        ['pwi.isp', 'Res-Pass-2'],
      ]),
    );
    expect(out.body.status).toBe('rejected');
    expect(out.body.errors).toEqual([{ row: 3, column: 'username', message: NOT_FOUND }]);
    expect(await passwordOf(S.isp)).toBe('seeded-pw');
    expect(await passwordOf(S.mine)).toBe('seeded-pw');
    const ok = await upload(resellerUser, await xlsx([['pwi.mine', 'Res-Pass-1']]));
    expect(ok.body.status, JSON.stringify(ok.body)).toBe('done');
    expect(await passwordOf(S.mine)).toBe('Res-Pass-1');
  });

  it('a subscriber changed meanwhile aborts the whole batch (nothing changed)', async () => {
    const subs = h.app.get(SubscribersService);
    const col = h.db.collection<SubscriberDoc>('subscribers');
    const [c, isp] = await Promise.all([col.findOne({ _id: S.c }), col.findOne({ _id: S.isp })]);
    await col.updateOne({ _id: S.isp }, { $inc: { version: 1 } }); // someone edited it after the read
    const ctx = {
      tenantId: tenant,
      userId: new ObjectId(),
      scope: { kind: 'tenant', tenantId: tenant },
    } as never;
    await expect(
      subs.setPasswords(
        ctx,
        [
          { cur: c!, password: 'Race-Pass-1' },
          { cur: isp!, password: 'Race-Pass-2' },
        ],
        { change: 'password changed by import', fileName: 'race.xlsx' },
      ),
    ).rejects.toThrow(/changed at the same time/);
    // The per-subscriber audit entries are in the same transaction: none were written.
    expect(await h.db.collection('audit_logs').countDocuments({ 'after.fileName': 'race.xlsx' })).toBe(0);
    expect(await passwordOf(S.c)).toBe('seeded-pw');
    expect(await passwordOf(S.isp)).toBe('seeded-pw');
    expect(await outboxRows(S.c)).toBe(0);
  });

  it('the reseller app API mirrors it', async () => {
    const { key } = await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Partner app',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/integrations/reseller/customers/passwords/import?dryRun=true',
      headers: {
        host: HOST,
        authorization: `Bearer ${key}`,
        'x-reseller-id': r1,
        'x-actor-id': 'agent-1',
        'x-actor-name': 'Agent',
        'content-type': XLSX_MIME,
      },
      payload: await xlsx([
        ['pwi.mine', 'Api-Pass-1'],
        ['pwi.a', 'Api-Pass-2'],
      ]),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({ status: 'rejected', counts: { read: 2, valid: 1 } });
    expect(body.errors).toEqual([{ row: 3, column: 'username', message: NOT_FOUND }]);
    expect(res.body).not.toMatch(/Api-Pass/);
  });
});
