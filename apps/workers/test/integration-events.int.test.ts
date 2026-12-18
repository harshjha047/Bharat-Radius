import { randomBytes } from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectMongo,
  integrationClients,
  integrationEvents,
  migrate,
  webhookDeliveries,
  type IntegrationEventType,
} from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { IntegrationJobs } from '../src/integrations.js';

// PR 156 Phase C events (MongoDB only): customer.expiring, wallet.low_balance, wallet.frozen,
// topup_request.created / .decided, reseller.suspended; the webhook event-type filter.
const run = randomBytes(4).toString('hex');
const crypto = new FieldCrypto(randomBytes(32).toString('base64'));
const DAY = 86_400_000;
let client: MongoClient;
let db: Db;
let jobs: IntegrationJobs;
const tenantId = new ObjectId();
const clientId = new ObjectId();
const resellerId = new ObjectId();
const walletId = new ObjectId();
const BYPASS = { bypassDocumentValidation: true }; // test seeds carry only the fields the sweeps read
const std = () => ({ createdAt: new Date(), updatedAt: new Date(), createdBy: 'test', updatedBy: 'test' });

const events = (type: IntegrationEventType) => integrationEvents(db).find({ tenantId, type }).toArray();

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_wevt_${run}`;
  ({ client, db } = await connectMongo(url.toString(), 5));
  await migrate(db);
  await integrationClients(db).insertOne({
    _id: clientId,
    tenantId,
    name: 'Drishyam',
    keyId: randomBytes(8).toString('hex'),
    keyHash: 'a'.repeat(64),
    scopes: ['reseller'],
    ipAllow: [],
    webhook: {
      url: 'https://drishyam.example.test/hooks',
      secret: crypto.encrypt('whsec_test', `integration.webhook:${clientId.toHexString()}`),
      types: ['wallet.frozen'],
    },
    status: 'active',
    ...std(),
  });
  // The pool is not used by these sweeps.
  jobs = new IntegrationJobs(null as unknown as pg.Pool, db, crypto, pino({ level: 'silent' }), {
    silenceSecs: 720,
    rejectBurst: 5,
    rejectWindowSecs: 600,
    expiringDays: [7, 3, 1],
    fetch: async () => new Response('ok'),
  });
});
afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close();
});

describe('customer.expiring', () => {
  it('once per threshold crossed, per expiry; a renewal starts again', async () => {
    const now = new Date();
    const subId = new ObjectId();
    const expiresAt = new Date(now.getTime() + 3 * DAY - 60_000); // just crossed the 3-day threshold
    await db.collection('subscribers').insertOne(
      {
        _id: subId,
        tenantId,
        status: 'active',
        billingType: 'prepaid',
        expiresAt,
        username: `exp-${run}`,
      },
      BYPASS,
    );
    await jobs.expiring(now);
    await jobs.expiring(now);
    let e = await events('customer.expiring');
    expect(e).toHaveLength(1);
    expect(e[0]!.data).toMatchObject({ subscriberId: subId.toHexString(), withinDays: 3 });
    expect(Object.keys(e[0]!.data).sort()).toEqual(['expiresAt', 'planId', 'subscriberId', 'withinDays']);
    // Two days on: the 1-day threshold is crossed (once).
    const later = new Date(now.getTime() + 2 * DAY);
    await jobs.expiring(later);
    await jobs.expiring(later);
    e = await events('customer.expiring');
    expect(e.map((x) => x.data.withinDays).sort()).toEqual([1, 3]);
    // Renewed to 3 days after `later`: a new expiry, a new event.
    const renewed = new Date(later.getTime() + 3 * DAY - 60_000);
    await db
      .collection('subscribers')
      .updateOne({ _id: subId }, { $set: { expiresAt: renewed, updatedAt: later } }, BYPASS);
    await jobs.expiring(new Date(later.getTime() + 1000));
    e = await events('customer.expiring');
    expect(e).toHaveLength(3);
  });
});

describe('wallets, top-up requests, suspensions', () => {
  it('wallet.low_balance and wallet.frozen once per crossing', async () => {
    const parentWalletId = new ObjectId();
    await db.collection('wallets').insertOne(
      {
        _id: walletId,
        tenantId,
        ownerType: 'reseller',
        ownerId: resellerId,
        walletType: 'L2',
        parentWalletId,
        balancePaise: 50_000,
        creditLimitPaise: 0,
        lowBalanceThresholdPaise: 100_000,
        isActive: true,
        frozen: false,
        totals: { receivedPaise: 0, allocatedPaise: 0, rechargedPaise: 0, refundedPaise: 0 },
        version: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      BYPASS,
    );
    await jobs.branch();
    await jobs.branch();
    expect(await events('wallet.low_balance')).toHaveLength(1);
    // Topped up, then low again: a second event.
    await db.collection('wallets').updateOne({ _id: walletId }, { $set: { balancePaise: 500_000 } });
    await jobs.branch();
    await db.collection('wallets').updateOne({ _id: walletId }, { $set: { balancePaise: 10_000 } });
    await jobs.branch();
    const low = await events('wallet.low_balance');
    expect(low).toHaveLength(2);
    expect(low[0]!.data).toEqual({
      walletId: walletId.toHexString(),
      resellerId: resellerId.toHexString(),
      balancePaise: 50_000,
      thresholdPaise: 100_000,
    });
    await db
      .collection('wallets')
      .updateOne({ _id: walletId }, { $set: { frozen: true, frozenReason: 'x' } });
    await jobs.branch();
    await jobs.branch();
    const frozen = await events('wallet.frozen');
    expect(frozen).toHaveLength(1);
    expect(frozen[0]!.data).toEqual({
      walletId: walletId.toHexString(),
      resellerId: resellerId.toHexString(),
    });
  });

  it('topup_request.created and .decided once each; reseller.suspended from its audit entry', async () => {
    const t = new ObjectId();
    await db.collection('topup_requests').insertOne(
      {
        _id: t,
        tenantId,
        resellerId,
        walletId,
        parentWalletId: new ObjectId(),
        ancestors: [resellerId],
        amountPaise: 100_000,
        status: 'pending',
        createdBy: 'test',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      BYPASS,
    );
    await jobs.branch();
    await db
      .collection('topup_requests')
      .updateOne({ _id: t }, { $set: { status: 'approved', decidedAt: new Date(), decidedBy: 'test' } });
    await db.collection('audit_logs').insertOne(
      {
        _id: new ObjectId(),
        tenantId,
        actor: { id: 'u', type: 'staff', name: 'Staff' },
        action: 'reseller.suspend',
        entity: { type: 'reseller', id: resellerId.toHexString() },
        createdAt: new Date(),
      },
      BYPASS,
    );
    await jobs.branch();
    await jobs.branch();
    expect(await events('topup_request.created')).toHaveLength(1);
    const decided = await events('topup_request.decided');
    expect(decided).toHaveLength(1);
    expect(decided[0]!.data).toMatchObject({ topupRequestId: t.toHexString(), status: 'approved' });
    const s = await events('reseller.suspended');
    expect(s).toHaveLength(1);
    expect(s[0]!.data.resellerId).toBe(resellerId.toHexString());
  });
});

describe('webhook event-type filter', () => {
  it('a webhook limited to wallet.frozen gets only those deliveries; the cursor still moves', async () => {
    await jobs.webhooks();
    const queued = await webhookDeliveries(db).find({ clientId }).toArray();
    const types = await integrationEvents(db)
      .find({ _id: { $in: queued.map((d) => d.eventId) } })
      .map((e) => e.type)
      .toArray();
    expect(types.length).toBeGreaterThan(0);
    expect(new Set(types)).toEqual(new Set(['wallet.frozen']));
    const c = await integrationClients(db).findOne({ _id: clientId });
    const last = await integrationEvents(db).find({ tenantId }).sort({ _id: -1 }).limit(1).next();
    expect(c!.webhook!.cursor?.toHexString()).toBe(last!._id.toHexString());
  });
});
