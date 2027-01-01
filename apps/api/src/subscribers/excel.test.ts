import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import readXlsxFile from 'read-excel-file/node';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { describe, expect, it } from 'vitest';
import { FieldCrypto } from '@isp/shared';
import { COLUMNS, importStatus, parseDayFirst, SubscriberExcel } from './excel.js';

const T = new ObjectId();
const P = new ObjectId();
const plans = [
  {
    _id: P,
    name: 'Home 50',
    status: 'active',
    billingTypes: ['prepaid', 'postpaid'],
    downloadKbps: 50_000,
    uploadKbps: 20_000,
  },
  {
    _id: new ObjectId(),
    name: 'Old',
    status: 'archived',
    billingTypes: ['prepaid'],
    downloadKbps: 1000,
    uploadKbps: 1000,
  },
];
const existing = [{ username: 'taken', network: { staticIp: '100.64.0.9' } }];
const mongo = {
  db: {
    collection: (name: string) => ({
      find: (f: Record<string, any>) => ({
        toArray: async () => {
          if (name === 'plans') return plans;
          if (f.username)
            return existing.filter((s) =>
              f.username.$in.some((u: string) => u.toLowerCase() === s.username.toLowerCase()),
            );
          return existing.filter((s) => f['network.staticIp']?.$in.includes(s.network.staticIp));
        },
      }),
      findOne: async () => ({ stateCode: '09' }),
    }),
  },
} as any;
const ctx = { tenantId: T, userId: new ObjectId(), scope: { kind: 'tenant', tenantId: T } } as any;
const excel = new SubscriberExcel(mongo, new FieldCrypto(randomBytes(32).toString('base64')), {} as any);

/** Each row gets its own synthetic phone unless one is given (a phone may be on several rows). */
let seq = 0;
const row = (o: Record<string, string | number | Date>) => {
  const r: Record<string, string | number | Date> = { phone: 9876500000 + ++seq, ...o };
  return COLUMNS.map((c) => r[c.key] ?? null);
};
const head = () => COLUMNS.map((c) => (c.required ? `${c.key}*` : c.key));
const base = {
  name: 'A B',
  address_line1: 'x',
  city: 'Noida',
  state: 'UP',
  pincode: 201301,
};

describe('Excel import validation', () => {
  it('template has the columns, plans and help sheets', async () => {
    const sheets = await readXlsxFile(await excel.template(ctx));
    expect(sheets.map((s) => s.sheet)).toEqual(['Subscribers', 'Plans', 'Help']);
    expect(sheets[0]!.data[0]![0]).toBe('username*');
    expect(sheets[1]!.data[1]![0]).toBe('Home 50');
  });

  it('accepts good rows (numbers, dates, MACs normalised) and reports every problem with row and column', async () => {
    const data: SheetData = [
      COLUMNS.map((c) => (c.required ? `${c.key}*` : c.key)),
      row({
        ...base,
        username: 'good1',
        plan: 'home 50',
        expires_on: new Date('2026-12-31T00:00:00Z'),
        mac_lock: 'aa-bb-cc-dd-ee-ff',
        sim_use: 2,
        tags: 'a, b',
      }),
      row({ ...base, username: 'good2', state_code: 7 }),
      [],
      row({ ...base, username: 'x', phone: 123 }),
      row({ ...base, username: 'good1' }),
      row({ ...base, username: 'taken' }),
      row({ ...base, username: 'oldplan', plan: 'Old', expires_on: '2099-01-31' }),
      row({ ...base, username: 'noplan', plan: 'Nope', expires_on: '2099-01-31' }),
      row({ ...base, username: 'ipdup', static_ip: '100.64.0.9' }),
      row({ ...base, username: 'baddate', expires_on: '31/02/2026' }),
      row({ ...base, username: 'dayfirst', expires_on: '12.10.2026' }),
      row({ ...base, username: 'GOOD2' }),
      row({ ...base, username: 'Taken' }),
    ];
    const file = await writeXlsxFile(data, { dateFormat: 'yyyy-mm-dd' }).toBuffer();
    const r = await excel.validate(ctx, file);
    expect(r.read).toBe(12);
    expect(r.valid.map((v) => v.row)).toEqual([2, 3, 12]);
    expect(r.valid[2]!.input.expiresAt?.toISOString()).toBe('2026-10-12T18:29:59.000Z');
    const g1 = r.valid[0]!.input;
    expect(g1).toMatchObject({
      phone: expect.stringMatching(/^\+91987650\d{4}$/),
      planId: P,
      network: { macLock: 'AA:BB:CC:DD:EE:FF', simUse: 2 },
      tags: ['a', 'b'],
    });
    expect(g1.expiresAt?.toISOString()).toBe('2026-12-31T18:29:59.000Z');
    expect(r.valid[1]!.input.address.stateCode).toBe('07');
    const byRow = (n: number) => r.issues.filter((i) => i.row === n).map((i) => i.column);
    expect(byRow(5)).toEqual(expect.arrayContaining(['username', 'phone']));
    expect(byRow(6)).toEqual(['username']);
    expect(byRow(7)).toEqual(['username']);
    expect(byRow(8)).toEqual(['plan']);
    expect(byRow(9)).toEqual(['plan']);
    expect(byRow(10)).toEqual(['static_ip']);
    expect(byRow(11)).toEqual(['expires_on']);
    expect(byRow(13)).toEqual(['username']);
    expect(byRow(14)).toEqual(['username']);
  });

  it('reads expiry dates day-first', () => {
    for (const v of [
      '12/10/2026',
      '12-10-2026',
      '12.10.2026',
      '12//10/2026',
      '12 10 2026',
      '12-10-26',
      '2026-10-12',
    ])
      expect(parseDayFirst(v)).toBe('2026-10-12');
    expect(parseDayFirst('1/2/2027')).toBe('2027-02-01');
    for (const v of ['31/02/2026', '13/13/2026', '2026/10/12', 'tomorrow', '12-10'])
      expect(parseDayFirst(v)).toBeNull();
  });

  it('rejects a file without the required columns or that is not xlsx', async () => {
    await expect(excel.validate(ctx, await writeXlsxFile([['foo']]).toBuffer())).rejects.toThrow(
      /Missing columns/,
    );
    await expect(excel.validate(ctx, Buffer.from('not a zip'))).rejects.toThrow(/readable .xlsx/);
  });

  it('maps the status column case-insensitively, including the new and inactive statuses', () => {
    expect(importStatus('')).toBe('active');
    expect(importStatus('Inactive')).toBe('inactive');
    expect(importStatus('NEW')).toBe('new');
    expect(importStatus('New - Activation Pending')).toBe('new');
    expect(importStatus('new-activation  pending')).toBe('new');
    expect(importStatus('Suspended')).toBe('suspended');
    for (const v of ['Terminated', 'TERMINATED', ' terminated ']) expect(importStatus(v)).toBe('terminated');
    expect(importStatus('deleted')).toBeNull();
    expect(importStatus('pending')).toBeNull();
  });

  it('a phone on 2+ rows is allowed: one info line per number listing its rows; formats normalise to +91', async () => {
    const data: SheetData = [
      head(),
      row({ ...base, username: 'userp1', phone: 9000000001 }),
      row({ ...base, username: 'userp2', phone: '+91 90000 00001' }),
      row({ ...base, username: 'userp3' }),
      row({ ...base, username: 'userp4', phone: '09000000001' }),
      row({ ...base, username: 'userp5', phone: 9000000002 }),
      row({ ...base, username: 'userp6', phone: '919000000002' }),
    ];
    const r = await excel.validate(ctx, await writeXlsxFile(data).toBuffer());
    expect(r.issues).toEqual([]);
    expect(r.info).toEqual([
      { row: 2, message: 'Phone +919000000001 is shared by rows 2, 3, 5' },
      { row: 6, message: 'Phone +919000000002 is shared by rows 6, 7' },
    ]);
    expect(r.valid.map((v) => v.row)).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('a shared phone does not soften other checks: a duplicate username still rejects the file', async () => {
    const data: SheetData = [
      head(),
      row({ ...base, username: 'userq1', phone: 9000000011 }),
      row({ ...base, username: 'userq1', phone: 9000000011 }),
    ];
    const r = await excel.validate(ctx, await writeXlsxFile(data).toBuffer());
    expect(r.issues.some((i) => i.column === 'username')).toBe(true);
    expect(r.info).toEqual([{ row: 2, message: 'Phone +919000000011 is shared by rows 2, 3' }]);
  });

  it('rows with only a plan and no username are ignored and reported as info, not errors', async () => {
    const data: SheetData = [
      head(),
      row({ ...base, username: 'userok1' }),
      COLUMNS.map((c) => (c.key === 'plan' ? 'Home 50' : null)),
      [],
      row({ ...base, username: '' }),
    ];
    const r = await excel.validate(ctx, await writeXlsxFile(data).toBuffer());
    expect(r.info).toEqual([{ row: 3, message: 'Row 3 ignored: no username' }]);
    expect(r.read).toBe(2);
    expect(r.valid.map((v) => v.row)).toEqual([2]);
    // A row with other data but no username is still an error.
    expect(r.issues.map((i) => [i.row, i.column])).toEqual([[5, 'username']]);
  });

  it('activated_on may be in the future, but not after expires_on or before created_on', async () => {
    const data: SheetData = [
      head(),
      row({ ...base, username: 'usera1', activated_on: '01-02-2099', expires_on: '28-02-2099' }),
      row({ ...base, username: 'usera2', activated_on: '01-02-2099' }),
      row({ ...base, username: 'usera3', activated_on: '28-02-2099', expires_on: '28-02-2099' }),
      row({ ...base, username: 'usera4', activated_on: '01-03-2099', expires_on: '28-02-2099' }),
      row({ ...base, username: 'usera5', created_on: '10-05-2024', activated_on: '09-05-2024' }),
      row({ ...base, username: 'usera6', created_on: '01-02-2099' }),
    ];
    const r = await excel.validate(ctx, await writeXlsxFile(data).toBuffer());
    expect(r.valid.map((v) => [v.row, v.migrated.activatedAt])).toEqual([
      [2, new Date('2099-01-31T18:30:00Z')],
      [3, new Date('2099-01-31T18:30:00Z')],
      [4, new Date('2099-02-27T18:30:00Z')],
    ]);
    expect(r.issues.map((i) => [i.row, i.column, i.message])).toEqual([
      [5, 'activated_on', 'Cannot be after expires_on'],
      [6, 'activated_on', 'Cannot be before created_on'],
      [7, 'created_on', 'Cannot be in the future'],
    ]);
  });

  it('"Expired" is an active customer whose end date has passed; anything else is an error', async () => {
    const yesterday = new Date(Date.now() + 5.5 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
    const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const r = await excel.validate(
      ctx,
      await writeXlsxFile([
        head(),
        row({ ...base, username: 'userx1', status: 'Expired', plan: 'Home 50', expires_on: yesterday }),
        row({ ...base, username: 'userx2', status: ' EXPIRED ', plan: 'Home 50', expires_on: today }),
        row({ ...base, username: 'userx3', status: 'expired', expires_on: '28-02-2099' }),
        row({ ...base, username: 'userx4', status: 'expired' }),
        row({ ...base, username: 'userx5', status: 'expired', expires_on: '31/02/2026' }),
      ]).toBuffer(),
    );
    expect(r.valid.map((v) => [v.row, v.migrated.status, !!v.input.planId])).toEqual([[2, 'active', true]]);
    const past = 'Expired needs an end date in the past (expires_on)';
    expect(r.issues.map((i) => [i.row, i.column, i.message])).toEqual([
      [3, 'status', past],
      [4, 'status', past],
      [5, 'status', past],
      [6, 'expires_on', 'Use DD-MM-YYYY (or YYYY-MM-DD)'],
    ]);
  });

  it('"No Package" is a new customer without a plan; with a plan it is an error', async () => {
    const r = await excel.validate(
      ctx,
      await writeXlsxFile([
        head(),
        row({ ...base, username: 'usernp1', status: 'No Package' }),
        row({
          ...base,
          username: 'usernp2',
          status: 'no  package',
          plan: 'Home 50',
          expires_on: '2099-01-31',
        }),
        row({ ...base, username: 'usernp3', status: 'no package', plan: 'Nope', expires_on: '2099-01-31' }),
      ]).toBuffer(),
    );
    expect(r.valid.map((v) => [v.row, v.migrated.status])).toEqual([[2, 'new']]);
    expect(r.issues.filter((i) => i.column === 'status').map((i) => [i.row, i.message])).toEqual([
      [3, 'No Package needs an empty plan'],
      [4, 'No Package needs an empty plan'],
    ]);
  });

  it('a prepaid row with a plan needs an end date; postpaid and no plan do not', async () => {
    const r = await excel.validate(
      ctx,
      await writeXlsxFile([
        head(),
        row({ ...base, username: 'usere1', plan: 'Home 50' }),
        row({ ...base, username: 'usere2', plan: 'Home 50', billing_type: 'Prepaid', status: 'suspended' }),
        row({ ...base, username: 'usere3', plan: 'Home 50', billing_type: 'postpaid' }),
        row({ ...base, username: 'usere4' }),
        row({ ...base, username: 'usere5', plan: 'Home 50', expires_on: '31/02/2026' }),
      ]).toBuffer(),
    );
    const why = 'Enter the end date. Without it the plan never ends.';
    expect(r.issues.map((i) => [i.row, i.column, i.message])).toEqual([
      [2, 'expires_on', why],
      [3, 'expires_on', why],
      [6, 'expires_on', 'Use DD-MM-YYYY (or YYYY-MM-DD)'],
    ]);
    expect(r.valid.map((v) => v.row)).toEqual([4, 5]);
  });

  it('the template explains it, and its own example row is accepted', async () => {
    const file = await excel.template(ctx);
    const help = new Map((await readXlsxFile(file))[2]!.data.map((r) => [r[0], String(r[2])]));
    expect(help.get('status')).toMatch(/Expired.*No Package/);
    expect(help.get('expires_on')).toMatch(/needed for a prepaid customer with a plan/);
    const r = await excel.validate(ctx, file);
    expect(r.issues).toEqual([]);
    expect(r.valid).toHaveLength(1);
  });

  it('accepts new (no plan, no expiry) and inactive rows with their stored status', async () => {
    const data: SheetData = [
      head(),
      row({ ...base, username: 'usern1', status: 'New - activation pending' }),
      row({ ...base, username: 'usern2', status: 'new', plan: 'Home 50', expires_on: '2099-01-31' }),
      row({ ...base, username: 'useri1', status: 'INACTIVE', plan: 'Home 50', expires_on: '2026-12-31' }),
      row({ ...base, username: 'bad', status: 'pending' }),
    ];
    const r = await excel.validate(ctx, await writeXlsxFile(data).toBuffer());
    expect(r.valid.map((v) => [v.row, v.migrated.status])).toEqual([
      [2, 'new'],
      [3, 'new'],
      [4, 'inactive'],
    ]);
    expect(r.valid[0]!.input.planId).toBeUndefined();
    expect(r.valid[0]!.input.expiresAt).toBeUndefined();
    expect(r.issues.map((i) => [i.row, i.column])).toEqual([[5, 'status']]);
  });
});
