import { randomBytes } from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectMongo, MIGRATIONS } from '@isp/db-mongo';

// 035 (password learning) on a database that already has 034 (new / inactive statuses) applied.
let client: MongoClient;
let db: Db;
const sub = (o: Record<string, unknown>) => {
  const now = new Date();
  return {
    _id: new ObjectId(),
    tenantId: new ObjectId(),
    resellerId: null,
    ancestors: [],
    customerNo: `M${randomBytes(3).toString('hex')}`,
    username: `mig-${randomBytes(3).toString('hex')}`,
    name: 'Synthetic',
    phone: '+919000000000',
    address: { line1: 'x', city: 'Delhi', state: 'Delhi', stateCode: '07', pincode: '110001' },
    billingType: 'prepaid',
    status: 'active',
    network: {},
    kyc: { status: 'pending' },
    tags: [],
    search: [],
    syncStatus: 'pending',
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 't',
    updatedBy: 't',
    ...o,
  };
};
const pw = { iv: 'a', tag: 'b', data: 'c', keyId: 'k1' };

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_migorder_${randomBytes(4).toString('hex')}`;
  ({ client, db } = await connectMongo(url.toString(), 5));
});
afterAll(async () => {
  await db?.dropDatabase();
  await client?.close();
});

describe('migration order 034 → 035', () => {
  it('034 is listed before 035', () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('034_subscriber_new_inactive')).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf('034_subscriber_new_inactive')).toBeLessThan(ids.indexOf('035_password_learning'));
  });

  it('035 on a database with 034 applied keeps the new statuses and allows a pending password', async () => {
    const upTo034 = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.id === '034_subscriber_new_inactive') + 1,
    );
    for (const m of upTo034) await m.up(db);
    const subs = db.collection('subscribers');
    await subs.insertOne(sub({ status: 'new', pppoePassword: pw }));
    // Before 035: a subscriber without a password is refused by the validator.
    await expect(subs.insertOne(sub({ passwordState: 'pending' }))).rejects.toThrow(/validation/);
    await MIGRATIONS.find((m) => m.id === '035_password_learning')!.up(db);
    await subs.insertOne(sub({ status: 'new', passwordState: 'pending', learnEpoch: 0 }));
    await subs.insertOne(sub({ status: 'inactive', pppoePassword: pw }));
    // Still refused: no password and not pending; an unknown status.
    await expect(subs.insertOne(sub({}))).rejects.toThrow(/validation/);
    await expect(subs.insertOne(sub({ status: 'paused', pppoePassword: pw }))).rejects.toThrow(/validation/);
  });
});
