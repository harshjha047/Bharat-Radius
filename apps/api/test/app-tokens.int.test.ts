import { randomBytes } from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appTokens, connectMongo, migrate } from '@isp/db-mongo';
import { findAppToken, issueAppToken, withdrawAppToken } from '../src/integrations/app-tokens.js';

let client: MongoClient;
let db: Db;
const tenantId = new ObjectId();
const app = new ObjectId();
const [parent, child, sibling] = [new ObjectId(), new ObjectId(), new ObjectId()];
const [staff, resellerUser, disabled, customer] = [
  new ObjectId(),
  new ObjectId(),
  new ObjectId(),
  new ObjectId(),
];

beforeAll(async () => {
  const url = new URL(process.env.MONGO_URL!);
  url.pathname = `/isp_apptok_${randomBytes(4).toString('hex')}`;
  ({ client, db } = await connectMongo(url.toString(), 5));
  await migrate(db);
  // Minimal rows: only the fields issuing reads.
  const put = (name: string, docs: Record<string, unknown>[]) =>
    db.collection(name).insertMany(docs, { bypassDocumentValidation: true });
  await put('integration_clients', [{ _id: app, tenantId, keyId: 'a'.repeat(16), status: 'active' }]);
  await put('resellers', [
    { _id: parent, tenantId, code: 'P', ancestors: [] },
    { _id: child, tenantId, code: 'C', ancestors: [parent] },
    { _id: sibling, tenantId, code: 'S', ancestors: [] },
  ]);
  await put('users', [
    { _id: staff, tenantId, type: 'staff', status: 'active' },
    { _id: resellerUser, tenantId, type: 'reseller', resellerId: parent, status: 'active' },
    { _id: disabled, tenantId, type: 'staff', status: 'disabled' },
    { _id: customer, tenantId, type: 'customer', status: 'active' },
  ]);
});
afterAll(async () => {
  await db?.dropDatabase();
  await client?.close();
});

const user = (userId: ObjectId) => ({ type: 'user' as const, userId });
const input = () => ({ tenantId, clientId: app, subject: user(staff), resellerId: null });

describe('app tokens', () => {
  it('stores the app, person, company and a hash, never the token', async () => {
    const now = new Date();
    const t = await issueAppToken(db, { ...input(), subject: user(resellerUser), resellerId: child }, now);
    expect(t.token).toMatch(/^brt_[A-Za-z0-9_-]{43}$/);
    expect(t.expiresAt.getTime() - now.getTime()).toBe(15 * 60_000);
    const doc = await findAppToken(db, t.token);
    expect(doc).toMatchObject({ tenantId, clientId: app, subject: user(resellerUser), resellerId: child });
    expect(JSON.stringify(doc)).not.toContain(t.token.slice(4));
  });

  it('issues for a named service', async () => {
    const t = await issueAppToken(db, { ...input(), subject: { type: 'service', name: 'monitor' } });
    expect((await findAppToken(db, t.token))?.subject).toEqual({ type: 'service', name: 'monitor' });
  });

  it('stops finding a token once it expires', async () => {
    const now = new Date();
    const t = await issueAppToken(db, { ...input(), ttlSecs: 60 }, now);
    expect(await findAppToken(db, t.token, new Date(now.getTime() + 59_000))).not.toBeNull();
    expect(await findAppToken(db, t.token, new Date(now.getTime() + 60_000))).toBeNull();
    expect(await findAppToken(db, 'brt_unknown')).toBeNull();
  });

  it('withdraws once, only inside its ISP', async () => {
    const t = await issueAppToken(db, input());
    const other = await issueAppToken(db, input());
    expect(await withdrawAppToken(db, new ObjectId(), t.id)).toBe(false);
    expect(await findAppToken(db, t.token)).not.toBeNull();
    expect(await withdrawAppToken(db, tenantId, t.id)).toBe(true);
    expect(await withdrawAppToken(db, tenantId, t.id)).toBe(false);
    expect(await findAppToken(db, t.token)).toBeNull();
    expect(await findAppToken(db, other.token)).not.toBeNull();
  });

  it.each([
    ['a life over an hour', { ttlSecs: 3601 }],
    ['no life', { ttlSecs: 0 }],
    ['another ISP', { tenantId: new ObjectId() }],
    ['an unknown app', { clientId: new ObjectId() }],
    ['an unknown company', { resellerId: new ObjectId() }],
    ['a disabled user', { subject: user(disabled) }],
    ['a customer login', { subject: user(customer) }],
    ['a company outside the branch', { subject: user(resellerUser), resellerId: sibling }],
    ['the whole ISP for a company user', { subject: user(resellerUser) }],
    ['a bad service name', { subject: { type: 'service' as const, name: 'a b' } }],
  ])('refuses %s and stores nothing', async (_name, over) => {
    const before = await appTokens(db).countDocuments();
    await expect(issueAppToken(db, { ...input(), ...over })).rejects.toThrow();
    expect(await appTokens(db).countDocuments()).toBe(before);
  });
});
