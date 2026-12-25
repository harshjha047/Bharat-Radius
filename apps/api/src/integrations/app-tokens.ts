import { createHash, randomBytes } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import {
  appTokens,
  integrationClients,
  type AppTokenDoc,
  type AppTokenSubject,
  type ResellerDoc,
  type UserDoc,
} from '@isp/db-mongo';
import { ACCESS_TTL_SECS } from '../auth/tokens.js';

export const APP_TOKEN_MAX_TTL_SECS = 3600;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface IssueAppToken {
  tenantId: ObjectId;
  clientId: ObjectId;
  subject: AppTokenSubject;
  /** null: the whole ISP. */
  resellerId: ObjectId | null;
  ttlSecs?: number;
}

/**
 * Makes a token and returns it once; only its hash is kept. The caller has already authenticated the person or
 * service: this checks that the app, person and company belong together, not who is asking.
 */
export async function issueAppToken(db: Db, input: IssueAppToken, now = new Date()) {
  const { tenantId, clientId, subject, resellerId, ttlSecs = ACCESS_TTL_SECS } = input;
  if (!Number.isInteger(ttlSecs) || ttlSecs < 1 || ttlSecs > APP_TOKEN_MAX_TTL_SECS)
    throw new Error(`token life must be 1 to ${APP_TOKEN_MAX_TTL_SECS} seconds`);

  const client = await integrationClients(db).findOne({ _id: clientId, tenantId, status: 'active' });
  if (!client || (client.expiresAt && client.expiresAt <= now)) throw new Error('unknown or inactive app');

  const company = resellerId
    ? await db.collection<ResellerDoc>('resellers').findOne({ _id: resellerId, tenantId })
    : null;
  if (resellerId && !company) throw new Error('unknown company');

  if (subject.type === 'user') {
    const user = await db
      .collection<UserDoc>('users')
      .findOne({ _id: subject.userId, tenantId, status: 'active' });
    if (!user) throw new Error('unknown or inactive user');
    // A reseller's user acts only in their own company or below it.
    const own = user.resellerId;
    if (
      (user.type !== 'staff' && !own) ||
      (own && !(company && [company._id, ...company.ancestors].some((id) => id.equals(own))))
    )
      throw new Error('company is outside the user’s branch');
  } else if (!/^[\w.@:-]{1,64}$/.test(subject.name)) {
    throw new Error('invalid service name');
  }

  const token = `brt_${randomBytes(32).toString('base64url')}`;
  const doc: AppTokenDoc = {
    _id: new ObjectId(),
    tenantId,
    clientId,
    subject,
    resellerId,
    tokenHash: hashToken(token),
    expiresAt: new Date(now.getTime() + ttlSecs * 1000),
    createdAt: now,
  };
  await appTokens(db).insertOne(doc);
  return { token, id: doc._id, expiresAt: doc.expiresAt };
}

/**
 * The stored token if it has neither expired nor been withdrawn. Says nothing about the current state of the app,
 * person or company: a request must check those too.
 */
export function findAppToken(db: Db, token: string, now = new Date()) {
  return appTokens(db).findOne({
    tokenHash: hashToken(token),
    expiresAt: { $gt: now },
    withdrawnAt: { $exists: false },
  });
}

/** True if this call withdrew it; false if it is unknown in this ISP or already withdrawn. */
export async function withdrawAppToken(db: Db, tenantId: ObjectId, id: ObjectId, now = new Date()) {
  const r = await appTokens(db).updateOne(
    { _id: id, tenantId, withdrawnAt: { $exists: false } },
    { $set: { withdrawnAt: now } },
  );
  return r.modifiedCount === 1;
}
