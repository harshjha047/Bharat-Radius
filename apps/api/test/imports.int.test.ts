import readXlsxFile from 'read-excel-file/node';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ImportBatchDoc, ImportRowDoc } from '@isp/db-mongo';
import { COLUMNS, XLSX_MIME } from '../src/subscribers/excel.js';
import {
  roleId,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

let h: Harness;
let admin: Client;
let support: Client;

const header = COLUMNS.map((c) => c.key);
/** Each row gets its own synthetic phone unless one is given (a phone on 2+ rows rejects the file). */
let seq = 0;
const row = (o: Record<string, string | number>) => {
  const r: Record<string, string | number> = { phone: String(9876500000 + ++seq), ...o };
  return COLUMNS.map((c) => r[c.key] ?? null);
};
const base = {
  name: 'Import User',
  address_line1: 'x',
  city: 'Noida',
  state: 'UP',
  pincode: '201301',
};
const xlsx = (rows: (string | number | null)[][]) => writeXlsxFile([header, ...rows] as SheetData).toBuffer();
const upload = (c: Client, file: Buffer, query = '') =>
  c.req('POST', `/api/v1/subscribers/import${query}`, file, {
    'content-type': XLSX_MIME,
    'x-file-name': 'list.xlsx',
  });

beforeAll(async () => {
  h = await startHarness();
  const t = await seedTenant(h.db, 'imp', 'new.example.test');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: t,
      email: 'a@imp.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 's@imp.in', roles: [await roleId(h.db, 'Support')] }),
  );
  await admin.req('POST', '/api/v1/plans', {
    name: 'Home 50',
    downloadKbps: 50_000,
    uploadKbps: 20_000,
    pricePaise: 1,
  });
  await admin.req('POST', '/api/v1/subscribers', {
    username: 'existing',
    name: 'Old',
    phone: '9876511111',
    address: { line1: 'x', city: 'Noida', state: 'UP', pincode: '201301' },
  });
});
afterAll(() => h?.close());

describe('Excel import / export', () => {
  it('template downloads as xlsx with the ISP’s plans', async () => {
    const r = await admin.req('GET', '/api/v1/subscribers/import/template');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe(XLSX_MIME);
    const sheets = await readXlsxFile(r.raw);
    expect(sheets[1]!.data[1]![0]).toBe('Home 50');
  });

  it('dry run reports problems per row and writes nothing', async () => {
    const file = await xlsx([
      row({ ...base, username: 'new1', plan: 'Home 50', expires_on: '2099-01-31' }),
      row({ ...base, username: 'existing' }),
    ]);
    const r = await upload(admin, file, '?dryRun=true');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'validated', counts: { read: 2, valid: 1 }, id: null });
    expect(r.body.errors).toEqual([{ row: 3, column: 'username', message: 'Already used by a subscriber' }]);
    expect(await h.db.collection('import_batches').countDocuments()).toBe(0);
  });

  it('a file with any problem is rejected whole (skipInvalid is ignored); a clean file is queued with encrypted passwords', async () => {
    const good = [
      row({
        ...base,
        username: 'new1',
        plan: 'Home 50',
        expires_on: '2099-01-31',
        pppoe_password: 'plain-secret-1',
      }),
      row({ ...base, username: 'new2' }),
    ];
    const file = await xlsx([...good, row({ ...base, username: 'existing' })]);
    expect((await upload(admin, file)).body.status).toBe('rejected');
    const skip = await upload(admin, file, '?skipInvalid=true');
    expect(skip.status).toBe(200);
    expect(skip.body).toMatchObject({ status: 'rejected', id: null, counts: { read: 3, valid: 2 } });
    expect(await h.db.collection('import_batches').countDocuments()).toBe(0);
    expect(await h.db.collection('import_rows').countDocuments()).toBe(0);

    const r = await upload(admin, await xlsx(good));
    expect(r.body).toMatchObject({ status: 'queued', counts: { read: 2, valid: 2, created: 0 }, errors: [] });
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) })
      .toArray();
    expect(rows.map((x) => x.row)).toEqual([2, 3]);
    expect(JSON.stringify(rows)).not.toContain('plain-secret-1');
    expect(h.crypto.decrypt(rows[0]!.input.pppoePassword!, `import_rows:${rows[0]!._id.toHexString()}`)).toBe(
      'plain-secret-1',
    );

    const status = await admin.req('GET', `/api/v1/subscribers/imports/${r.body.id}`);
    expect(status.body).toMatchObject({ status: 'queued', fileName: 'list.xlsx' });
    const report = await admin.req('GET', `/api/v1/subscribers/imports/${r.body.id}/errors`);
    const problems = await readXlsxFile(report.raw);
    expect(problems[0]!.data).toHaveLength(1); // header only: a queued file had no problems
    expect((await admin.req('GET', '/api/v1/subscribers/imports')).body).toHaveLength(1);
  });

  it('only form-free uploads of the xlsx type are accepted, and only by permitted staff', async () => {
    const file = await xlsx([row({ ...base, username: 'zzz' })]);
    expect(
      (await support.req('POST', '/api/v1/subscribers/import', file, { 'content-type': XLSX_MIME })).status,
    ).toBe(403);
    expect(
      (
        await admin.req('POST', '/api/v1/subscribers/import', file, {
          'content-type': 'application/octet-stream',
        })
      ).status,
    ).toBe(415);
  });

  it('export streams every subscriber without passwords; support may not export', async () => {
    const r = await admin.req('GET', '/api/v1/subscribers/export');
    expect(r.status).toBe(200);
    const [sheet] = await readXlsxFile(r.raw);
    expect(sheet!.data[0]).toContain('customer_no');
    expect(sheet!.data[0]).not.toContain('pppoe_password');
    expect(sheet!.data[0]).toContain('reseller_code');
    expect(sheet!.data.slice(1).map((x) => x[0])).toEqual(['existing']);
    expect((await support.req('GET', '/api/v1/subscribers/export')).status).toBe(403);
  });

  it('status, created_on and activated_on are validated and carried to the queued rows', async () => {
    const bad = await xlsx([
      row({ ...base, username: 'mig.bad1', status: 'paused' }),
      row({ ...base, username: 'mig.bad2', created_on: '31-02-2024' }),
      row({ ...base, username: 'mig.bad3', created_on: '01-01-2099' }),
      row({ ...base, username: 'mig.bad4', created_on: '10-05-2024', activated_on: '09-05-2024' }),
    ]);
    expect((await upload(admin, bad, '?dryRun=true')).body.errors).toEqual([
      {
        row: 2,
        column: 'status',
        message:
          'Use active, inactive, new, "new - activation pending", suspended, disabled, terminated, expired or "no package"',
      },
      { row: 3, column: 'created_on', message: 'Use DD-MM-YYYY (or YYYY-MM-DD)' },
      { row: 4, column: 'created_on', message: 'Cannot be in the future' },
      { row: 5, column: 'activated_on', message: 'Cannot be before created_on' },
    ]);
    const r = await upload(
      admin,
      await xlsx([
        row({
          ...base,
          username: 'mig.ok',
          status: 'Suspended',
          created_on: '10-05-2024',
          activated_on: '2024-05-12',
        }),
        row({ ...base, username: 'mig.plain' }),
      ]),
    );
    expect(r.body.status, JSON.stringify(r.body)).toBe('queued');
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) }, { sort: { row: 1 } })
      .toArray();
    expect(rows[0]!.input).toMatchObject({
      status: 'suspended',
      createdAt: new Date('2024-05-09T18:30:00Z'),
      activatedAt: new Date('2024-05-11T18:30:00Z'),
    });
    expect(rows[1]!.input).toMatchObject({ status: 'active' });
    expect(rows[1]!.input.createdAt).toBeUndefined();
    expect(rows[1]!.input.activatedAt).toBeUndefined();
  });

  it('a phone shared by 2+ rows is allowed: the file imports; each number listed once as info', async () => {
    const r = await upload(
      admin,
      await xlsx([
        row({ ...base, username: 'ph.one', phone: '9000000011' }),
        row({ ...base, username: 'ph.two' }),
        row({ ...base, username: 'ph.three', phone: '+91 90000 00011' }),
        row({ ...base, username: 'ph.four', phone: '09000000011' }),
      ]),
    );
    expect(r.body).toMatchObject({ status: 'queued', counts: { read: 4, valid: 4 }, errors: [] });
    expect(r.body.info).toEqual([{ row: 2, message: 'Phone +919000000011 is shared by rows 2, 4, 5' }]);
    // A shared phone never softens the other checks: a duplicate username still rejects the whole file.
    const dup = await upload(
      admin,
      await xlsx([
        row({ ...base, username: 'ph.five', phone: '9000000012' }),
        row({ ...base, username: 'ph.five', phone: '9000000012' }),
      ]),
    );
    expect(dup.body, JSON.stringify(dup.body)).toMatchObject({ status: 'rejected', id: null });
    expect(dup.body.errors.some((e: { column?: string }) => e.column === 'username')).toBe(true);
    // Not checked against existing subscribers: "existing" already has this number.
    const ok = await upload(
      admin,
      await xlsx([row({ ...base, username: 'ph.same.as.existing', phone: '9876511111' })]),
      '?dryRun=true',
    );
    expect(ok.body.errors).toEqual([]);
  });

  it('a row with only a plan and no username is ignored and reported as info', async () => {
    const r = await upload(
      admin,
      await xlsx([
        row({ ...base, username: 'info.ok' }),
        COLUMNS.map((c) => (c.key === 'plan' ? 'Home 50' : null)),
      ]),
      '?dryRun=true',
    );
    expect(r.body).toMatchObject({ status: 'validated', counts: { read: 1, valid: 1 }, errors: [] });
    expect(r.body.info).toEqual([{ row: 3, message: 'Row 3 ignored: no username' }]);
  });

  it('new and inactive statuses are accepted (new without plan or expiry) and carried to the queued rows', async () => {
    const r = await upload(
      admin,
      await xlsx([
        row({ ...base, username: 'st.new', status: 'New - activation pending' }),
        row({ ...base, username: 'st.new2', status: 'NEW' }),
        row({
          ...base,
          username: 'st.inactive',
          status: 'Inactive',
          plan: 'Home 50',
          expires_on: '2027-01-31',
        }),
        row({ ...base, username: 'st.terminated', status: 'Terminated' }),
      ]),
    );
    expect(r.body.status, JSON.stringify(r.body)).toBe('queued');
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) }, { sort: { row: 1 } })
      .toArray();
    expect(rows.map((x) => [x.input.username, x.input.status, !!x.input.planId])).toEqual([
      ['st.new', 'new', false],
      ['st.new2', 'new', false],
      ['st.inactive', 'inactive', true],
      ['st.terminated', 'terminated', false],
    ]);
  });

  it('batches are per ISP', async () => {
    const b = await h.db.collection<ImportBatchDoc>('import_batches').findOne({});
    const other = await seedTenant(h.db, 'imp2');
    const c = await signIn(
      h,
      await seedUser(h, {
        tenantId: other,
        email: 'a@imp2.in',
        roles: [await roleId(h.db, 'ISP Admin')],
        totp: true,
      }),
      'imp2',
    );
    expect((await c.req('GET', `/api/v1/subscribers/imports/${b!._id.toHexString()}`)).status).toBe(404);
    expect((await c.req('GET', '/api/v1/subscribers/imports')).body).toEqual([]);
  });
});

describe('reseller bulk import (switched on by the ISP, top level only)', () => {
  let l1: string;
  let l2: string;
  let r1: Client;
  let r2: Client;
  const R = '/api/v1/resellers';
  const can = async (c: Client) =>
    ((await c.req('GET', '/api/v1/auth/me')).body.permissions as string[]).includes('imports.run');
  const resellerUser = async (email: string, resellerId: string) => {
    const tenantId = (await h.db.collection('resellers').findOne({ _id: new ObjectId(resellerId) }))!
      .tenantId;
    const u = await seedUser(h, {
      tenantId,
      email,
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db
      .collection('users')
      .updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(resellerId) } });
    return signIn(h, u);
  };

  beforeAll(async () => {
    l1 = (await admin.req('POST', R, { name: 'Xtreme Fiber', ownerName: 'Tana' })).body.id;
    l2 = (await admin.req('POST', R, { parentId: l1, name: 'Seppa POP', ownerName: 'Nima' })).body.id;
    r1 = await resellerUser('owner@l1.imp', l1);
    r2 = await resellerUser('owner@l2.imp', l2);
    await selectPlans(h.db, [l1, l2], ['Home 50']);
  });

  it('is off by default: no permission, uploads refused', async () => {
    expect((await admin.req('GET', `${R}/${l1}`)).body.importEnabled).toBe(false);
    expect(await can(r1)).toBe(false);
    expect((await upload(r1, await xlsx([row({ ...base, username: 'r1.a' })]))).status).toBe(403);
  });

  it('only ISP staff switch it, and only for resellers directly under the ISP', async () => {
    expect((await r1.req('PATCH', `${R}/${l2}`, { importEnabled: true })).status).toBe(403);
    expect((await admin.req('PATCH', `${R}/${l2}`, { importEnabled: true })).status).toBe(400);
    const on = await admin.req('PATCH', `${R}/${l1}`, { importEnabled: true });
    expect(on.status).toBe(200);
    expect(on.body.importEnabled).toBe(true);
  });

  it('the reseller imports its own customers; sub-resellers cannot', async () => {
    expect(await can(r1)).toBe(true);
    expect(await can(r2)).toBe(false);
    expect((await upload(r2, await xlsx([row({ ...base, username: 'r2.a' })]))).status).toBe(403);

    const t = await r1.req('GET', '/api/v1/subscribers/import/template');
    expect(t.status).toBe(200);
    const r = await upload(
      r1,
      await xlsx([row({ ...base, username: 'r1.a', plan: 'Home 50', expires_on: '2099-01-31' })]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe('queued');
    const batch = await h.db
      .collection<ImportBatchDoc>('import_batches')
      .findOne({ _id: new ObjectId(r.body.id) });
    expect(String(batch!.resellerId)).toBe(l1);

    const mine = (await r1.req('GET', '/api/v1/subscribers/imports')).body as { id: string }[];
    expect(mine.map((b) => b.id)).toEqual([r.body.id]);
    expect(
      (await admin.req('GET', '/api/v1/subscribers/imports')).body.map((b: { id: string }) => b.id),
    ).toContain(r.body.id);
    const isp = await h.db
      .collection<ImportBatchDoc>('import_batches')
      .findOne({ resellerId: { $exists: false } });
    expect((await r1.req('GET', `/api/v1/subscribers/imports/${isp!._id.toHexString()}`)).status).toBe(404);
    expect((await r1.req('GET', '/api/v1/subscribers/export')).status).toBe(403);
  });

  it('reseller_code puts rows under the reseller’s own sub-resellers; any other code is refused', async () => {
    const code = async (id: string) => (await admin.req('GET', `${R}/${id}`)).body.code as string;
    const other = (await admin.req('POST', R, { name: 'Other Partner', ownerName: 'Om' })).body.id;
    const paused = (await admin.req('POST', R, { parentId: l1, name: 'Paused POP', ownerName: 'Pa' })).body
      .id;
    await h.db
      .collection('resellers')
      .updateOne({ _id: new ObjectId(paused) }, { $set: { status: 'suspended' } });
    const [c1, c2, cOther, cPaused] = await Promise.all([l1, l2, other, paused].map(code));
    const file = await xlsx([
      row({
        ...base,
        username: 'r1.sub',
        plan: 'Home 50',
        expires_on: '2099-01-31',
        reseller_code: c2!.toLowerCase(),
      }),
      row({ ...base, username: 'r1.self', reseller_code: c1! }),
      row({ ...base, username: 'r1.empty' }),
      row({ ...base, username: 'r1.other', reseller_code: cOther! }),
      row({ ...base, username: 'r1.paused', reseller_code: cPaused! }),
      row({ ...base, username: 'r1.nope', reseller_code: 'R-9999' }),
    ]);
    const dry = await upload(r1, file, '?dryRun=true');
    expect(dry.body.counts).toEqual({ read: 6, valid: 3, created: 0, failed: 0 });
    expect(dry.body.errors).toEqual([
      { row: 5, column: 'reseller_code', message: `No reseller with code ${cOther} under you` },
      { row: 6, column: 'reseller_code', message: `Paused POP (${cPaused}) is suspended` },
      { row: 7, column: 'reseller_code', message: 'No reseller with code R-9999 under you' },
    ]);
    const before = await h.db.collection('import_rows').countDocuments();
    expect((await upload(r1, file, '?skipInvalid=true')).body.status).toBe('rejected');
    expect(await h.db.collection('import_rows').countDocuments()).toBe(before);
    const r = await upload(
      r1,
      await xlsx([
        row({
          ...base,
          username: 'r1.sub',
          plan: 'Home 50',
          expires_on: '2099-01-31',
          reseller_code: c2!.toLowerCase(),
        }),
        row({ ...base, username: 'r1.self', reseller_code: c1! }),
        row({ ...base, username: 'r1.empty' }),
      ]),
    );
    expect(r.body.status, JSON.stringify(r.body)).toBe('queued');
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) }, { sort: { row: 1 } })
      .toArray();
    expect(rows.map((x) => [x.input.username, String(x.resellerId), x.ancestors?.map(String)])).toEqual([
      ['r1.sub', l2, [l1, l2]],
      ['r1.self', l1, [l1]],
      ['r1.empty', l1, [l1]],
    ]);
  });

  it('only plans assigned to the reseller are listed and accepted', async () => {
    const plan = await h.db.collection('plans').findOne({ name: 'Home 50' });
    await h.db
      .collection('reseller_rates')
      .updateOne({ buyerId: new ObjectId(l1), planId: plan!._id }, { $set: { active: false } });
    try {
      const sheets = await readXlsxFile((await r1.req('GET', '/api/v1/subscribers/import/template')).raw);
      expect(sheets[1]!.data.slice(1).map((x) => x[0])).not.toContain('Home 50');
      const names = (await r1.req('GET', '/api/v1/plans')).body.items.map((p: { name: string }) => p.name);
      expect(names).not.toContain('Home 50');
      expect(
        (await admin.req('GET', '/api/v1/plans')).body.items.map((p: { name: string }) => p.name),
      ).toContain('Home 50');
      const c2 = (await admin.req('GET', `${R}/${l2}`)).body.code as string;
      const dry = await upload(
        r1,
        await xlsx([
          row({ ...base, username: 'r1.unassigned', plan: 'Home 50', expires_on: '2099-01-31' }),
          row({
            ...base,
            username: 'r1.sub.unassigned',
            plan: 'Home 50',
            expires_on: '2099-01-31',
            reseller_code: c2,
          }),
        ]),
        '?dryRun=true',
      );
      expect(dry.body.errors).toEqual([
        { row: 2, column: 'plan', message: 'Plan "Home 50" is not assigned to this customer\'s reseller' },
        { row: 3, column: 'plan', message: 'Plan "Home 50" is not assigned to this customer\'s reseller' },
      ]);
      const isp = await upload(
        admin,
        await xlsx([row({ ...base, username: 'isp.home', plan: 'Home 50', expires_on: '2099-01-31' })]),
        '?dryRun=true',
      );
      expect(isp.body.errors).toEqual([]);
    } finally {
      await selectPlans(h.db, [l1], ['Home 50']);
    }
  });

  it('plans are opt-in: a new plan is hidden until the level above assigns it', async () => {
    const id = (
      await admin.req('POST', '/api/v1/plans', {
        name: 'Opt In 200',
        downloadKbps: 200_000,
        uploadKbps: 50_000,
        pricePaise: 1,
      })
    ).body.id as string;
    const names = async (c: Client) =>
      (await c.req('GET', '/api/v1/plans')).body.items.map((p: { name: string }) => p.name) as string[];
    const assigned = async (c: Client, rid: string) =>
      (await c.req('GET', `${R}/${rid}/rates`)).body.items.find(
        (x: { planId: string }) => x.planId === id,
      ) as { active: boolean } | undefined;
    expect(await names(r1)).not.toContain('Opt In 200');
    expect((await assigned(admin, l1))?.active).toBe(false);
    // The parent cannot pass down a plan it does not have.
    expect(await assigned(r1, l2)).toBeUndefined();
    expect((await r1.req('PUT', `${R}/${l2}/rates`, { rates: [{ planId: id, active: true }] })).status).toBe(
      400,
    );

    const put = await admin.req('PUT', `${R}/${l1}/rates`, { rates: [{ planId: id, active: true }] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await names(r1)).toContain('Opt In 200');
    expect(await names(r2)).not.toContain('Opt In 200');
    expect((await r1.req('PUT', `${R}/${l2}/rates`, { rates: [{ planId: id, active: true }] })).status).toBe(
      200,
    );
    expect(await names(r2)).toContain('Opt In 200');
    // Ticking a plan does not pin its wallet price.
    const row = await h.db
      .collection('reseller_rates')
      .findOne({ buyerId: new ObjectId(l1), planId: new ObjectId(id) });
    expect(row!.walletPricePaise).toBeUndefined();
  });

  it('ISP staff may use any reseller’s code; empty = direct ISP customer', async () => {
    const c2 = (await admin.req('GET', `${R}/${l2}`)).body.code as string;
    const r = await upload(
      admin,
      await xlsx([
        row({ ...base, username: 'isp.sub', reseller_code: c2 }),
        row({ ...base, username: 'isp.direct' }),
      ]),
    );
    expect(r.body.status, JSON.stringify(r.body)).toBe('queued');
    const rows = await h.db
      .collection<ImportRowDoc>('import_rows')
      .find({ batchId: new ObjectId(r.body.id) }, { sort: { row: 1 } })
      .toArray();
    expect(rows.map((x) => [x.input.username, x.resellerId ? String(x.resellerId) : null])).toEqual([
      ['isp.sub', l2],
      ['isp.direct', null],
    ]);
  });

  it('switching it off takes the permission away at once', async () => {
    expect((await admin.req('PATCH', `${R}/${l1}`, { importEnabled: false })).body.importEnabled).toBe(false);
    expect(await can(r1)).toBe(false);
    expect((await upload(r1, await xlsx([row({ ...base, username: 'r1.b' })]))).status).toBe(403);
  });
});
