import { randomBytes } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import type pg from 'pg';
import type { Logger } from 'pino';
import type { CoaLogDoc, NasDeviceDoc, OutboxDoc } from '@isp/db-mongo';
import type { CoaResult, RadiusCoaClient } from '@isp/radius-client';

interface Session {
  tenant_ext: string | null;
  subscriber_ext: string | null;
  username: string;
  acctsessionid: string;
  framedip: string | null;
  nasip: string;
  secret: string;
  coa_port: number;
  conn_type: string | null;
}

const SESSION_FROM = `
  SELECT t.external_id AS tenant_ext, s.external_id AS subscriber_ext, a.username, a.acctsessionid, host(a.framedipaddress) AS framedip,
         host(a.nasipaddress) AS nasip, n.secret, n.coa_port, s.conn_type
    FROM radacct a
    JOIN tenants t ON t.id = a.tenant_id
    JOIN nas n ON n.nasname = a.nasipaddress AND n.tenant_id = a.tenant_id
    LEFT JOIN subscribers s ON s.tenant_id = a.tenant_id AND s.username = a.username`;
const SESSION_SQL = `${SESSION_FROM}
   WHERE a.acctstoptime IS NULL
     AND a.acctupdatetime > now() - make_interval(secs => 3 * t.interim_interval)`;

export type CoaAction = NonNullable<OutboxDoc['coa']>;

/**
 * Test CoA asked by any of the settled rows, for the newest request among them (rows queued before the stale guard
 * carry no time: null, no guard).
 */
export function probeOf(rows: Pick<OutboxDoc, 'coaProbe' | 'coaProbeRequestedAt'>[]): {
  requestedAt: Date | null;
} | null {
  const asked = rows.filter((r) => r.coaProbe);
  if (!asked.length) return null;
  const times = asked.map((r) => r.coaProbeRequestedAt?.getTime() ?? 0);
  const latest = Math.max(...times);
  return { requestedAt: latest > 0 ? new Date(latest) : null };
}

/** Disconnect beats rate change; the first reason of the strongest action wins. */
export function strongest(list: (OutboxDoc['coa'] | undefined)[]): CoaAction | undefined {
  const all = list.filter((c): c is CoaAction => !!c);
  return all.find((c) => c.action === 'disconnect') ?? all[0];
}

/**
 * Sends CoA / Disconnect-Request for live sessions after their RADIUS rows changed (TRD §6.4) and records every
 * attempt in coa_log. Best effort: a router that does not answer never blocks the sync itself.
 */
export class CoaSender {
  constructor(
    private readonly pool: pg.Pool,
    private readonly db: Db,
    private readonly client: RadiusCoaClient,
    private readonly log: Logger,
  ) {}

  /**
   * Router setup check: a Disconnect-Request for a session that does not exist. An ACK or NAK is an authenticated
   * reply (path, firewall and secret work); no customer is affected. Result on nas_devices.coaProbe; never throws.
   */
  async probeNas(id: ObjectId, requestedAt: Date | null = null): Promise<void> {
    const devices = this.db.collection<NasDeviceDoc>('nas_devices');
    // Superseded by a newer request (new attempt, Re-test): its own row sends the test.
    if (requestedAt && !(await devices.countDocuments({ _id: id, 'coaProbe.requestedAt': requestedAt })))
      return;
    let set: Record<string, unknown>;
    try {
      const { rows } = await this.pool.query<{ host: string; secret: string; coa_port: number }>(
        'SELECT host(nasname) AS host, secret, coa_port FROM nas WHERE external_id = $1',
        [id.toHexString()],
      );
      const n = rows[0];
      if (!n) set = { 'coaProbe.result': 'error', 'coaProbe.message': 'router not in RADIUS yet' };
      else {
        const r = await this.client.disconnect(
          { host: n.host, port: n.coa_port, secret: n.secret },
          { userName: 'isp-radius-coa-check', acctSessionId: `isp-check-${randomBytes(6).toString('hex')}` },
        );
        set = {
          'coaProbe.result': r.result,
          'coaProbe.latencyMs': Math.round(r.latencyMs),
          ...(r.errorCause !== undefined ? { 'coaProbe.errorCause': r.errorCause } : {}),
        };
      }
    } catch (e) {
      set = {
        'coaProbe.result': 'error',
        'coaProbe.message': (e instanceof Error ? e.message : String(e)).slice(0, 200),
      };
    }
    const unset = Object.fromEntries(
      ['coaProbe.latencyMs', 'coaProbe.errorCause', 'coaProbe.message']
        .filter((k) => !(k in set))
        .map((k) => [k, '' as const]),
    );
    await devices
      // Only the request this test was sent for: a newer request (new attempt, Re-test) is never overwritten (CHR-005).
      .updateOne(
        { _id: id, ...(requestedAt ? { 'coaProbe.requestedAt': requestedAt } : {}) },
        { $set: { ...set, 'coaProbe.at': new Date() }, $unset: unset },
      )
      .catch((err: unknown) => this.log.warn({ err }, 'coa probe result not saved'));
  }

  private async record(entry: Omit<CoaLogDoc, '_id' | 'createdAt'>): Promise<void> {
    await this.db.collection('coa_log').insertOne({ ...entry, createdAt: new Date() });
  }

  /** The reply FreeRADIUS would give now; null when it cannot be read (then we disconnect instead). */
  private async reply(nasip: string, username: string): Promise<Map<string, string> | null> {
    try {
      const r = await this.pool.query<{ attribute: string; value: string }>(
        'SELECT attribute, value FROM radius_reply($1::inet, $2)',
        [nasip, username],
      );
      return new Map(r.rows.map((x) => [x.attribute, x.value]));
    } catch (err) {
      this.log.warn({ err }, 'radius_reply not readable; falling back to disconnect');
      return null;
    }
  }

  private async one(s: Session, tenantId: ObjectId, subscriberId: ObjectId, coa: CoaAction): Promise<void> {
    if (s.conn_type === 'static') {
      // MikroTik takes no CoA for DHCP leases; the lease (Session-Timeout ≤ 1 h) re-asks RADIUS and gets the change.
      await this.record({
        tenantId,
        subscriberId,
        username: s.username,
        nasIp: s.nasip,
        type: coa.action === 'update' ? 'coa' : 'disconnect',
        result: 'skipped_unsupported',
        trigger: { type: coa.reason },
      });
      return;
    }
    const target = { host: s.nasip, port: s.coa_port, secret: s.secret };
    const session = {
      userName: s.username,
      acctSessionId: s.acctsessionid,
      ...(s.framedip ? { framedIp: s.framedip } : {}),
    };
    const base = {
      tenantId,
      subscriberId,
      username: s.username,
      nasIp: s.nasip,
      trigger: { type: coa.reason },
    };
    const log = (type: 'coa' | 'disconnect', r: CoaResult | Error, attributes?: Record<string, string>) =>
      this.record({
        ...base,
        type,
        ...(attributes ? { attributes } : {}),
        ...(r instanceof Error
          ? { result: 'error' as const }
          : {
              result: r.result,
              latencyMs: Math.round(r.latencyMs),
              ...(r.errorCause !== undefined ? { errorCause: r.errorCause } : {}),
            }),
      });

    if (coa.action === 'update') {
      const reply = await this.reply(s.nasip, s.username);
      const rate = reply?.get('Mikrotik-Rate-Limit');
      // Entering or leaving an address list (expired / fup) needs a fresh login, not a rate change.
      if (reply && rate && !reply.has('Mikrotik-Address-List')) {
        const r = await this.client.changeRate(target, session, { rateLimit: rate }).catch((e: Error) => e);
        await log('coa', r, { 'Mikrotik-Rate-Limit': rate });
        if (!(r instanceof Error) && r.result === 'ack') return;
      }
    }
    const r = await this.client.disconnect(target, session).catch((e: Error) => e);
    // The usual answer for a replaced session, no such session (RouterOS 6 and 7 say 406, RFC 5176 says 503): it had
    // already ended, nothing to report.
    if (coa.reason === 'replaced' && !(r instanceof Error) && [406, 503].includes(r.errorCause ?? 0)) return;
    await log('disconnect', r);
  }

  async forSubscriber(
    tenantId: ObjectId,
    subscriberId: ObjectId,
    username: string,
    coa: CoaAction,
  ): Promise<number> {
    const { rows } = await this.pool.query<Session>(
      `${SESSION_SQL} AND t.external_id = $1 AND a.username = $2`,
      [tenantId.toHexString(), username],
    );
    if (!rows.length) {
      await this.record({
        tenantId,
        subscriberId,
        username,
        nasIp: '',
        type: coa.action === 'update' ? 'coa' : 'disconnect',
        result: 'skipped_offline',
        trigger: { type: coa.reason },
      });
      return 0;
    }
    await Promise.all(rows.map((s) => this.one(s, tenantId, subscriberId, coa)));
    return rows.length;
  }

  /**
   * ISPs that reject expired customers: disconnect anyone still online past expiry (Session-Timeout normally ends the
   * session; this catches expiry moved back, plan removed, or sessions older than the setting). Bounded per run.
   */
  async expiredSweep(limit = 500): Promise<number> {
    const { rows } = await this.pool.query<Session>(
      `${SESSION_SQL}
         AND t.expired_mode = 'reject' AND s.external_id IS NOT NULL AND t.external_id IS NOT NULL
         AND s.conn_type <> 'static'
         AND (s.plan_id IS NULL OR s.expires_at <= now())
         -- Confirm-mode learning window on this router: the reseller's old RADIUS decides who is online.
         AND NOT EXISTS (SELECT 1 FROM learn_windows w
                          WHERE w.reseller_ext = n.reseller_ext AND w.mode = 'confirm' AND w.until > now())
       LIMIT $1`,
      [limit],
    );
    await Promise.all(
      rows.map((s) =>
        this.one(s, new ObjectId(s.tenant_ext!), new ObjectId(s.subscriber_ext!), {
          action: 'disconnect',
          reason: 'expired',
        }),
      ),
    );
    return rows.length;
  }

  /**
   * Old sessions whose device started a new one (radius_acct): the router drops them if they are still alive. Each is
   * asked once; one that survives (router unreachable) is queued again by its next Interim. A session ID the router
   * has since given to a live session of the same customer is left alone.
   */
  async replacedSweep(limit = 500): Promise<number> {
    const { rows } = await this.pool.query<Session>(
      `WITH q AS (DELETE FROM sessions_to_disconnect
                   WHERE radacctid IN (SELECT radacctid FROM sessions_to_disconnect LIMIT $1)
                  RETURNING radacctid)
       ${SESSION_FROM}
       WHERE a.radacctid IN (SELECT radacctid FROM q)
         AND s.external_id IS NOT NULL AND t.external_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM radacct b
                          WHERE b.tenant_id = a.tenant_id AND b.username = a.username AND b.acctstoptime IS NULL
                            AND b.nasipaddress = a.nasipaddress AND b.acctsessionid = a.acctsessionid)`,
      [limit],
    );
    await Promise.all(
      rows.map((s) =>
        this.one(s, new ObjectId(s.tenant_ext!), new ObjectId(s.subscriber_ext!), {
          action: 'disconnect',
          reason: 'replaced',
        }),
      ),
    );
    return rows.length;
  }

  /** New plan speed for everyone on the plan who is online now. */
  /** Plan edit: new speeds by CoA (update); a new address type by Disconnect (an address cannot change by CoA). */
  async forPlan(tenantId: ObjectId, planExt: string, coa: CoaAction): Promise<number> {
    const { rows } = await this.pool.query<Session>(
      `${SESSION_SQL} AND s.plan_id = (SELECT id FROM plans WHERE external_id = $1)`,
      [planExt],
    );
    return this.all(tenantId, rows, coa);
  }

  /** Disconnects sessions on one router whose plan takes the router's default pool (address type set). */
  async forNasPools(tenantId: ObjectId, nasExt: string): Promise<number> {
    const { rows } = await this.pool.query<Session>(
      `${SESSION_SQL} AND n.external_id = $1
         AND s.plan_id IN (SELECT id FROM plans WHERE addr_type IS NOT NULL)`,
      [nasExt],
    );
    return this.all(tenantId, rows, { action: 'disconnect', reason: 'network' });
  }

  private async all(tenantId: ObjectId, rows: Session[], coa: CoaAction): Promise<number> {
    await Promise.all(
      rows
        .filter((s) => s.subscriber_ext)
        .map((s) => this.one(s, tenantId, new ObjectId(s.subscriber_ext!), coa)),
    );
    return rows.length;
  }
}
