import type { ObjectId } from 'mongodb';
import type pg from 'pg';
import { USERNAME_COLLATION, type MongoHandle, type SubscriberDoc } from '@isp/db-mongo';
import { flip, type NatEvent } from './nat-archive.js';

export type NatCustomer = Pick<
  SubscriberDoc,
  '_id' | 'username' | 'deletedUsername' | 'customerNo' | 'name' | 'phone' | 'address' | 'email'
> & { createdAt: Date; deletedAt?: Date };

export interface NatHit {
  e: NatEvent;
  /** From the login session at the start of the connection (old lines: from the PPPoE interface). Null = not found. */
  username: string | null;
  customer: NatCustomer | null;
}

/** Connections per query. */
const BATCH = 10_000;

/**
 * Who had the customer-side address when each connection started. Only the last login with that address on that
 * router counts, and only if it was still up at that moment: an older login that was never closed is not an answer.
 * `match`: a connection without NAT is turned round when only its far end was logged in and it still matches.
 */
export async function natCustomers(
  mongo: MongoHandle,
  pool: pg.Pool,
  tenantId: ObjectId,
  events: NatEvent[],
  match: (e: NatEvent) => boolean,
): Promise<NatHit[]> {
  const asked: { i: number; ip: string; far: boolean }[] = [];
  events.forEach((e, i) => {
    if (e.pppoeUser) return;
    asked.push({ i, ip: e.privateIp, far: false });
    const f = flip(e);
    if (f && match(f)) asked.push({ i, ip: f.privateIp, far: true });
  });
  const near = new Map<number, { username: string; since: Date }>();
  const far: typeof near = new Map();
  for (let n = 0; n < asked.length; n += BATCH) {
    const part = asked.slice(n, n + BATCH);
    const r = await pool.query<{ n: number; username: string; since: Date }>(
      `SELECT q.n, a.username, a.since
         FROM unnest($2::int[], $3::inet[], $4::inet[], $5::timestamptz[]) AS q(n, ip, nas, at)
         JOIN tenants t ON t.external_id = $1
         JOIN LATERAL (
           SELECT username, acctstarttime AS since,
                  coalesce(acctstoptime, acctupdatetime + make_interval(secs => 3 * t.interim_interval)) AS until
             FROM radacct a
            WHERE a.tenant_id = t.id AND a.framedipaddress = q.ip AND a.nasipaddress = q.nas
              AND a.acctstarttime <= q.at
            ORDER BY a.acctstarttime DESC LIMIT 1) a ON a.until >= q.at`,
      [
        tenantId.toHexString(),
        part.map((_, k) => k),
        part.map((x) => x.ip),
        part.map((x) => events[x.i]!.router),
        part.map((x) => events[x.i]!.at.toISOString()),
      ],
    );
    for (const row of r.rows) {
      const x = part[row.n]!;
      (x.far ? far : near).set(x.i, { username: row.username, since: row.since });
    }
  }
  const found = events.map((e, i) => {
    if (e.pppoeUser) return { e, username: e.pppoeUser, since: e.at };
    const a = near.get(i);
    const b = a ? undefined : far.get(i);
    return { e: b ? flip(e)! : e, username: (a ?? b)?.username ?? null, since: (a ?? b)?.since ?? e.at };
  });

  const names = [...new Set(found.flatMap((f) => f.username ?? []))];
  const byName = new Map<string, NatCustomer[]>();
  if (names.length) {
    const docs = mongo.db.collection<NatCustomer & { tenantId: ObjectId }>('subscribers').find(
      { tenantId, $or: [{ username: { $in: names } }, { deletedUsername: { $in: names } }] },
      {
        collation: USERNAME_COLLATION,
        projection: {
          username: 1,
          deletedUsername: 1,
          customerNo: 1,
          name: 1,
          phone: 1,
          address: 1,
          email: 1,
          createdAt: 1,
          deletedAt: 1,
        },
      },
    );
    for await (const d of docs) {
      const k = (d.username ?? d.deletedUsername)!.toLowerCase();
      byName.set(k, [...(byName.get(k) ?? []), d]);
    }
  }
  return found.map(({ e, username, since }) => ({
    e,
    username,
    // A deleted customer's username can be given to a new one: the one who had it when the login started.
    customer:
      byName
        .get(username?.toLowerCase() ?? '')
        ?.find((d) => d.createdAt <= since && (!d.deletedAt || d.deletedAt >= since)) ?? null,
  }));
}
