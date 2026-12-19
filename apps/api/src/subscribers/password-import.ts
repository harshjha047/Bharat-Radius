import { Controller, HttpCode, Inject, Injectable, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import readXlsxFile from 'read-excel-file/node';
import { z } from 'zod';
import { ScopedDb, USERNAME_COLLATION, type MongoHandle, type SubscriberDoc } from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { MONGO } from '../infra/infra.module.js';
import { cellText, XLSX_MIME, type RowIssue } from './excel.js';
import { pppoePassword, SubscribersService } from './subscribers.js';

export const PASSWORD_IMPORT_PATH = '/api/v1/subscribers/passwords/import';
/** The same route on the reseller app API (reseller-mirror.ts). */
export const PASSWORD_IMPORT_MIRROR_PATH = '/api/v1/integrations/reseller/customers/passwords/import';
export const MAX_PASSWORD_ROWS = 5_000;
const RESPONSE_ERRORS = 200;
/** One message for unknown and out-of-scope: a reseller learns nothing about usernames outside its branch. */
export const NOT_FOUND = 'No subscriber with this username that you can change';

const query = z.object({
  dryRun: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
const resultView = z.object({
  /** validated: dry run, file clean; rejected: any problem, nothing changed; done: every password changed. */
  status: z.enum(['validated', 'rejected', 'done']),
  counts: z.object({ read: z.number(), valid: z.number(), changed: z.number() }),
  /** Row, column and problem only: never a password, never a username. */
  errors: z.array(z.object({ row: z.number(), column: z.string().optional(), message: z.string() })),
  errorsTruncated: z.boolean(),
});
type Result = z.output<typeof resultView>;

@Injectable()
export class PasswordImport {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(SubscribersService) private readonly subs: SubscribersService,
  ) {}

  /** Parses and checks the whole file; any problem rejects it. Commits only a clean file, in one transaction. */
  async run(
    ctx: AuthContext,
    file: Buffer,
    fileName: string,
    dryRun: boolean,
    meta: { ip?: string; requestId?: string; userAgent?: string } = {},
  ): Promise<Result> {
    if (!ctx.tenantId) throw new AppError(400, 'VALIDATION_FAILED', 'Password imports are done by an ISP');
    let data: unknown[][];
    try {
      data = (await readXlsxFile(file))[0]?.data ?? [];
    } catch {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'This is not a readable .xlsx file. Save it as .xlsx and try again.',
      );
    }
    const head = (data[0] ?? []).map((h) => cellText(h).toLowerCase().replace(/\*$/, '').trim());
    const userAt = head.indexOf('username');
    const pwAt = head.indexOf('pppoe_password');
    if (userAt < 0 || pwAt < 0)
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'The first row must name the columns username and pppoe_password',
      );
    const rows = data
      .slice(1)
      .map((cells, i) => ({ row: i + 2, username: cellText(cells[userAt]), password: cellText(cells[pwAt]) }))
      .filter((r) => r.username || r.password);
    if (rows.length > MAX_PASSWORD_ROWS)
      throw new AppError(400, 'VALIDATION_FAILED', `At most ${MAX_PASSWORD_ROWS} rows per file`);

    const issues: RowIssue[] = [];
    const seen = new Map<string, number>();
    for (const r of rows) {
      const u = r.username.toLowerCase();
      if (!u) issues.push({ row: r.row, column: 'username', message: 'Required' });
      else if (seen.has(u))
        issues.push({ row: r.row, column: 'username', message: `Same username as row ${seen.get(u)}` });
      else seen.set(u, r.row);
      // The rule's own message only: the value never goes into a response, log or audit entry.
      const pw = pppoePassword.safeParse(r.password);
      if (!r.password) issues.push({ row: r.row, column: 'pppoe_password', message: 'Required' });
      else if (!pw.success)
        issues.push({ row: r.row, column: 'pppoe_password', message: pw.error.issues[0]!.message });
    }

    // Only subscribers in the caller's scope are found (ScopedDb); anything else reads as unknown.
    const col = new ScopedDb(this.mongo.db, ctx.scope).collection<SubscriberDoc>('subscribers');
    const found = new Map<string, SubscriberDoc>();
    const names = [...seen.keys()];
    for (let i = 0; i < names.length; i += 1000) {
      const docs = await col
        .find(
          { username: { $in: names.slice(i, i + 1000) }, status: { $ne: 'deleted' } },
          { collation: USERNAME_COLLATION },
        )
        .toArray();
      for (const d of docs) if (d.username) found.set(d.username.toLowerCase(), d);
    }
    for (const [u, row] of seen)
      if (!found.has(u)) issues.push({ row, column: 'username', message: NOT_FOUND });

    issues.sort((a, b) => a.row - b.row);
    const bad = new Set(issues.map((i) => i.row));
    const valid = rows.filter((r) => !bad.has(r.row));
    const counts = { read: rows.length, valid: valid.length, changed: 0 };
    const result = (status: Result['status']): Result => ({
      status,
      counts,
      errors: issues.slice(0, RESPONSE_ERRORS),
      errorsTruncated: issues.length > RESPONSE_ERRORS,
    });
    if (!rows.length) {
      noteChange({ after: { fileName, status: 'rejected', counts } });
      return { ...result('rejected'), errors: [{ row: 1, message: 'The file has no rows' }] };
    }
    if (dryRun || issues.length) {
      const status = issues.length ? 'rejected' : 'validated';
      noteChange({ after: { fileName, status, counts, problems: issues.length } });
      return result(status);
    }

    const items = valid.map((r) => ({ cur: found.get(r.username.toLowerCase())!, password: r.password }));
    // Per-subscriber audit entries go in the same transaction (one insertMany); the batch entry via the route.
    await this.subs.setPasswords(ctx, items, { change: 'password changed by import', fileName, ...meta });
    counts.changed = items.length;
    noteChange({ after: { fileName, status: 'done', counts } });
    return result('done');
  }
}

@Controller('subscribers/passwords')
export class PasswordImportController {
  constructor(@Inject(PasswordImport) private readonly imp: PasswordImport) {}

  /** Body: the .xlsx file itself (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet). */
  @Post('import')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Change PPPoE passwords from Excel (columns username, pppoe_password; up to 5,000 rows). dryRun=true checks only. Any problem rejects the whole file; responses never contain a password.',
    tags: ['import'],
    audit: 'subscriber.password_import',
    permission: 'subscribers.write',
    query,
    response: resultView,
  })
  import(@Ctx() ctx: AuthContext, @Req() req: FastifyRequest, @Query() q: z.output<typeof query>) {
    if (!Buffer.isBuffer(req.body))
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', `Send the file with Content-Type ${XLSX_MIME}`);
    const raw = req.headers['x-file-name'];
    const fileName = (typeof raw === 'string' ? decodeURIComponent(raw) : 'upload.xlsx').slice(0, 120);
    const ua = req.headers['user-agent'];
    return this.imp.run(ctx, req.body, fileName, q.dryRun, {
      ip: req.ip,
      requestId: String(req.id),
      ...(typeof ua === 'string' ? { userAgent: ua } : {}),
    });
  }
}
