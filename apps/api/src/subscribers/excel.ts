import { Controller, Get, HttpCode, Inject, Injectable, Param, Post, Query, Req, Res } from '@nestjs/common';
import { FIXED_NEEDS_ROUTER } from './fixed-ip-router.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ObjectId, type Filter } from 'mongodb';
import readXlsxFile from 'read-excel-file/node';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  connectionTypeOf,
  ScopedDb,
  type ImportBatchDoc,
  type ImportRowDoc,
  type MongoHandle,
  type PlanDoc,
  type ResellerDoc,
  sellablePlans,
  type SubscriberDoc,
  type TenantDoc,
  planAssignedIn,
  planSelections,
  USERNAME_COLLATION,
  LIVE_SUBSCRIBER_STATUSES,
  learningOpen,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { hexId, idParams, phone } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { staticIpCheck } from './static-ip-check.js';
import { createBody, newPassword, toNewSubscriber } from './subscribers.js';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const IMPORT_PATH = '/api/v1/subscribers/import';
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 50_000;
const RESPONSE_ERRORS = 200;

interface Column {
  key: string;
  required?: boolean;
  example: string;
  help: string;
  /** Path in the create body; validation messages are reported under this column. */
  path: string;
}

/** The template, the import parser and the export all use this one list. */
export const COLUMNS: readonly Column[] = [
  {
    key: 'username',
    required: true,
    example: 'rahul01',
    help: 'PPPoE username: 3-64 letters, digits . _ @ -',
    path: 'username',
  },
  {
    key: 'pppoe_password',
    example: '',
    help: 'Leave empty to generate one (reveal it later on the subscriber page)',
    path: 'pppoePassword',
  },
  { key: 'name', required: true, example: 'Rahul Kumar', help: 'Full name', path: 'name' },
  {
    key: 'phone',
    required: true,
    example: '9876543210',
    help: '10-digit mobile or +<country><number>; several rows may share one',
    path: 'phone',
  },
  { key: 'alt_phone', example: '', help: 'Optional second number', path: 'altPhone' },
  { key: 'email', example: '', help: 'Optional', path: 'email' },
  {
    key: 'address_line1',
    required: true,
    example: '12 MG Road',
    help: 'House / street',
    path: 'address.line1',
  },
  { key: 'address_line2', example: '', help: 'Optional', path: 'address.line2' },
  { key: 'city', required: true, example: 'Noida', help: '', path: 'address.city' },
  { key: 'district', example: '', help: 'Optional', path: 'address.district' },
  { key: 'state', required: true, example: 'Uttar Pradesh', help: '', path: 'address.state' },
  {
    key: 'state_code',
    example: '09',
    help: 'GST state code; empty = the ISP’s own state',
    path: 'address.stateCode',
  },
  { key: 'pincode', required: true, example: '201301', help: '6 digits', path: 'address.pincode' },
  { key: 'gstin', example: '', help: 'Business customers only', path: 'gstin' },
  { key: 'billing_type', example: 'prepaid', help: 'prepaid (default) or postpaid', path: 'billingType' },
  {
    key: 'connection_type',
    example: 'pppoe',
    help: 'pppoe (default), hotspot or static (static needs static_ip and mac_lock)',
    path: 'connectionType',
  },
  {
    key: 'plan',
    example: '',
    help: 'Plan name exactly as in the Plans sheet; empty = no plan yet',
    path: 'planId',
  },
  {
    key: 'expires_on',
    example: '',
    help: 'DD-MM-YYYY (day first) or YYYY-MM-DD; service ends at 23:59:59 IST that day; needed for a prepaid customer with a plan',
    path: 'expiresAt',
  },
  {
    key: 'status',
    example: 'active',
    help: 'active (default), inactive (can log in), new or "new - activation pending" (blocked until a plan is assigned), suspended, disabled or terminated (no login, no recharge until activated). Also Expired (saved as active; expires_on must be in the past) and No Package (saved as new; plan must be empty)',
    path: 'status',
  },
  {
    key: 'created_on',
    example: '',
    help: 'Customer since: DD-MM-YYYY or YYYY-MM-DD, not in the future; empty = today',
    path: 'createdAt',
  },
  {
    key: 'activated_on',
    example: '',
    help: 'First day of service: DD-MM-YYYY or YYYY-MM-DD; may be in the future (advance renewal), not before created_on or after expires_on',
    path: 'activatedAt',
  },
  { key: 'static_ip', example: '', help: 'Optional IPv4', path: 'network.staticIp' },
  { key: 'mac_lock', example: '', help: 'Optional, AA:BB:CC:DD:EE:FF', path: 'network.macLock' },
  { key: 'sim_use', example: '', help: 'Logins at once; empty = plan default', path: 'network.simUse' },
  { key: 'tags', example: 'fiber, noida-sec62', help: 'Comma separated', path: 'tags' },
  { key: 'notes', example: '', help: 'Optional', path: 'notes' },
  {
    key: 'reseller_code',
    example: '',
    help: 'Owner reseller code (e.g. R-0007), yours or one under you; empty = yours (ISP staff: direct ISP customer)',
    path: 'reseller',
  },
];
const COLUMN_BY_PATH = new Map(COLUMNS.map((c) => [c.path, c.key]));

export const istDay = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

/**
 * Expiry cell text → YYYY-MM-DD, or null. ISO stays as is; anything else is day-first (Indian format):
 * 12/10/2026, 12-10-2026, 12.10.2026, 12//10/2026 and 2-digit years all mean 12 October 2026.
 */
export function parseDayFirst(v: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  const dm = iso ? null : /^(\d{1,2})[./\-\s]+(\d{1,2})[./\-\s]+(\d{2}|\d{4})$/.exec(v);
  const [y, m, d] = iso
    ? [+iso[1]!, +iso[2]!, +iso[3]!]
    : dm
      ? [dm[3]!.length === 2 ? 2000 + +dm[3]! : +dm[3]!, +dm[2]!, +dm[1]!]
      : [0, 0, 0];
  if (!y) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Cell → trimmed text. Excel dates arrive as Date (midnight UTC of that calendar day). */
function text(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  return String(v).trim();
}
export const cellText = text;

export interface RowIssue {
  row: number;
  column?: string;
  message: string;
}
export type RowInfo = { row: number; message: string };

/** Owning reseller of an imported row; null = direct ISP customer. */
type Owner = { resellerId: ObjectId; ancestors: ObjectId[] } | null;
/** Import-only fields, kept out of the API create body so the panel cannot backdate customers. */
interface Migrated {
  status: (typeof LIVE_SUBSCRIBER_STATUSES)[number];
  createdAt?: Date;
  activatedAt?: Date;
}
type ValidRow = {
  row: number;
  input: z.output<typeof createBody>;
  owner: Owner;
  migrated: Migrated;
  /** No password: learned at the first login (pendingPasswords, open learning window). */
  pending?: true;
};
const STATUSES = new Set<string>(LIVE_SUBSCRIBER_STATUSES);
const statusText = (cell: string) => cell.toLowerCase().replace(/\s+/g, ' ').trim() || 'active';
/**
 * Status cell → stored status (case-insensitive); "new - activation pending" and "no package" are `new`, "expired" is
 * `active` (validate() checks the date and the plan that go with them). Unknown → null.
 */
export function importStatus(cell: string): Migrated['status'] | null {
  const v = statusText(cell);
  if (/^new ?- ?activation pending$/.test(v) || v === 'no package') return 'new';
  if (v === 'expired') return 'active';
  return STATUSES.has(v) ? (v as Migrated['status']) : null;
}
/** YYYY-MM-DD → that day, 00:00 IST. */
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

const ownerOf = (r: Pick<ResellerDoc, '_id' | 'ancestors'>): NonNullable<Owner> => ({
  resellerId: r._id,
  ancestors: [...r.ancestors, r._id],
});

const importQuery = z.object({
  dryRun: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Still accepted from older clients, always treated as false: any problem rejects the whole file. */
  skipInvalid: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Ignored (always false): any problem in the file rejects the whole file and nothing is imported.',
    )
    .transform(() => false as const),
  /**
   * Password learning: the sheet's passwords are ignored and the customers wait for their first login from the
   * reseller's routers. Only for customers of a reseller with an open learning window (static IP: nothing to learn).
   */
  pendingPasswords: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** "I tested these passwords": needed when the check reports weakPasswords. */
  passwordsTested: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export const exportQuery = z.object({
  status: z.enum(LIVE_SUBSCRIBER_STATUSES).optional(),
  planId: hexId.optional(),
});
const batchView = z.object({
  id: z.string().nullable(),
  fileName: z.string(),
  status: z.enum(['validated', 'rejected', 'queued', 'running', 'done', 'failed']),
  counts: z.object({ read: z.number(), valid: z.number(), created: z.number(), failed: z.number() }),
  errors: z.array(z.object({ row: z.number(), column: z.string().optional(), message: z.string() })),
  errorsTruncated: z.boolean(),
  /**
   * Not problems: rows left out on purpose (e.g. a plan with no username) and phones shared by several rows. Only in
   * the upload response.
   */
  info: z.array(z.object({ row: z.number(), message: z.string() })),
  /** pendingPasswords: resellers in the file whose learning window is not open. Only in the upload response. */
  learningClosed: z.array(z.object({ id: z.string(), code: z.string(), name: z.string() })),
  /** More than 5% of the rows share one password or use the username as password. Only in the upload response. */
  weakPasswords: z.object({ rows: z.number(), shared: z.number(), username: z.number() }).nullable(),
  createdAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});

const toBatchView = (b: ImportBatchDoc, info: RowInfo[] = []): z.output<typeof batchView> => ({
  id: b._id.toHexString(),
  fileName: b.fileName,
  status: b.status,
  counts: b.counts,
  errors: b.errors.slice(0, RESPONSE_ERRORS),
  errorsTruncated: b.errors.length > RESPONSE_ERRORS,
  info,
  learningClosed: [],
  weakPasswords: null,
  createdAt: b.createdAt.toISOString(),
  finishedAt: b.finishedAt?.toISOString() ?? null,
});

/** Above this share of the rows, a shared password or password = username means the sheet's passwords are not real. */
const WEAK_SHARE = 0.05;

/** Rows that share the most used password, or have the username as password. Counts only: never a password. */
export function weakPasswords(rows: { username: string; password: string }[], total: number) {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.password, (by.get(r.password) ?? 0) + 1);
  const [top, n] = [...by].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  const shares = (r: { password: string }) => n > 1 && r.password === top;
  const same = (r: { username: string; password: string }) =>
    r.password.toLowerCase() === r.username.toLowerCase();
  const weak = rows.filter((r) => shares(r) || same(r)).length;
  return weak > total * WEAK_SHARE
    ? { rows: weak, shared: n > 1 ? n : 0, username: rows.filter(same).length }
    : null;
}

@Injectable()
export class SubscriberExcel {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * ISP staff and, when the ISP has switched import on for it, a reseller directly under the ISP. Each row's
   * reseller_code picks its owner (any reseller for staff; the reseller itself or one under it otherwise); empty =
   * direct ISP customer for staff, the importing reseller's own customer otherwise.
   */
  private async importer(ctx: AuthContext): Promise<{ tenantId: ObjectId; reseller: ResellerDoc | null }> {
    if (!ctx.tenantId) throw new AppError(400, 'VALIDATION_FAILED', 'Imports are done by an ISP’s staff');
    if (ctx.scope.kind === 'tenant') return { tenantId: ctx.tenantId, reseller: null };
    if (ctx.scope.kind !== 'branch') throw forbidden('Imports are done by an ISP or its resellers');
    const r = await this.mongo.db
      .collection<ResellerDoc>('resellers')
      .findOne({ _id: ctx.scope.resellerId, tenantId: ctx.tenantId });
    if (!r || r.status !== 'active' || r.level !== 1 || !r.importEnabled) {
      throw forbidden('Bulk import is not switched on for your account; ask your ISP');
    }
    return { tenantId: ctx.tenantId, reseller: r };
  }

  /** ISP plans plus the plans of these resellers (the owner chains of the rows). */
  private async plans(tenantId: ObjectId, resellerIds: readonly ObjectId[]) {
    return this.mongo.db
      .collection<PlanDoc>('plans')
      .find(
        { tenantId, ...sellablePlans(resellerIds) },
        {
          projection: {
            resellerId: 1,
            name: 1,
            status: 1,
            billingTypes: 1,
            downloadKbps: 1,
            uploadKbps: 1,
            dataCapBytes: 1,
            addressType: 1,
          },
        },
      )
      .toArray();
  }

  /**
   * reseller_code → owner, or the reason it cannot be used. Looked up through the caller's scope, so a reseller only
   * finds itself and its own sub-resellers; every reseller on the chain must be active.
   */
  private async owners(ctx: AuthContext, codes: string[]): Promise<Map<string, NonNullable<Owner> | string>> {
    const out = new Map<string, NonNullable<Owner> | string>();
    if (!codes.length) return out;
    const resellers = new ScopedDb(this.mongo.db, ctx.scope).collection<ResellerDoc>('resellers');
    const found = await resellers
      .find(
        { code: { $in: codes }, status: { $ne: 'deleted' } },
        { projection: { code: 1, ancestors: 1, status: 1, name: 1 } },
      )
      .toArray();
    const chainIds = [
      ...new Map(found.flatMap((r) => r.ancestors).map((a) => [a.toHexString(), a])).values(),
    ];
    const blocked = new Map(
      [
        ...found.filter((r) => r.status !== 'active'),
        ...(chainIds.length
          ? await this.mongo.db
              .collection<ResellerDoc>('resellers')
              .find(
                { _id: { $in: chainIds }, tenantId: ctx.tenantId!, status: { $ne: 'active' } },
                { projection: { code: 1, name: 1 } },
              )
              .toArray()
          : []),
      ].map((r) => [r._id.toHexString(), r]),
    );
    const byCode = new Map(found.map((r) => [r.code.toUpperCase(), r]));
    for (const code of codes) {
      const r = byCode.get(code);
      if (!r) {
        out.set(code, `No reseller with code ${code} under you`);
        continue;
      }
      const b = [...r.ancestors, r._id].map((id) => blocked.get(id.toHexString())).find(Boolean);
      out.set(code, b ? `${b.name} (${b.code}) is suspended` : ownerOf(r));
    }
    return out;
  }

  async template(ctx: AuthContext): Promise<Buffer> {
    const { tenantId, reseller } = await this.importer(ctx);
    const chain = reseller ? [...reseller.ancestors, reseller._id] : [];
    const [all, sel] = await Promise.all([this.plans(tenantId, chain), planSelections(this.mongo.db, chain)]);
    const plans = all.filter((p) => p.status === 'active' && planAssignedIn(p, chain, sel));
    const header = COLUMNS.map((c) => ({
      value: c.required ? `${c.key}*` : c.key,
      fontWeight: 'bold' as const,
    }));
    const filled: Record<string, string | undefined> = {
      plan: plans[0]?.name,
      expires_on: istDay(new Date(Date.now() + 30 * 86_400_000)),
    };
    const example = COLUMNS.map((c) => (filled[c.key] ?? c.example) || null);
    const sheets = [
      {
        sheet: 'Subscribers',
        data: [header, example] as SheetData,
        stickyRowsCount: 1,
        columns: COLUMNS.map(() => ({ width: 18 })),
      },
      {
        sheet: 'Plans',
        data: [
          ['plan', 'download Mbps', 'upload Mbps', 'data cap GB', 'billing types'].map((v) => ({
            value: v,
            fontWeight: 'bold' as const,
          })),
          ...plans.map((p) => [
            p.name,
            p.downloadKbps / 1000,
            p.uploadKbps / 1000,
            p.dataCapBytes ? Math.round(p.dataCapBytes / 1e9) : null,
            p.billingTypes.join(', '),
          ]),
        ] as SheetData,
        columns: [{ width: 28 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 18 }],
      },
      {
        sheet: 'Help',
        data: [
          ['column', 'required', 'meaning'].map((v) => ({ value: v, fontWeight: 'bold' as const })),
          ...COLUMNS.map((c) => [c.key, c.required ? 'yes' : '', c.help]),
          [],
          ['Up to 50,000 rows per file. Rows with a * column empty are rejected. Delete the example row.'],
        ] as SheetData,
        columns: [{ width: 18 }, { width: 10 }, { width: 70 }],
      },
    ];
    return writeXlsxFile(sheets).toBuffer();
  }

  /** Parses and validates every row; nothing is written. */
  async validate(
    ctx: AuthContext,
    file: Buffer,
    opts: { pendingPasswords?: boolean } = {},
  ): Promise<
    { read: number; valid: ValidRow[]; issues: RowIssue[]; info: RowInfo[] } & Pick<
      z.output<typeof batchView>,
      'learningClosed' | 'weakPasswords'
    >
  > {
    const { tenantId, reseller } = await this.importer(ctx);
    let data: unknown[][];
    try {
      const sheets = await readXlsxFile(file);
      data = (sheets.find((s) => s.sheet === 'Subscribers') ?? sheets[0])?.data ?? [];
    } catch {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'This is not a readable .xlsx file. Save it from Excel as .xlsx and try again.',
      );
    }
    const head = (data[0] ?? []).map((h) => text(h).toLowerCase().replace(/\*$/, '').trim());
    const missing = COLUMNS.filter((c) => c.required && !head.includes(c.key)).map((c) => c.key);
    if (missing.length) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        `Missing columns: ${missing.join(', ')}. Start from the template.`,
      );
    }
    const idx = new Map(COLUMNS.map((c) => [c.key, head.indexOf(c.key)]));
    const userAt = idx.get('username')!;
    const planAt = idx.get('plan')!;
    const info: RowInfo[] = [];
    // Blank rows, and rows with nothing but a plan (no username), are treated as empty; the latter are reported.
    const rows = data
      .slice(1)
      .map((cells, i) => ({ row: i + 2, cells }))
      .filter((r) => {
        const filled = r.cells.flatMap((c, i) => (text(c) === '' ? [] : [i]));
        if (!filled.length) return false;
        if (text(r.cells[userAt]) === '' && filled.every((i) => i === planAt)) {
          info.push({ row: r.row, message: `Row ${r.row} ignored: no username` });
          return false;
        }
        return true;
      });
    if (rows.length > MAX_ROWS)
      throw new AppError(400, 'VALIDATION_FAILED', `At most ${MAX_ROWS} rows per file`);

    const codeAt = idx.get('reseller_code')!;
    const codeOf = (cells: unknown[]) => (codeAt < 0 ? '' : text(cells[codeAt]).toUpperCase());
    const owners = await this.owners(ctx, [...new Set(rows.map((r) => codeOf(r.cells)).filter(Boolean))]);
    const defaultOwner: Owner = reseller ? ownerOf(reseller) : null;
    const chainIds = new Map<string, ObjectId>();
    for (const o of [defaultOwner, ...owners.values()]) {
      if (o && typeof o !== 'string') for (const a of o.ancestors) chainIds.set(a.toHexString(), a);
    }
    const chain = [...chainIds.values()];
    const [plans, sel] = await Promise.all([
      this.plans(tenantId, chain),
      planSelections(this.mongo.db, chain),
    ]);
    const assigned = (p: (typeof plans)[number], owner: Owner) =>
      planAssignedIn(p, owner?.ancestors ?? [], sel);
    const plansByName = new Map<string, typeof plans>();
    for (const p of plans) {
      const k = p.name.toLowerCase();
      plansByName.set(k, [...(plansByName.get(k) ?? []), p]);
    }
    /** The plan of that name this owner may sell; the nearest reseller's own plan wins over the ISP's. */
    const planFor = (name: string, owner: Owner) => {
      const chain = (owner?.ancestors ?? []).map((a) => a.toHexString());
      const depth = (p: (typeof plans)[number]) =>
        p.resellerId ? chain.indexOf(p.resellerId.toHexString()) : -1;
      const all = plansByName.get(name.toLowerCase()) ?? [];
      const sellable = all.filter((p) => !p.resellerId || depth(p) >= 0);
      const ok = sellable.filter((p) => assigned(p, owner)).sort((a, b) => depth(b) - depth(a));
      return { plan: ok[0], elsewhere: all.length > 0, unassigned: sellable.length > 0 && !ok.length };
    };
    const issues: RowIssue[] = [];
    const valid: ValidRow[] = [];
    const seenUser = new Map<string, number>();
    const seenIp = new Map<string, number>();
    /** Normalised phone (+91…) → the rows that carry it; 2+ rows are allowed and listed as info. */
    const phoneRows = new Map<string, number[]>();
    const typed: { username: string; password: string }[] = [];

    for (const { row, cells } of rows) {
      const get = (key: string) => {
        const i = idx.get(key)!;
        return i < 0 ? '' : text(cells[i]);
      };
      const opt = (key: string) => get(key) || undefined;
      const rowIssues: RowIssue[] = [];
      const code = codeOf(cells);
      const resolved = code ? owners.get(code)! : defaultOwner;
      if (typeof resolved === 'string') rowIssues.push({ row, column: 'reseller_code', message: resolved });
      const owner: Owner = typeof resolved === 'string' ? defaultOwner : resolved;
      let planId: ObjectId | undefined;
      const planName = get('plan');
      const billingType = (get('billing_type').toLowerCase() || 'prepaid') as 'prepaid' | 'postpaid';
      if (planName) {
        const { plan: p, elsewhere, unassigned } = planFor(planName, owner);
        if (!p) {
          rowIssues.push({
            row,
            column: 'plan',
            message: unassigned
              ? `Plan "${planName}" is not assigned to this customer's reseller`
              : elsewhere
                ? `Plan "${planName}" is not sold by this customer's reseller`
                : `No plan named "${planName}"`,
          });
        } else if (p.status !== 'active')
          rowIssues.push({ row, column: 'plan', message: 'This plan is archived' });
        else if (!p.billingTypes.includes(billingType)) {
          rowIssues.push({
            row,
            column: 'plan',
            message: `This plan is not offered for ${billingType} customers`,
          });
        } else if (p.addressType === 'public_fixed') {
          // Its address comes from the router of the customer's last session, which a new customer does not have.
          rowIssues.push({
            row,
            column: 'plan',
            message: FIXED_NEEDS_ROUTER,
          });
        } else planId = p._id;
      }
      const expiresRaw = get('expires_on');
      const expires = expiresRaw ? parseDayFirst(expiresRaw) : null;
      if (expiresRaw && !expires) {
        rowIssues.push({ row, column: 'expires_on', message: 'Use DD-MM-YYYY (or YYYY-MM-DD)' });
      }
      if (billingType === 'prepaid' && planName && !expiresRaw)
        rowIssues.push({
          row,
          column: 'expires_on',
          message: 'Enter the end date. Without it the plan never ends.',
        });
      const status = importStatus(get('status')) ?? 'active';
      if (!importStatus(get('status')))
        rowIssues.push({
          row,
          column: 'status',
          message:
            'Use active, inactive, new, "new - activation pending", suspended, disabled, terminated, expired or "no package"',
        });
      const today = istDay(new Date());
      const said = statusText(get('status'));
      if (said === 'expired' && (expires ? expires >= today : !expiresRaw))
        rowIssues.push({
          row,
          column: 'status',
          message: 'Expired needs an end date in the past (expires_on)',
        });
      if (said === 'no package' && planName)
        rowIssues.push({ row, column: 'status', message: 'No Package needs an empty plan' });
      const dayOf = (key: 'created_on' | 'activated_on') => {
        const v = get(key);
        if (!v) return undefined;
        const d = parseDayFirst(v);
        if (!d) rowIssues.push({ row, column: key, message: 'Use DD-MM-YYYY (or YYYY-MM-DD)' });
        // activated_on may be ahead: an advance renewal starts later.
        else if (key === 'created_on' && d > today)
          rowIssues.push({ row, column: key, message: 'Cannot be in the future' });
        else return d;
        return undefined;
      };
      const createdOn = dayOf('created_on');
      const activatedOn = dayOf('activated_on');
      if (createdOn && activatedOn && activatedOn < createdOn)
        rowIssues.push({ row, column: 'activated_on', message: 'Cannot be before created_on' });
      if (expires && activatedOn && activatedOn > expires)
        rowIssues.push({ row, column: 'activated_on', message: 'Cannot be after expires_on' });
      const migrated: Migrated = {
        status,
        ...(createdOn ? { createdAt: istStart(createdOn) } : {}),
        ...(activatedOn ? { activatedAt: istStart(activatedOn) } : {}),
      };
      const simUse = get('sim_use');
      const learn = opts.pendingPasswords && get('connection_type').toLowerCase() !== 'static';
      const password = learn ? undefined : opt('pppoe_password');
      if (password && get('connection_type').toLowerCase() !== 'static')
        typed.push({ username: get('username'), password });
      const raw = {
        username: get('username'),
        pppoePassword: password,
        name: get('name'),
        phone: get('phone'),
        altPhone: opt('alt_phone'),
        email: opt('email'),
        address: {
          line1: get('address_line1'),
          line2: opt('address_line2'),
          city: get('city'),
          district: opt('district'),
          state: get('state'),
          stateCode: opt('state_code')?.padStart(2, '0'),
          pincode: get('pincode'),
        },
        gstin: opt('gstin')?.toUpperCase(),
        billingType,
        connectionType: get('connection_type').toLowerCase() || 'pppoe',
        expiresAt: expires ? `${expires}T23:59:59+05:30` : undefined,
        network: {
          staticIp: opt('static_ip'),
          macLock: opt('mac_lock'),
          simUse: simUse ? Number(simUse) : undefined,
        },
        tags: get('tags')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        notes: opt('notes'),
      };
      const parsed = createBody.safeParse(raw);
      if (!parsed.success) {
        for (const i of parsed.error.issues) {
          const path = i.path.map(String).join('.');
          rowIssues.push({
            row,
            column: COLUMN_BY_PATH.get(path) ?? COLUMN_BY_PATH.get(path.split('.')[0]!) ?? path,
            message: i.message,
          });
        }
      }
      const u = raw.username.toLowerCase();
      if (u && seenUser.has(u))
        rowIssues.push({ row, column: 'username', message: `Same username as row ${seenUser.get(u)}` });
      if (u) seenUser.set(u, seenUser.get(u) ?? row);
      const ip = raw.network.staticIp;
      if (ip && seenIp.has(ip))
        rowIssues.push({ row, column: 'static_ip', message: `Same static IP as row ${seenIp.get(ip)}` });
      if (ip) seenIp.set(ip, seenIp.get(ip) ?? row);
      const ph = phone.safeParse(raw.phone);
      if (ph.success) phoneRows.set(ph.data, [...(phoneRows.get(ph.data) ?? []), row]);

      if (rowIssues.length || !parsed.success) issues.push(...rowIssues);
      else valid.push({ row, input: { ...parsed.data, ...(planId ? { planId } : {}) }, owner, migrated });
    }

    // The same static IP check as the form.
    const ipCheck = await staticIpCheck(
      this.mongo.db,
      this.sessions,
      ctx,
      tenantId,
      valid.flatMap((r) => r.input.network?.staticIp ?? []),
    );
    for (const { row, input } of valid) {
      const { refuse, warn } = input.network?.staticIp ? ipCheck(input.network.staticIp) : {};
      if (refuse) issues.push({ row, column: 'static_ip', message: refuse });
      if (warn) info.push({ row, message: warn });
    }

    // Already taken in this ISP (checked in chunks so a 50k-row file stays a few queries).
    const subs = this.mongo.db.collection<SubscriberDoc>('subscribers');
    for (let i = 0; i < valid.length; i += 1000) {
      const chunk = valid.slice(i, i + 1000);
      const [users, ips] = await Promise.all([
        subs
          .find(
            { tenantId, username: { $in: chunk.map((r) => r.input.username) } },
            { projection: { username: 1 }, collation: USERNAME_COLLATION },
          )
          .toArray(),
        subs
          .find(
            {
              tenantId,
              'network.staticIp': {
                $in: chunk.map((r) => r.input.network?.staticIp).filter((x): x is string => !!x),
              },
            },
            { projection: { network: 1 } },
          )
          .toArray(),
      ]);
      const takenUser = new Set(users.map((s) => s.username?.toLowerCase()));
      const takenIp = new Set(ips.map((s) => s.network.staticIp));
      for (const r of chunk) {
        if (takenUser.has(r.input.username.toLowerCase()))
          issues.push({ row: r.row, column: 'username', message: 'Already used by a subscriber' });
        if (r.input.network?.staticIp && takenIp.has(r.input.network.staticIp)) {
          issues.push({ row: r.row, column: 'static_ip', message: 'Already given to a subscriber' });
        }
      }
    }
    // Pending passwords: only where the owning reseller's learning window is open (not static IP: MAC login).
    const learningClosed: z.output<typeof batchView>['learningClosed'] = [];
    if (opts.pendingPasswords) {
      const want = valid.filter((r) => r.input.connectionType !== 'static');
      const ids = [...new Set(want.flatMap((r) => (r.owner ? [r.owner.resellerId.toHexString()] : [])))];
      const open = new Set<string>();
      for (const r of await this.mongo.db
        .collection<ResellerDoc>('resellers')
        .find(
          { _id: { $in: ids.map((i) => new ObjectId(i)) }, tenantId },
          { projection: { passwordLearning: 1, code: 1, name: 1 }, sort: { code: 1 } },
        )
        .toArray())
        if (learningOpen(r.passwordLearning)) open.add(r._id.toHexString());
        else learningClosed.push({ id: r._id.toHexString(), code: r.code, name: r.name });
      for (const r of want) {
        if (r.owner && open.has(r.owner.resellerId.toHexString())) r.pending = true;
        else
          issues.push({
            row: r.row,
            column: 'reseller_code',
            message: r.owner
              ? 'Password learning is not open for this reseller'
              : 'Only a reseller’s customers can learn their password. Turn the option off for this file.',
          });
      }
    }
    // A phone may be shared (a family, an office): one info line per shared number at its first row, never an issue.
    for (const [num, at] of phoneRows)
      if (at.length > 1)
        info.push({ row: at[0]!, message: `Phone ${num} is shared by rows ${at.join(', ')}` });
    info.sort((a, b) => a.row - b.row);
    const bad = new Set(issues.map((i) => i.row));
    issues.sort((a, b) => a.row - b.row);
    return {
      read: rows.length,
      valid: valid.filter((r) => !bad.has(r.row)),
      issues,
      info,
      learningClosed,
      weakPasswords: weakPasswords(typed, rows.length),
    };
  }

  async import(ctx: AuthContext, file: Buffer, fileName: string, q: z.output<typeof importQuery>) {
    const { tenantId, reseller } = await this.importer(ctx);
    const { read, valid, issues, info, learningClosed, weakPasswords } = await this.validate(ctx, file, {
      pendingPasswords: q.pendingPasswords,
    });
    const tenant = await this.mongo.db
      .collection<TenantDoc>('tenants')
      .findOne({ _id: tenantId }, { projection: { stateCode: 1 } });
    const counts = { read, valid: valid.length, created: 0, failed: 0 };
    const view = (status: 'validated' | 'rejected') => ({
      id: null,
      fileName,
      status,
      counts,
      errors: issues.slice(0, RESPONSE_ERRORS),
      errorsTruncated: issues.length > RESPONSE_ERRORS,
      info,
      learningClosed,
      weakPasswords,
      createdAt: null,
      finishedAt: null,
    });
    // All or nothing: any problem rejects the whole file (q.skipInvalid is accepted but always false).
    if (q.dryRun || issues.length) {
      const status = q.dryRun ? 'validated' : 'rejected';
      noteChange({ after: { fileName, status, counts, issues: issues.length } });
      return view(status);
    }
    if (!valid.length) throw new AppError(400, 'VALIDATION_FAILED', 'No valid rows to import');
    if (weakPasswords && !q.passwordsTested)
      throw conflict(
        `${weakPasswords.rows} of ${read} rows share one password or use the username as password. Confirm that you tested these passwords.`,
      );

    const now = new Date();
    const batch: ImportBatchDoc = {
      _id: new ObjectId(),
      tenantId,
      ...(reseller ? { resellerId: reseller._id } : {}),
      source: 'excel',
      fileName,
      status: 'queued',
      counts,
      errors: [],
      createdBy: ctx.userId.toHexString(),
      createdAt: now,
    };
    await this.mongo.db.collection<ImportBatchDoc>('import_batches').insertOne(batch);
    noteChange({
      after: {
        fileName,
        counts,
        ...(reseller ? { resellerId: reseller._id } : {}),
        ...(weakPasswords ? { weakPasswords: weakPasswords.rows, passwordsTested: true } : {}),
      },
      entityId: batch._id,
    });
    const rows = this.mongo.db.collection<ImportRowDoc>('import_rows');
    for (let i = 0; i < valid.length; i += 1000) {
      await rows.insertMany(
        valid.slice(i, i + 1000).map((r) => {
          const _id = new ObjectId();
          const input = {
            ...toNewSubscriber(
              r.input,
              r.pending ? undefined : (r.input.pppoePassword ?? newPassword()),
              tenant?.stateCode,
            ),
            ...r.migrated,
          };
          const { pppoePassword: pw, ...rest } = input;
          return {
            _id,
            batchId: batch._id,
            tenantId,
            row: r.row,
            ...(r.owner ? { resellerId: r.owner.resellerId, ancestors: r.owner.ancestors } : {}),
            input: {
              ...rest,
              ...(pw !== undefined
                ? { pppoePassword: this.crypto.encrypt(pw, `import_rows:${_id.toHexString()}`) }
                : {}),
            },
            status: 'pending' as const,
            createdAt: now,
          };
        }),
        { ordered: false },
      );
    }
    return toBatchView(batch, info);
  }

  private batches(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope).collection<ImportBatchDoc>('import_batches');
  }

  async list(ctx: AuthContext) {
    const docs = await this.batches(ctx)
      .find({}, { sort: { createdAt: -1 }, limit: 20, projection: { errors: 0 } })
      .toArray();
    return docs.map((d) => toBatchView({ ...d, errors: [] }));
  }

  async get(ctx: AuthContext, id: ObjectId) {
    const b = await this.batches(ctx).findOne({ _id: id });
    if (!b) throw notFound('Import');
    return b;
  }

  async errorReport(ctx: AuthContext, id: ObjectId): Promise<Buffer> {
    const b = await this.get(ctx, id);
    const data: SheetData = [
      ['row', 'column', 'problem'].map((v) => ({ value: v, fontWeight: 'bold' as const })),
      ...b.errors.map((e) => [e.row, e.column ?? '', e.message]),
    ];
    return writeXlsxFile(data, {
      sheet: 'Problems',
      columns: [{ width: 8 }, { width: 18 }, { width: 70 }],
    }).toBuffer();
  }

  async export(ctx: AuthContext, q: z.output<typeof exportQuery>): Promise<Buffer> {
    const scoped = new ScopedDb(this.mongo.db, ctx.scope);
    const f: Filter<SubscriberDoc> = { status: q.status ?? { $ne: 'deleted' } };
    if (q.planId) f.planId = new ObjectId(q.planId);
    const plans = new Map(
      (
        await scoped
          .collection<PlanDoc>('plans')
          .find({}, { projection: { name: 1 } })
          .toArray()
      ).map((p) => [p._id.toHexString(), p.name]),
    );
    const codes = new Map(
      (
        await scoped
          .collection<ResellerDoc>('resellers')
          .find({}, { projection: { code: 1 } })
          .toArray()
      ).map((r) => [r._id.toHexString(), r.code]),
    );
    const cols = COLUMNS.filter((c) => c.key !== 'pppoe_password');
    const extra = ['customer_no', 'sync_status'];
    const data: SheetData = [
      [...cols.map((c) => c.key), ...extra].map((v) => ({ value: v, fontWeight: 'bold' as const })),
    ];
    const cursor = scoped
      .collection<SubscriberDoc>('subscribers')
      .find(f, { sort: { customerNo: 1 }, projection: { pppoePassword: 0, search: 0 }, batchSize: 2000 });
    let n = 0;
    for await (const s of cursor) {
      if (++n > 100_000)
        throw new AppError(400, 'VALIDATION_FAILED', 'More than 100,000 rows: filter by status or plan');
      const v: Record<string, string | number | null> = {
        username: s.username ?? '',
        name: s.name,
        phone: s.phone,
        alt_phone: s.altPhone ?? null,
        email: s.email ?? null,
        address_line1: s.address.line1,
        address_line2: s.address.line2 ?? null,
        city: s.address.city,
        district: s.address.district ?? null,
        state: s.address.state,
        state_code: s.address.stateCode,
        pincode: s.address.pincode,
        gstin: s.gstin ?? null,
        billing_type: s.billingType,
        connection_type: connectionTypeOf(s),
        plan: s.planId ? (plans.get(s.planId.toHexString()) ?? null) : null,
        expires_on: s.expiresAt ? istDay(s.expiresAt) : null,
        status: s.status === 'deleted' ? 'disabled' : s.status,
        created_on: istDay(s.createdAt),
        activated_on: s.activatedAt ? istDay(s.activatedAt) : null,
        static_ip: s.network.staticIp ?? null,
        mac_lock: s.network.macLock ?? null,
        sim_use: s.network.simUse ?? null,
        tags: s.tags.join(', ') || null,
        notes: s.notes ?? null,
        reseller_code: s.resellerId ? (codes.get(s.resellerId.toHexString()) ?? null) : null,
      };
      data.push([...cols.map((c) => v[c.key] ?? null), s.customerNo, s.syncStatus]);
    }
    noteChange({ after: { rows: n, filter: q } });
    return writeXlsxFile(data, { sheet: 'Subscribers', stickyRowsCount: 1 }).toBuffer();
  }
}

/** Headers only once the file exists, so a 404/400 on the way is still sent as JSON. */
export const attach = (reply: FastifyReply, name: string) =>
  void reply
    .header('content-type', XLSX_MIME)
    .header('content-disposition', `attachment; filename="${name}"`);

type Id = { id: ObjectId };

@Controller('subscribers')
export class SubscriberExcelController {
  constructor(@Inject(SubscriberExcel) private readonly excel: SubscriberExcel) {}

  @Get('import/template')
  @Endpoint({
    summary: 'Excel template with the ISP’s plans and column help',
    tags: ['import'],
    permission: 'imports.run',
  })
  async template(@Ctx() ctx: AuthContext, @Res({ passthrough: true }) reply: FastifyReply) {
    const file = await this.excel.template(ctx);
    attach(reply, 'subscribers-template.xlsx');
    return file;
  }

  /** Body: the .xlsx file itself (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet). */
  @Post('import')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Import subscribers from Excel (dryRun=true checks only; pendingPasswords=true ignores the passwords of the file and learns them; any problem rejects the whole file, skipInvalid is ignored; a phone shared by several rows is allowed and listed in info)',
    tags: ['import'],
    audit: 'import.create',
    permission: 'imports.run',
    query: importQuery,
    response: batchView,
  })
  async import(
    @Ctx() ctx: AuthContext,
    @Req() req: FastifyRequest,
    @Query() q: z.output<typeof importQuery>,
  ) {
    if (!Buffer.isBuffer(req.body))
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', `Send the file with Content-Type ${XLSX_MIME}`);
    const raw = req.headers['x-file-name'];
    const fileName = (typeof raw === 'string' ? decodeURIComponent(raw) : 'upload.xlsx').slice(0, 120);
    return this.excel.import(ctx, req.body, fileName, q);
  }

  @Get('imports')
  @Endpoint({
    summary: 'Recent imports',
    tags: ['import'],
    permission: 'imports.run',
    response: z.array(batchView),
  })
  list(@Ctx() ctx: AuthContext) {
    return this.excel.list(ctx);
  }

  @Get('imports/:id')
  @Endpoint({
    summary: 'Import progress and problems',
    tags: ['import'],
    permission: 'imports.run',
    params: idParams,
    response: batchView,
  })
  async get(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return toBatchView(await this.excel.get(ctx, p.id));
  }

  @Get('imports/:id/errors')
  @Endpoint({
    summary: 'Problems as an Excel sheet',
    tags: ['import'],
    permission: 'imports.run',
    params: idParams,
  })
  async errors(@Ctx() ctx: AuthContext, @Param() p: Id, @Res({ passthrough: true }) reply: FastifyReply) {
    const file = await this.excel.errorReport(ctx, p.id);
    attach(reply, `import-${p.id.toHexString()}-problems.xlsx`);
    return file;
  }

  @Get('export')
  @Endpoint({
    summary: 'Export subscribers to Excel (no passwords; at most 100,000 rows)',
    tags: ['import'],
    audit: 'subscriber.export',
    permission: 'subscribers.export',
    query: exportQuery,
  })
  async export(
    @Ctx() ctx: AuthContext,
    @Query() q: z.output<typeof exportQuery>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const file = await this.excel.export(ctx, q);
    attach(reply, `subscribers-${istDay(new Date())}.xlsx`);
    return file;
  }
}
