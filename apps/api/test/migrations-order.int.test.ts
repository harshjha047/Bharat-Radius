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

describe('migration 039 (terminated)', () => {
  it('composes with 034 and 035 in any order', async () => {
    const up = (id: string) => MIGRATIONS.find((m) => m.id === id)!.up;
    const [a, b, c] = ['034_subscriber_new_inactive', '035_password_learning', '039_subscriber_terminated'];
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.id === a),
    );
    for (const [i, order] of [
      [c, a, b],
      [a, c, b],
      [b, c, a],
      [a, b, c],
    ].entries()) {
      const d = client.db(`${db.databaseName}_${i}`);
      try {
        for (const m of before) await m.up(d);
        for (const id of order) await up(id!)(d);
        const subs = d.collection('subscribers');
        for (const status of ['active', 'inactive', 'new', 'suspended', 'disabled', 'terminated'])
          await subs.insertOne(sub({ status, pppoePassword: pw }));
        await subs.insertOne(sub({ status: 'terminated', passwordState: 'pending' }));
        await expect(subs.insertOne(sub({ status: 'paused', pppoePassword: pw }))).rejects.toThrow(
          /validation/,
        );
      } finally {
        await d.dropDatabase();
      }
    }
  }, 60_000);
});

describe('migration 036 (router default pools) after 035', () => {
  it('marks a default only where it is the only active, offered pool of its tag, and queues those routers', async () => {
    await MIGRATIONS.find((m) => m.id === '035_password_learning')!.up(db);
    const now = new Date();
    const t = new ObjectId();
    const [one, two, idle] = [new ObjectId(), new ObjectId(), new ObjectId()];
    const pool = (
      nasId: ObjectId,
      name: string,
      cidr: string,
      tag: string,
      o: Record<string, unknown> = {},
    ) => ({
      _id: new ObjectId(),
      tenantId: t,
      nasId,
      name,
      cidr,
      allIps: false,
      tag,
      status: 'active',
      provisioning: true,
      createdAt: now,
      updatedAt: now,
      createdBy: 't',
      updatedBy: 't',
      ...o,
    });
    await db
      .collection('ip_pools')
      .insertMany([
        pool(one, 'only-priv', '100.64.0.0/24', 'private'),
        pool(one, 'only-pub', '203.0.113.0/28', 'public'),
        pool(two, 'priv-1', '100.64.1.0/24', 'private'),
        pool(two, 'priv-2', '100.64.2.0/24', 'private'),
        pool(idle, 'not-offered', '100.64.3.0/24', 'private', { provisioning: false }),
      ]);
    await MIGRATIONS.find((m) => m.id === '036_ip_address_types')!.up(db);
    const defaults = await db
      .collection('ip_pools')
      .find({ default: true })
      .map((p) => p.name as string)
      .toArray();
    expect(defaults.sort()).toEqual(['only-priv', 'only-pub']);
    expect(
      await db
        .collection('outbox')
        .find({ entity: 'nas' })
        .map((r) => r.entityId.toHexString())
        .toArray(),
    ).toEqual([one.toHexString()]);
    // One default per router and tag, enforced by the index.
    await expect(
      db
        .collection('ip_pools')
        .updateOne({ name: 'priv-1' }, { $set: { default: true } })
        .then(() => db.collection('ip_pools').updateOne({ name: 'priv-2' }, { $set: { default: true } })),
    ).rejects.toThrow(/duplicate key/);
    // No plan gets a type: pool-name plans reply as before.
    expect(await db.collection('plans').countDocuments({ addressType: { $exists: true } })).toBe(0);
  });
});

describe('migration 037 (fixed public IPs) after 036', () => {
  it('allows public_fixed plans and fixed pools', async () => {
    await MIGRATIONS.find((m) => m.id === '037_fixed_public_ips')!.up(db);
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('036_ip_address_types')).toBeLessThan(ids.indexOf('037_fixed_public_ips'));
    const [info] = await db.listCollections({ name: 'ip_pools' }).toArray();
    const props = (
      info as unknown as { options: { validator: { $jsonSchema: { properties: Record<string, unknown> } } } }
    ).options.validator.$jsonSchema.properties;
    expect(props.use).toEqual({ enum: ['dynamic', 'fixed'] });
    expect(props.default).toEqual({ bsonType: 'bool' });
  });
});

describe('migration 038 (tenant features) after 037', () => {
  it('turns advanced addressing off for every ISP that has no setting, and keeps one already set', async () => {
    // Own database without validators: the rows are minimal synthetic tenants.
    const fresh = client.db(`isp_m038_${randomBytes(4).toString('hex')}`);
    try {
      const [a, b] = [new ObjectId(), new ObjectId()];
      await fresh.collection('tenants').insertMany([
        { _id: a, slug: 'm038-a' },
        { _id: b, slug: 'm038-b', features: { advancedAddressing: true } },
      ]);
      await MIGRATIONS.find((m) => m.id === '038_tenant_features')!.up(fresh);
      expect((await fresh.collection('tenants').findOne({ _id: a }))?.features).toEqual({
        advancedAddressing: false,
      });
      expect((await fresh.collection('tenants').findOne({ _id: b }))?.features).toEqual({
        advancedAddressing: true,
      });
    } finally {
      await fresh.dropDatabase();
    }
  });
});
