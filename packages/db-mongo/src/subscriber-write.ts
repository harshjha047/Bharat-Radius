import { ObjectId, type ClientSession, type Db, type MongoClient } from 'mongodb';
import type { FieldCrypto } from '@isp/shared';
import { firstFreeFixedIp } from './fixed-ip.js';
import type { AuditLogDoc, OutboxDoc, SubscriberDoc } from './types.js';

/** Lower-case prefix tokens for the indexed search (name words, username, phone, customer number). */
export function searchTokens(s: {
  name: string;
  username?: string | undefined;
  phone: string;
  altPhone?: string | undefined;
  customerNo: string;
}): string[] {
  const t = new Set<string>();
  for (const w of s.name.toLowerCase().split(/\s+/)) if (w) t.add(w);
  if (s.username) t.add(s.username.toLowerCase());
  for (const p of [s.phone, s.altPhone]) {
    if (!p) continue;
    t.add(p.replace(/^\+/, ''));
    if (p.startsWith('+91')) t.add(p.slice(3));
  }
  t.add(s.customerNo.toLowerCase());
  return [...t];
}

export const pppoeAad = (id: ObjectId) => `subscribers.pppoe:${id.toHexString()}`;

/** Validated input for a new subscriber (API create and Excel import share it). */
export interface NewSubscriber {
  username: string;
  /** Absent only with passwordState 'pending' (password learning: the import leaves it to the first login). */
  pppoePassword?: string;
  passwordState?: 'pending';
  name: string;
  phone: string;
  altPhone?: string | undefined;
  email?: string | undefined;
  address: SubscriberDoc['address'];
  gstin?: string | undefined;
  billingType: SubscriberDoc['billingType'];
  connectionType?: SubscriberDoc['connectionType'];
  planId?: ObjectId | undefined;
  expiresAt?: Date | undefined;
  network: SubscriberDoc['network'];
  tags: string[];
  notes?: string | undefined;
  /** Import only (migrated customers); the API always creates active subscribers dated now. */
  status?: Exclude<SubscriberDoc['status'], 'deleted'> | undefined;
  createdAt?: Date | undefined;
  activatedAt?: Date | undefined;
}

export interface InsertContext {
  tenantId: ObjectId;
  actor: string;
  resellerId?: ObjectId | null;
  ancestors?: ObjectId[];
  importBatchId?: ObjectId;
  /** Public fixed plan: take the next free address of this router's fixed pools (NoFreeFixedIp when full). */
  fixedNasId?: ObjectId;
}

export class NoFreeFixedIp extends Error {}

/** The subscriber document as created (shared by the API, the Excel import and the scale-test seeder). */
export function buildSubscriberDoc(
  crypto: FieldCrypto,
  ctx: InsertContext,
  input: NewSubscriber,
  customerNo: string,
  _id: ObjectId = new ObjectId(),
  now: Date = new Date(),
): SubscriberDoc {
  return {
    _id,
    tenantId: ctx.tenantId,
    resellerId: ctx.resellerId ?? null,
    ancestors: ctx.ancestors ?? [],
    customerNo,
    username: input.username,
    ...(input.pppoePassword !== undefined
      ? { pppoePassword: crypto.encrypt(input.pppoePassword, pppoeAad(_id)) }
      : { passwordState: 'pending' as const, learnEpoch: 0 }),
    name: input.name,
    phone: input.phone,
    ...(input.altPhone ? { altPhone: input.altPhone } : {}),
    ...(input.email ? { email: input.email } : {}),
    address: input.address,
    ...(input.gstin ? { gstin: input.gstin } : {}),
    billingType: input.billingType,
    ...(input.planId ? { planId: input.planId } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(input.activatedAt ? { activatedAt: input.activatedAt } : {}),
    status: input.status ?? 'active',
    ...(input.status === 'suspended' ? { suspendReason: 'manual' } : {}),
    connectionType: input.connectionType ?? 'pppoe',
    network: input.network,
    kyc: { status: 'pending' },
    tags: [...new Set(input.tags)],
    ...(input.notes ? { notes: input.notes } : {}),
    search: searchTokens({ ...input, customerNo }),
    syncStatus: 'pending',
    ...(ctx.importBatchId ? { importBatchId: ctx.importBatchId } : {}),
    version: 0,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
    createdBy: ctx.actor,
    updatedBy: ctx.actor,
  };
}

/** Outbox row asking the worker to sync one subscriber to RADIUS (latest state; no CoA). */
export const subscriberOutboxRow = (
  tenantId: ObjectId,
  entityId: ObjectId,
  now: Date = new Date(),
): OutboxDoc => ({
  _id: new ObjectId(),
  tenantId,
  entity: 'subscriber',
  entityId,
  status: 'pending',
  attempts: 0,
  nextAttemptAt: now,
  createdAt: now,
});

/** Reserves `count` consecutive customer numbers; returns the first sequence number. */
export async function reserveCustomerNos(db: Db, tenantId: ObjectId, count: number, session?: ClientSession) {
  const c = await db.collection<{ _id: string; seq: number }>('counters').findOneAndUpdate(
    { _id: `customerNo:${tenantId.toHexString()}` },
    { $inc: { seq: count } },
    {
      upsert: true,
      returnDocument: 'after',
      includeResultMetadata: false,
      ...(session ? { session } : {}),
    },
  );
  return c!.seq - count + 1;
}

export const formatCustomerNo = (seq: number) => `C${String(seq).padStart(6, '0')}`;

/**
 * The single way a subscriber is created: customer number, encrypted PPPoE password, search tokens and the outbox
 * row (RADIUS sync) in one transaction. Throws MongoServerError 11000 on a duplicate username or static IP.
 */
export async function insertSubscriber(
  client: MongoClient,
  db: Db,
  crypto: FieldCrypto,
  ctx: InsertContext,
  input: NewSubscriber,
): Promise<SubscriberDoc> {
  const _id = new ObjectId();
  const now = new Date();
  let doc: SubscriberDoc | undefined;
  await client.withSession((session) =>
    session.withTransaction(async () => {
      const customerNo = formatCustomerNo(await reserveCustomerNos(db, ctx.tenantId, 1, session));
      // The customer number makes creates take turns, so each one sees the address the one before it took.
      const free = ctx.fixedNasId && (await firstFreeFixedIp(db, ctx.tenantId, ctx.fixedNasId, session));
      if (ctx.fixedNasId && !free) throw new NoFreeFixedIp();
      const network = free
        ? { ...input.network, staticIp: free.ip, fixedPoolId: free.pool._id, fixedNasId: free.pool.nasId }
        : input.network;
      doc = buildSubscriberDoc(crypto, ctx, { ...input, network }, customerNo, _id, now);
      await db.collection<SubscriberDoc>('subscribers').insertOne(doc, { session });
      await db
        .collection<OutboxDoc>('outbox')
        .insertOne(subscriberOutboxRow(ctx.tenantId, _id, now), { session });
    }),
  );
  return doc!;
}

/**
 * A password set by staff (one edit, or the Excel bulk change) ends password learning, the same way for both:
 * the state goes back to `set` and the learn epoch is bumped, so a candidate or a learn still in flight for the old
 * epoch is never applied (the worker's copy-back and the RADIUS sync both check it). Null when nothing to end.
 */
export function endPasswordLearning(cur: Pick<SubscriberDoc, 'passwordState' | 'learnEpoch'>) {
  if (!cur.passwordState) return null;
  return {
    set: { learnEpoch: (cur.learnEpoch ?? 0) + 1 },
    unset: { passwordState: '', learned: '' } as Record<string, ''>,
  };
}

export class PasswordChangeConflict extends Error {}

/**
 * Many PPPoE password changes at once (Excel bulk change), as a single edit makes them: encrypted under the same
 * AAD, version bumped, password learning ended (endPasswordLearning), RADIUS sync queued (no CoA) and one audit
 * entry per subscriber (never the value), all in one transaction. A subscriber changed meanwhile aborts the whole
 * batch with PasswordChangeConflict. `items` must come from the caller's scope.
 */
export async function changePasswords(
  client: MongoClient,
  db: Db,
  crypto: FieldCrypto,
  p: {
    tenantId: ObjectId;
    actor: AuditLogDoc['actor'];
    items: { cur: SubscriberDoc; password: string }[];
    audit?: { change: string; fileName: string; ip?: string; requestId?: string; userAgent?: string };
  },
): Promise<void> {
  if (!p.items.length) return;
  const now = new Date();
  await client.withSession((session) =>
    session.withTransaction(async () => {
      const r = await db.collection<SubscriberDoc>('subscribers').bulkWrite(
        p.items.map(({ cur, password }) => {
          const end = endPasswordLearning(cur);
          return {
            updateOne: {
              filter: {
                _id: cur._id,
                tenantId: p.tenantId,
                version: cur.version,
                status: { $ne: 'deleted' },
              },
              update: {
                $set: {
                  pppoePassword: crypto.encrypt(password, pppoeAad(cur._id)),
                  ...end?.set,
                  syncStatus: 'pending',
                  updatedAt: now,
                  updatedBy: p.actor.id,
                },
                $inc: { version: 1 },
                ...(end ? { $unset: end.unset } : {}),
              },
            },
          };
        }),
        { session, ordered: false },
      );
      if (r.matchedCount !== p.items.length) throw new PasswordChangeConflict();
      await db.collection<OutboxDoc>('outbox').insertMany(
        p.items.map(({ cur }) => subscriberOutboxRow(p.tenantId, cur._id, now)),
        { session },
      );
      if (p.audit) {
        const a = p.audit;
        await db.collection<AuditLogDoc>('audit_logs').insertMany(
          p.items.map(({ cur }) => ({
            _id: new ObjectId(),
            tenantId: p.tenantId,
            actor: p.actor,
            action: 'subscriber.password_change',
            entity: { type: 'subscriber', id: cur._id.toHexString() },
            after: { change: a.change, fileName: a.fileName },
            ...(a.ip ? { ip: a.ip } : {}),
            ...(a.requestId ? { requestId: a.requestId } : {}),
            ...(a.userAgent ? { userAgent: a.userAgent.slice(0, 300) } : {}),
            createdAt: now,
          })),
          { session },
        );
      }
    }),
  );
}

/**
 * A fixed public IP (assigned from a fixed pool) is held only while the plan is public_fixed: the fields to unset
 * when the plan changes to another kind, the subscriber moves to another reseller, or is deleted. null: nothing held.
 */
export function releaseFixedIp(cur: Pick<SubscriberDoc, 'network'>): Record<string, ''> | null {
  if (!cur.network.fixedPoolId) return null;
  return { 'network.staticIp': '', 'network.fixedPoolId': '', 'network.fixedNasId': '' };
}
