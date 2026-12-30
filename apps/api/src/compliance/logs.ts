import { isIP } from 'node:net';
import { Controller, Get, Inject, Injectable, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ObjectId } from 'mongodb';
import type pg from 'pg';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { z } from 'zod';
import {
  USERNAME_COLLATION,
  type MongoHandle,
  type NasDeviceDoc,
  type ResellerDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { assertStaff, requireTenant } from '../billing/common.js';
import { CONFIG, type Config } from '../config.js';
import { AppError } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { MONGO, RADIUS_DB } from '../infra/infra.module.js';
import { XLSX_MIME } from '../subscribers/excel.js';
import { eitherWay, NatArchive, type NatEvent } from './nat-archive.js';
import { natCustomers, type NatHit } from './nat-customers.js';

/**
 * Compliance logs page (DoT / law-enforcement requests): RADIUS session logs and router NAT logs for a date range,
 * filtered, previewed and downloaded as .xlsx in the ISP's usual template (one sheet per IST day, DD-MM-YYYY,
 * newest first). ISP staff with `compliance.export` only; every preview and download is audited.
 */

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
/** Longest session we look back for when a session started before the range (bounds the partition scan). */
const LONGEST_SESSION_DAYS = 45;
export const MAX_DAYS = { session: 31, nat: 7 } as const;
/** Rows per download. The file is built in memory: 100,000 NAT rows take ~530 MB of the API's 768 MB. */
export const MAX_ROWS = { session: 200_000, nat: 100_000 } as const;
const PREVIEW_ROWS = 100;

export const SESSION_HEADER = [
  'User Id',
  'Customer Name',
  'PHONE',
  'MACID',
  'Framed IP Address',
  'Nas IP Address',
  'Session Time(Min.)',
  'Total Volume(MB)',
  'Call Start date',
  'Call End Date',
  'Reseller',
  'LCO',
  'Address',
  'Area',
  'City',
] as const;
/** DoT's order for NAT records, then who it was. */
export const NAT_HEADER = [
  'Start Time',
  'End Time',
  'Source IP',
  'Source Port',
  'Translated IP',
  'Translated Port',
  'Destination IP',
  'Destination Port',
  'Router',
  'Username',
  'Customer Number',
  'Name',
  'Phone',
  'Address',
  'Email',
] as const;

const day = z.string().regex(/^\d{4}-\d\d-\d\d$/, 'YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'HH:MM:SS');
const ipv4 = z
  .string()
  .trim()
  .refine((s) => isIP(s) === 4, 'must be an IPv4 address');
const portNo = z.coerce.number().int().min(1).max(65535);
const hexId = z.string().regex(/^[0-9a-f]{24}$/i, 'invalid id');

export const logsQuery = z.object({
  type: z.enum(['session', 'nat']),
  /** IST days, inclusive. */
  from: day,
  to: day,
  /** IST time on the first and last day, both inclusive; without: the whole day. */
  fromTime: time.optional(),
  toTime: time.optional(),
  /** Session filters. */
  username: z.string().trim().min(1).max(64).optional(),
  ip: ipv4.optional(),
  mac: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{2}([:-]?[0-9a-f]{2}){5}$/i, 'MAC like AA:BB:CC:DD:EE:FF')
    .optional(),
  nasIp: ipv4.optional(),
  resellerId: hexId.optional(),
  /** NAT filters (router filter shared with `nasIp`). */
  srcIp: ipv4.optional(),
  srcPort: portNo.optional(),
  dstIp: ipv4.optional(),
  dstPort: portNo.optional(),
  natIp: ipv4.optional(),
  natPort: portNo.optional(),
  protocol: z.enum(['TCP', 'UDP', 'ICMP']).optional(),
});
type LogsQuery = z.output<typeof logsQuery>;

const sessionRow = z.object({
  username: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  mac: z.string().nullable(),
  framedIp: z.string().nullable(),
  nasIp: z.string(),
  minutes: z.number(),
  volumeMb: z.number(),
  start: z.string(),
  end: z.string().nullable(),
  reseller: z.string().nullable(),
  lco: z.string().nullable(),
  address: z.string().nullable(),
  area: z.string().nullable(),
  city: z.string().nullable(),
});
const natRow = z.object({
  at: z.string(),
  /** Null: still `open`, or an old NAT line (start only). */
  end: z.string().nullable(),
  open: z.boolean(),
  bytes: z.number().nullable(),
  router: z.string(),
  routerName: z.string().nullable(),
  protocol: z.string(),
  src: z.string(),
  dst: z.string(),
  nat: z.string(),
  /** From the login session when the connection started; null = not found. */
  username: z.string().nullable(),
  customer: z
    .object({
      id: z.string(),
      username: z.string(),
      customerNo: z.string(),
      name: z.string(),
      phone: z.string(),
      address: z.string(),
      email: z.string().nullable(),
    })
    .nullable(),
});
export const logsPreview = z.object({
  type: z.enum(['session', 'nat']),
  /** First rows (sessions newest first, NAT oldest first). */
  sessions: z.array(sessionRow),
  nat: z.array(natRow),
  /** Sessions: exact count. NAT: matches found while scanning (stops at the download cap). */
  total: z.number(),
  /** More rows exist than a single download can hold: narrow the dates or add a filter. */
  overLimit: z.boolean(),
  maxRows: z.number(),
  /** NAT archive configured on this server. */
  natConfigured: z.boolean(),
  /** IST days in the range with no NAT file on this server (older than 60 days are off-site, or logging was off). */
  natMissingDays: z.array(z.string()),
});

export const natRouters = z.object({
  /** NAT archive configured on this server. */
  configured: z.boolean(),
  /** Every router of the ISP, by name. */
  items: z.array(z.object({ name: z.string(), ip: z.string(), lastNatLogAt: z.string().nullable() })),
});

const istDayKey = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const istStart = (d: string) => new Date(`${d}T00:00:00+05:30`);
/** "2026-08-30T00:14:00.018+05:30" */
const istIso = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().replace('Z', '+05:30');
/** Wall-clock IST as a Date for Excel (Excel dates carry no zone). */
const istWall = (d: Date) => new Date(d.getTime() + IST_MS);
const sheetName = (key: string) => `${key.slice(8, 10)}-${key.slice(5, 7)}-${key.slice(0, 4)}`;
const addr = (ip: string, port: number | null) => (port === null ? ip : `${ip}:${port}`);
const fullAddress = (a: SubscriberDoc['address']) =>
  [a.line1, a.line2, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ');
const normMac = (m: string) =>
  m
    .replace(/[^0-9a-f]/gi, '')
    .toUpperCase()
    .replace(/(..)(?!$)/g, '$1:');
/** Indian mobiles as in the template (10 digits); anything else as written. */
const phoneOut = (p: string | null) => {
  if (!p) return null;
  const m = /^\+91(\d{10})$/.exec(p);
  return m ? Number(m[1]) : p;
};

interface SessionRec {
  username: string;
  framedIp: string | null;
  nasIp: string;
  mac: string | null;
  start: Date;
  stop: Date | null;
  secs: number;
  bytes: number;
}
interface Person {
  name: string;
  phone: string;
  reseller: string | null;
  lco: string | null;
  address: string;
  area: string | null;
  city: string | null;
}

@Injectable()
export class ComplianceLogs {
  private readonly archive: NatArchive;

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(RADIUS_DB) private readonly pool: pg.Pool | null,
    @Inject(CONFIG) config: Config,
  ) {
    this.archive = new NatArchive(config.NAT_ARCHIVE_DIR);
  }

  private range(q: LogsQuery) {
    const fromDay = istStart(q.from);
    const toDay = istStart(q.to);
    if (Number.isNaN(fromDay.getTime()) || Number.isNaN(toDay.getTime())) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Invalid date');
    }
    const at = (d: string, t: string) => new Date(`${d}T${t.length === 5 ? `${t}:00` : t}+05:30`).getTime();
    const from = new Date(q.fromTime ? at(q.from, q.fromTime) : fromDay);
    const end = q.toTime ? at(q.to, q.toTime) + 999 : toDay.getTime() + DAY_MS - 1;
    if (end < from.getTime()) throw new AppError(400, 'VALIDATION_FAILED', '"To" is before "From"');
    const days = Math.round((toDay.getTime() - fromDay.getTime()) / DAY_MS) + 1;
    if (days > MAX_DAYS[q.type]) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        `Up to ${MAX_DAYS[q.type]} days per ${q.type === 'nat' ? 'NAT' : 'session'} log download`,
      );
    }
    const to = new Date(Math.min(end, Date.now()));
    const keys = Array.from({ length: days }, (_, i) => istDayKey(new Date(fromDay.getTime() + i * DAY_MS)));
    return { from, to, keys };
  }

  private filtersForAudit(q: LogsQuery) {
    return Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined));
  }

  async natRouters(ctx: AuthContext): Promise<z.output<typeof natRouters>> {
    assertStaff(ctx, 'read compliance logs');
    const routers = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .find(
        { tenantId: requireTenant(ctx), status: { $ne: 'deleted' }, ip: { $type: 'string' } },
        { projection: { name: 1, ip: 1 } },
      )
      .sort({ name: 1 })
      .toArray();
    return {
      configured: this.archive.configured,
      items: await Promise.all(
        routers.map(async (r) => ({
          name: r.name,
          ip: r.ip!,
          lastNatLogAt: (await this.archive.lastReceived(r.ip!))?.toISOString() ?? null,
        })),
      ),
    };
  }

  async preview(ctx: AuthContext, q: LogsQuery): Promise<z.output<typeof logsPreview>> {
    assertStaff(ctx, 'read compliance logs');
    const tenantId = requireTenant(ctx);
    const r = this.range(q);
    noteChange({ after: { ...this.filtersForAudit(q), preview: true } });
    const base = {
      type: q.type,
      sessions: [],
      nat: [],
      maxRows: MAX_ROWS[q.type],
      natConfigured: this.archive.configured,
      natMissingDays: [],
    };
    if (q.type === 'session') {
      const { rows, total } = await this.sessions(tenantId, q, r, PREVIEW_ROWS, true);
      const people = await this.people(tenantId, rows);
      return {
        ...base,
        sessions: rows.map((s) => this.sessionView(s, people)),
        total,
        overLimit: total > MAX_ROWS.session,
      };
    }
    const n = await this.natScan(tenantId, q, r, MAX_ROWS.nat + 1);
    const first = await this.whoWas(tenantId, q, n.events.slice(0, PREVIEW_ROWS));
    return {
      ...base,
      nat: first.map(({ e, username, customer: c }) => ({
        at: istIso(e.at),
        end: e.end ? istIso(e.end) : null,
        open: e.open,
        bytes: e.bytes,
        router: e.router,
        routerName: n.names.get(e.router) ?? null,
        protocol: e.proto,
        src: addr(e.privateIp, e.privatePort),
        dst: addr(e.destIp, e.destPort),
        nat: addr(e.publicIp, e.publicPort),
        username,
        customer: c
          ? {
              id: c._id.toHexString(),
              username: username!,
              customerNo: c.customerNo,
              name: c.name,
              phone: c.phone,
              address: fullAddress(c.address),
              email: c.email ?? null,
            }
          : null,
      })),
      total: Math.min(n.events.length, MAX_ROWS.nat),
      overLimit: n.truncated,
      natMissingDays: n.missing,
    };
  }

  async export(ctx: AuthContext, q: LogsQuery): Promise<{ file: Buffer; name: string }> {
    assertStaff(ctx, 'download compliance logs');
    const tenantId = requireTenant(ctx);
    const r = this.range(q);
    const tooMany = () =>
      new AppError(
        413,
        'PAYLOAD_TOO_LARGE',
        `More than ${MAX_ROWS[q.type].toLocaleString('en-IN')} rows. Narrow the dates or add a filter (IP, user, router).`,
      );
    const byDay = new Map<string, unknown[][]>(r.keys.map((k) => [k, []]));
    let count = 0;
    if (q.type === 'session') {
      const { rows } = await this.sessions(tenantId, q, r, MAX_ROWS.session + 1, false);
      if (rows.length > MAX_ROWS.session) throw tooMany();
      const people = await this.people(tenantId, rows);
      for (const s of rows) {
        const v = this.sessionView(s, people);
        const cells = [
          v.username,
          v.name,
          phoneOut(v.phone),
          v.mac,
          v.framedIp,
          v.nasIp,
          v.minutes,
          v.volumeMb,
          { type: Date, value: istWall(s.start), format: 'dd-mm-yyyy hh:mm:ss' },
          s.stop ? { type: Date, value: istWall(s.stop), format: 'dd-mm-yyyy hh:mm:ss' } : null,
          v.reseller,
          v.lco,
          v.address,
          v.area,
          v.city,
        ];
        // A session shows on every IST day it was connected, as in the template.
        const last = istDayKey(s.stop ?? r.to);
        for (const k of r.keys) if (k >= istDayKey(s.start) && k <= last) byDay.get(k)!.push(cells);
        count++;
      }
    } else {
      const n = await this.natScan(tenantId, q, r, MAX_ROWS.nat + 1);
      if (n.truncated) throw tooMany();
      for (const { e, username, customer: c } of await this.whoWas(tenantId, q, n.events)) {
        // Started before the range (still up in it): on the first day's sheet.
        const k = istDayKey(e.at);
        byDay
          .get(k < r.keys[0]! ? r.keys[0]! : k)
          ?.push([
            istIso(e.at),
            e.end ? istIso(e.end) : e.open ? 'Still open' : null,
            e.privateIp,
            e.privatePort,
            e.publicIp,
            e.publicPort,
            e.destIp,
            e.destPort,
            n.names.get(e.router) ?? e.router,
            username ?? 'Not found',
            c?.customerNo,
            c?.name,
            phoneOut(c?.phone ?? null),
            c && fullAddress(c.address),
            c?.email,
          ]);
        count++;
      }
    }
    const header = (q.type === 'session' ? SESSION_HEADER : NAT_HEADER).map((v) => ({
      value: v,
      fontWeight: 'bold' as const,
    }));
    const widths =
      q.type === 'session'
        ? [20, 24, 13, 19, 16, 16, 10, 10, 20, 20, 28, 20, 48, 16, 14]
        : [30, 30, 16, 8, 16, 8, 16, 8, 20, 20, 16, 24, 13, 48, 28];
    const sheets = [...r.keys].reverse().map((k) => ({
      sheet: sheetName(k),
      data: [header, ...byDay.get(k)!] as SheetData,
      stickyRowsCount: 1,
      columns: widths.map((width) => ({ width })),
    }));
    noteChange({ after: { ...this.filtersForAudit(q), rows: count } });
    const file = await writeXlsxFile(sheets).toBuffer();
    const label = q.type === 'session' ? 'Session_Logs' : 'NAT_Logs';
    return { file, name: `${label}_${q.from}_to_${q.to}.xlsx` };
  }

  private async pgTenantId(tenantId: ObjectId): Promise<number | null> {
    if (!this.pool) return null;
    const r = await this.pool.query<{ id: number }>('SELECT id FROM tenants WHERE external_id = $1', [
      tenantId.toHexString(),
    ]);
    return r.rows[0]?.id ?? null;
  }

  private async sessions(
    tenantId: ObjectId,
    q: LogsQuery,
    r: { from: Date; to: Date },
    limit: number,
    withTotal: boolean,
  ): Promise<{ rows: SessionRec[]; total: number }> {
    const tid = await this.pgTenantId(tenantId);
    if (tid === null || !this.pool) return { rows: [], total: 0 };
    const params: unknown[] = [tid, r.from.toISOString(), r.to.toISOString(), LONGEST_SESSION_DAYS];
    const where = [
      'a.tenant_id = $1',
      'a.acctstarttime <= $3',
      'a.acctstarttime > $2::timestamptz - make_interval(days => $4::int)',
      '(a.acctstoptime IS NULL OR a.acctstoptime >= $2)',
    ];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.username) add('lower(a.username) = lower(?)', q.username);
    if (q.ip) add('a.framedipaddress = ?::inet', q.ip);
    if (q.nasIp) add('a.nasipaddress = ?::inet', q.nasIp);
    if (q.mac) {
      add(
        "upper(regexp_replace(coalesce(a.callingstationid, ''), '[^0-9A-Fa-f]', '', 'g')) = ?",
        q.mac.replace(/[^0-9a-f]/gi, '').toUpperCase(),
      );
    }
    if (q.resellerId) {
      const names = await this.branchUsernames(tenantId, new ObjectId(q.resellerId));
      add('lower(a.username) = ANY(?::text[])', names);
    }
    const sqlWhere = where.join(' AND ');
    params.push(limit);
    const rows = await this.pool.query<{
      username: string;
      framed_ip: string | null;
      nas_ip: string;
      mac: string | null;
      start: Date;
      stop: Date | null;
      secs: string;
      bytes: string;
    }>(
      `SELECT a.username, host(a.framedipaddress) AS framed_ip, host(a.nasipaddress) AS nas_ip,
              a.callingstationid AS mac, a.acctstarttime AS start, a.acctstoptime AS stop,
              a.acctsessiontime AS secs, a.acctinputoctets + a.acctoutputoctets AS bytes
         FROM radacct a WHERE ${sqlWhere}
        ORDER BY a.acctstarttime DESC LIMIT $${params.length}`,
      params,
    );
    let total = rows.rows.length;
    if (withTotal && total === limit) {
      const c = await this.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM radacct a WHERE ${sqlWhere}`,
        params.slice(0, -1),
      );
      total = Number(c.rows[0]!.n);
    }
    return {
      total,
      rows: rows.rows.map((x) => ({
        username: x.username,
        framedIp: x.framed_ip,
        nasIp: x.nas_ip,
        mac: x.mac ? normMac(x.mac) : null,
        start: x.start,
        stop: x.stop,
        secs: Number(x.secs),
        bytes: Number(x.bytes),
      })),
    };
  }

  /** Lower-cased usernames (current and deleted) of every customer in a reseller's branch. */
  private async branchUsernames(tenantId: ObjectId, resellerId: ObjectId): Promise<string[]> {
    const docs = await this.mongo.db
      .collection<SubscriberDoc>('subscribers')
      .find(
        { tenantId, $or: [{ resellerId }, { ancestors: resellerId }] },
        { projection: { username: 1, deletedUsername: 1 } },
      )
      .toArray();
    return [
      ...new Set(docs.flatMap((d) => [d.username, d.deletedUsername]).filter((u): u is string => !!u)),
    ].map((u) => u.toLowerCase());
  }

  /** Name, phone, address and the reseller (level 1) / LCO (the customer's own reseller below level 1). */
  private async people(tenantId: ObjectId, rows: SessionRec[]): Promise<Map<string, Person>> {
    const names = [...new Set(rows.map((r) => r.username))];
    const out = new Map<string, Person>();
    if (!names.length) return out;
    const subs = await this.mongo.db
      .collection<SubscriberDoc>('subscribers')
      .find(
        { tenantId, $or: [{ username: { $in: names } }, { deletedUsername: { $in: names } }] },
        {
          collation: USERNAME_COLLATION,
          projection: {
            username: 1,
            deletedUsername: 1,
            name: 1,
            phone: 1,
            address: 1,
            resellerId: 1,
            ancestors: 1,
          },
        },
      )
      .toArray();
    const ids = [...new Set(subs.flatMap((s) => [...s.ancestors, ...(s.resellerId ? [s.resellerId] : [])]))];
    const resellers = new Map(
      (
        await this.mongo.db
          .collection<ResellerDoc>('resellers')
          .find({ _id: { $in: ids } }, { projection: { name: 1 } })
          .toArray()
      ).map((r) => [r._id.toHexString(), r.name]),
    );
    const nameOf = (id: ObjectId | undefined) => (id ? (resellers.get(id.toHexString()) ?? null) : null);
    for (const s of subs) {
      const top = s.ancestors[0] ?? s.resellerId ?? undefined;
      const own = s.resellerId ?? undefined;
      const p: Person = {
        name: s.name,
        phone: s.phone,
        reseller: nameOf(top),
        lco: own && top && !own.equals(top) ? nameOf(own) : null,
        address: [s.address.line1, s.address.district, s.address.state, s.address.pincode]
          .filter(Boolean)
          .join(', '),
        area: s.address.line2 ?? null,
        city: s.address.city || null,
      };
      for (const u of [s.username, s.deletedUsername]) if (u) out.set(u.toLowerCase(), p);
    }
    return out;
  }

  private sessionView(s: SessionRec, people: Map<string, Person>): z.output<typeof sessionRow> {
    const p = people.get(s.username.toLowerCase());
    const secs = s.stop ? s.secs : Math.max(s.secs, (Date.now() - s.start.getTime()) / 1000);
    return {
      username: s.username,
      name: p?.name ?? null,
      phone: p?.phone ?? null,
      mac: s.mac,
      framedIp: s.framedIp,
      nasIp: s.nasIp,
      minutes: Math.round(secs / 60),
      volumeMb: Math.round(s.bytes / 1_048_576),
      start: istIso(s.start),
      end: s.stop ? istIso(s.stop) : null,
      reseller: p?.reseller ?? null,
      lco: p?.lco ?? null,
      address: p?.address ?? null,
      area: p?.area ?? null,
      city: p?.city ?? null,
    };
  }

  private match(q: LogsQuery) {
    return (e: NatEvent) =>
      (!q.protocol || e.proto === q.protocol) &&
      (!q.srcIp || e.privateIp === q.srcIp) &&
      (!q.srcPort || e.privatePort === q.srcPort) &&
      (!q.dstIp || e.destIp === q.dstIp) &&
      (!q.dstPort || e.destPort === q.dstPort) &&
      (!q.natIp || e.publicIp === q.natIp) &&
      (!q.natPort || e.publicPort === q.natPort);
  }

  private whoWas(tenantId: ObjectId, q: LogsQuery, events: NatEvent[]): Promise<NatHit[]> {
    // Without a RADIUS database natScan() finds nothing.
    return this.pool
      ? natCustomers(this.mongo, this.pool, tenantId, events, this.match(q))
      : Promise.resolve([]);
  }

  private async natScan(
    tenantId: ObjectId,
    q: LogsQuery,
    r: { from: Date; to: Date; keys: string[] },
    limit: number,
  ): Promise<{
    events: NatEvent[];
    truncated: boolean;
    missing: string[];
    /** Router name by IP. */
    names: Map<string, string | null>;
  }> {
    if (!this.archive.configured || !this.pool) {
      return { events: [], truncated: false, missing: r.keys, names: new Map() };
    }
    const nas = await this.pool.query<{ ip: string; name: string | null }>(
      `SELECT host(n.nasname) AS ip, n.shortname AS name FROM nas n JOIN tenants t ON t.id = n.tenant_id WHERE t.external_id = $1`,
      [tenantId.toHexString()],
    );
    let routers = nas.rows.map((x) => x.ip);
    if (q.nasIp) routers = routers.filter((ip) => ip === q.nasIp);
    // The address may be on either side of the line (connections without NAT, from outside).
    const [ip, port] = q.natIp ? [q.natIp, q.natPort] : q.srcIp ? [q.srcIp, q.srcPort] : [q.dstIp, q.dstPort];
    const needle = ip && port ? `${ip}:${port}` : ip;
    let found;
    try {
      found = await this.archive.range({
        from: r.from,
        to: r.to,
        routers,
        needle,
        pick: eitherWay(this.match(q)),
        limit,
      });
    } catch (e) {
      if ((e as Error).message === 'BUSY') {
        throw new AppError(
          429,
          'TOO_MANY_ATTEMPTS',
          'Another NAT log search is running. Try again in a minute.',
        );
      }
      throw e;
    }
    // Archive files are named by the server's date; a day counts as present if its file (or a neighbour's) exists.
    const missing = found.truncated ? [] : r.keys.filter((k) => !found.daysOnDisk.has(k));
    return {
      events: found.events,
      truncated: found.truncated,
      missing,
      names: new Map(nas.rows.map((x) => [x.ip, x.name])),
    };
  }
}

@Controller('compliance')
export class ComplianceLogsController {
  constructor(@Inject(ComplianceLogs) private readonly s: ComplianceLogs) {}

  @Get('logs')
  @Endpoint({
    summary: 'Session or NAT logs for a date range: count and first rows (audited)',
    tags: ['compliance'],
    permission: 'compliance.export',
    audit: 'compliance.logs_preview',
    query: logsQuery,
    response: logsPreview,
  })
  preview(@Ctx() ctx: AuthContext, @Query() q: LogsQuery) {
    return this.s.preview(ctx, q);
  }

  @Get('nat-routers')
  @Endpoint({
    summary: 'Every router with the time its last NAT log line arrived (null = never)',
    tags: ['compliance'],
    permission: 'compliance.export',
    response: natRouters,
  })
  natRouters(@Ctx() ctx: AuthContext) {
    return this.s.natRouters(ctx);
  }

  @Get('logs/export')
  @Endpoint({
    summary: 'Download session or NAT logs as .xlsx, one sheet per IST day (audited)',
    tags: ['compliance'],
    permission: 'compliance.export',
    audit: 'compliance.logs_export',
    query: logsQuery,
  })
  async export(
    @Ctx() ctx: AuthContext,
    @Query() q: LogsQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { file, name } = await this.s.export(ctx, q);
    void reply
      .header('content-type', XLSX_MIME)
      .header('content-disposition', `attachment; filename="${name}"`);
    return file;
  }
}
