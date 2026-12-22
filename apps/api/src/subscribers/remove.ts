import { ObjectId, type ClientSession, type Filter } from 'mongodb';
import {
  coaFor,
  connectionTypeOf,
  releaseFixedIp,
  type AuditLogDoc,
  type MongoHandle,
  type ResellerDoc,
  type SubscriberDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import { changes } from '../audit/diff.js';
import { Outbox } from '../sync/outbox.js';

/**
 * The single way a subscriber is deleted (panel, reseller API, CLI): status, username kept as deletedUsername, static
 * IP / MAC freed, and the outbox row that removes it from RADIUS and disconnects it, in one transaction.
 * `cur` must come from the caller's scope. Null: it was changed since `cur` was read, nothing was done.
 */
export async function removeSubscriber(
  mongo: MongoHandle,
  cur: SubscriberDoc,
  by: string,
  inTx?: (session: ClientSession, after: SubscriberDoc) => Promise<void>,
): Promise<SubscriberDoc | null> {
  const outbox = new Outbox(mongo);
  const now = new Date();
  return outbox.tx(async (session) => {
    const after = await mongo.db.collection<SubscriberDoc>('subscribers').findOneAndUpdate(
      { _id: cur._id, tenantId: cur.tenantId, version: cur.version, status: { $ne: 'deleted' } },
      {
        $set: {
          status: 'deleted',
          deletedAt: now,
          ...(cur.username ? { deletedUsername: cur.username } : {}),
          updatedAt: now,
          updatedBy: by,
          syncStatus: 'pending',
        },
        $inc: { version: 1 },
        $unset: {
          username: '',
          'network.staticIp': '',
          ...releaseFixedIp(cur),
          // Frees the MAC for another static IP subscriber (unique per ISP while in use).
          ...(connectionTypeOf(cur) === 'static' ? { 'network.macLock': '' as const } : {}),
        },
      },
      { returnDocument: 'after', session },
    );
    if (!after) return null;
    await outbox.enqueue(session, after.tenantId, 'subscriber', after._id, coaFor(cur, after));
    await inTx?.(session, after);
    return after;
  });
}

const BATCH = 50;

/** CLI `subscribers-delete`: one reseller's own customers. Prints counts and ids only, never personal data. */
export async function deleteResellerSubscribers(
  mongo: MongoHandle,
  o: { tenant: string; reseller: string; importBatch?: string; expect?: number; apply: boolean },
  log: (m: string) => void,
): Promise<void> {
  const { db } = mongo;
  // Checked even when empty: an unset shell variable must not widen the run to every batch.
  if (o.importBatch !== undefined && !/^[0-9a-f]{24}$/i.test(o.importBatch))
    throw new Error('--import-batch must be a batch id (24 hex characters)');
  const tenant = await db.collection<TenantDoc>('tenants').findOne({ slug: o.tenant.toLowerCase() });
  if (!tenant) throw new Error(`no ISP "${o.tenant}"`);
  const tenantId = tenant._id;
  const reseller = await db
    .collection<ResellerDoc>('resellers')
    .findOne({ tenantId, code: o.reseller.toUpperCase() });
  if (!reseller) throw new Error(`no reseller "${o.reseller}" in ${tenant.slug}`);

  const subs = db.collection<SubscriberDoc>('subscribers');
  const filter: Filter<SubscriberDoc> = {
    tenantId,
    resellerId: reseller._id,
    status: { $ne: 'deleted' },
    ...(o.importBatch ? { importBatchId: new ObjectId(o.importBatch) } : {}),
  };
  const rows = await subs.find(filter, { projection: { status: 1, importBatchId: 1 } }).toArray();
  const ids = rows.map((r) => r._id);
  const tally = (key: (r: (typeof rows)[number]) => string) => {
    const n = new Map<string, number>();
    for (const r of rows) n.set(key(r), (n.get(key(r)) ?? 0) + 1);
    return [...n].sort(([a], [b]) => a.localeCompare(b));
  };
  log(
    `selected: ${ids.length} subscribers of ${reseller.code}${o.importBatch ? `, batch ${o.importBatch}` : ''}`,
  );
  for (const [k, n] of tally((r) => r.status)) log(`  status ${k}: ${n}`);
  for (const [k, n] of tally((r) => r.importBatchId?.toHexString() ?? 'none')) log(`  batch ${k}: ${n}`);

  const refuseBilled = async (among: ObjectId[]) => {
    const billed: string[] = [];
    for (const name of ['recharges', 'payments', 'invoices']) {
      const n = (
        await db.collection(name).distinct('subscriberId', { tenantId, subscriberId: { $in: among } })
      ).length;
      if (n) billed.push(`${n} with ${name}`);
    }
    if (billed.length) throw new Error(`refused, billing history exists: ${billed.join(', ')}`);
  };
  await refuseBilled(ids);

  if (!o.apply) {
    log(`dry run, nothing changed; to delete them add: --expect ${ids.length} --apply`);
    return;
  }
  if (o.expect !== ids.length)
    throw new Error(
      `refused, nothing changed: ${ids.length} selected, --expect ${o.expect ?? 'is missing (needed with --apply)'}`,
    );

  let deleted = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    // Read before the billing check: a recharge after it bumps the version, so the delete then skips that subscriber.
    const docs = await subs.find({ ...filter, _id: { $in: batch } }).toArray();
    try {
      await refuseBilled(batch);
    } catch (e) {
      throw new Error(`stopped after ${deleted} deleted: ${(e as Error).message}`, { cause: e });
    }
    for (const cur of docs) {
      const done = await removeSubscriber(mongo, cur, 'cli', async (session, after) => {
        await db.collection<AuditLogDoc>('audit_logs').insertOne(
          {
            _id: new ObjectId(),
            tenantId,
            actor: { id: 'cli', type: 'system', name: 'server command line' },
            action: 'subscriber.delete',
            entity: { type: 'subscriber', id: cur._id.toHexString() },
            ...changes({ ...cur }, { ...after }),
            createdAt: new Date(),
          },
          { session },
        );
      });
      if (done) deleted++;
    }
    log(`${deleted} of ${ids.length} deleted`);
  }
  log(`done: ${deleted} deleted; the worker removes them from RADIUS and disconnects anyone online`);
  if (deleted !== ids.length)
    throw new Error(
      `${ids.length - deleted} changed during the run and were left alone; run the dry run again`,
    );
}
