import { Controller, Get, Inject, Injectable, Param, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ObjectId } from 'mongodb';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { z } from 'zod';
import { ScopedDb, type MongoHandle, type SubscriberDoc } from '@isp/db-mongo';
import type { AuthContext } from '../auth/context.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { attach } from '../subscribers/excel.js';
import { ResellersService } from './resellers.js';

/** A username nobody asked for since then is not listed as unknown. */
const UNKNOWN_DAYS = 30;
/** Rows in one answer; the Excel file has them all. */
const SHOWN = 200;
const MAX_PHONE_USE = 5;

const LISTS = ['ready', 'waiting', 'unknown'] as const;
type List = (typeof LISTS)[number];
const listQuery = z.object({ list: z.enum(LISTS).default('waiting') });
const itemView = z.object({
  /** Null for a username that does not exist here. */
  id: z.string().nullable(),
  username: z.string(),
  name: z.string().nullable(),
  note: z.string(),
});
type Item = z.output<typeof itemView>;
const moveView = z.object({
  counts: z.object({ ready: z.number(), waiting: z.number(), unknown: z.number() }),
  /** The first 200 of the list; the Excel file has all of them. */
  items: z.array(itemView),
});
const checkView = z.object({
  count: z.number(),
  /** The first 200. */
  items: z.array(
    z.object({
      id: z.string(),
      username: z.string(),
      name: z.string(),
      phone: z.string(),
      address: z.string(),
      problems: z.array(z.string()),
    }),
  ),
});

/** What RADIUS knows about a customer since they were added here. */
export interface LoginFacts {
  /** We accepted a login. */
  accepted: boolean;
  /** Reason of the newest login that says something about the password or MAC (null: accepted, or still learning). */
  reason: string | null;
  /** Online now, and the last login was left to the old RADIUS. */
  viaOld: boolean;
}

/** Is this customer ready to move, and why (not)? */
export function readiness(
  s: Pick<SubscriberDoc, 'status' | 'planId' | 'expiresAt' | 'passwordState' | 'network'>,
  f: LoginFacts,
  now = new Date(),
): { ready: boolean; note: string } {
  const problem = () => {
    if (s.status === 'new') return s.planId ? 'Not activated here: refused' : 'No plan here';
    if (s.status !== 'active' && s.status !== 'inactive')
      return `${s.status[0]!.toUpperCase()}${s.status.slice(1)} here: refused`;
    if (!s.planId) return 'No plan here';
    if (s.expiresAt && s.expiresAt <= now) return 'Expired here';
    if (s.network.macLock && f.reason?.startsWith('MAC address not allowed'))
      return 'MAC address not allowed here';
    if (s.passwordState === 'pending') return 'Waiting for the first login here';
    if (f.reason?.startsWith('Wrong password')) return 'Wrong password here';
    return s.passwordState === 'learned' || f.accepted ? null : 'Password never used here';
  };
  const why = problem();
  if (!why)
    return { ready: true, note: s.passwordState === 'learned' ? 'Password learned' : 'Logged in here' };
  return { ready: false, note: why + (f.viaOld ? ', but online through the old system' : '') };
}

const words = (s: string | undefined) => (s ?? '').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Imported addresses nobody can visit: nothing in them, or only the town, district, state or PIN again. */
export function addressProblem(a: SubscriberDoc['address']): string | null {
  const own = [...words(a.line1), ...words(a.line2)];
  if (!own.length) return 'Address is empty';
  const town = new Set([a.city, a.district, a.state, a.pincode].flatMap(words));
  return own.every((w) => town.has(w)) ? 'Address is only the town' : null;
}

@Injectable()
export class MoveService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(ResellersService) private readonly resellers: ResellersService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  private subs(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope).collection<SubscriberDoc>('subscribers');
  }

  /** Every customer of the reseller in `ready` or `waiting`, and the usernames its routers ask for in vain. */
  async lists(ctx: AuthContext, id: ObjectId): Promise<Record<List, Item[]>> {
    const r = await this.resellers.find(ctx, id);
    const out: Record<List, Item[]> = { ready: [], waiting: [], unknown: [] };
    const docs = await this.subs(ctx)
      .find(
        { resellerId: id, status: { $ne: 'deleted' } },
        {
          sort: { username: 1 },
          projection: {
            username: 1,
            name: 1,
            status: 1,
            planId: 1,
            expiresAt: 1,
            passwordState: 1,
            network: 1,
          },
        },
      )
      .toArray();
    const db = this.sessions.db();
    const t = await this.sessions.pgTenant(r.tenantId);
    const facts = new Map<string, LoginFacts>();
    if (t) {
      const [logins, open, unknown] = await Promise.all([
        // Only logins since the customer was added: an earlier customer may have had the same username.
        db.query<{ u: string; accepted: boolean; reply: string | null; reason: string | null }>(
          `SELECT c.u, coalesce(a.ok, false) AS accepted, l.reply, l.reason
             FROM unnest($2::text[], $3::timestamptz[]) c(u, since)
             LEFT JOIN LATERAL (
               SELECT reply, reason FROM radpostauth p
                WHERE p.tenant_id = $1 AND lower(p.username) = c.u AND p.authdate >= c.since
                  AND (p.reply IN ('0', 'Access-Accept')
                       OR p.reason LIKE 'Wrong password%' OR p.reason LIKE 'MAC address not allowed%')
                ORDER BY p.authdate DESC LIMIT 1) l ON true
             LEFT JOIN LATERAL (
               SELECT true AS ok FROM radpostauth p
                WHERE p.tenant_id = $1 AND lower(p.username) = c.u AND p.authdate >= c.since
                  AND p.reply = 'Access-Accept' LIMIT 1) a ON true`,
          [
            t.id,
            docs.map((d) => d.username!.toLowerCase()),
            docs.map((d) => d._id.getTimestamp().toISOString()),
          ],
        ),
        db.query<{ u: string }>(
          `SELECT DISTINCT lower(username) AS u FROM radacct
            WHERE tenant_id = $1 AND acctstoptime IS NULL
              AND acctupdatetime > now() - make_interval(secs => 3 * $2::int)`,
          [t.id, t.interim],
        ),
        db.query<{ username: string; u: string; at: Date; router: string }>(
          `SELECT DISTINCT ON (lower(p.username)) p.username, lower(p.username) AS u, p.authdate AS at,
                  n.shortname AS router
             FROM radpostauth p
             JOIN nas n ON n.nasname = p.nasipaddress AND n.tenant_id = p.tenant_id
            WHERE p.tenant_id = $1 AND n.reseller_ext = $2 AND p.reason LIKE 'User not found%'
              AND p.authdate > now() - make_interval(days => $3::int)
              AND NOT EXISTS (SELECT 1 FROM subscribers s
                               WHERE s.tenant_id = p.tenant_id AND lower(s.username) = lower(p.username))
            ORDER BY lower(p.username), p.authdate DESC`,
          [t.id, id.toHexString(), UNKNOWN_DAYS],
        ),
      ]);
      const online = new Set(open.rows.map((x) => x.u));
      for (const x of logins.rows)
        facts.set(x.u, {
          accepted: x.accepted,
          reason: x.reply === 'Access-Accept' ? null : x.reason,
          viaOld: x.reply === '0' && online.has(x.u),
        });
      const when = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      out.unknown = unknown.rows.map((x) => ({
        id: null,
        username: x.username,
        name: null,
        note: `Last asked ${when.format(x.at)} by ${x.router}${online.has(x.u) ? ', online through the old system' : ''}`,
      }));
    }
    const none: LoginFacts = { accepted: false, reason: null, viaOld: false };
    for (const d of docs) {
      const { ready, note } = readiness(d, facts.get(d.username!.toLowerCase()) ?? none);
      out[ready ? 'ready' : 'waiting'].push({
        id: d._id.toHexString(),
        username: d.username!,
        name: d.name,
        note,
      });
    }
    return out;
  }

  async view(ctx: AuthContext, id: ObjectId, list: List): Promise<z.output<typeof moveView>> {
    const l = await this.lists(ctx, id);
    return {
      counts: { ready: l.ready.length, waiting: l.waiting.length, unknown: l.unknown.length },
      items: l[list].slice(0, SHOWN),
    };
  }

  async excel(ctx: AuthContext, id: ObjectId, list: List): Promise<Buffer> {
    const items = (await this.lists(ctx, id))[list];
    const data: SheetData = [['username', 'name', 'note'], ...items.map((i) => [i.username, i.name, i.note])];
    return writeXlsxFile(data, { sheet: 'Customers', stickyRowsCount: 1 }).toBuffer();
  }

  /** Contact details to correct after an import. A list only: nothing about the login changes. */
  async checkList(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof checkView>> {
    await this.resellers.find(ctx, id);
    const docs = await this.subs(ctx)
      .find(
        { resellerId: id, status: { $ne: 'deleted' } },
        { sort: { phone: 1, username: 1 }, projection: { username: 1, name: 1, phone: 1, address: 1 } },
      )
      .toArray();
    const uses = new Map<string, number>();
    for (const d of docs) uses.set(d.phone, (uses.get(d.phone) ?? 0) + 1);
    const items = docs.flatMap((d) => {
      const n = uses.get(d.phone)!;
      const problems = [
        n > MAX_PHONE_USE ? `Phone used by ${n} customers` : null,
        addressProblem(d.address),
      ].filter((p): p is string => !!p);
      if (!problems.length) return [];
      return [
        {
          id: d._id.toHexString(),
          username: d.username ?? '',
          name: d.name,
          phone: d.phone,
          address: [d.address.line1, d.address.line2, d.address.city].filter(Boolean).join(', '),
          problems,
        },
      ];
    });
    return { count: items.length, items: items.slice(0, SHOWN) };
  }
}

type Id = { id: ObjectId };

@Controller('resellers')
export class MoveController {
  constructor(@Inject(MoveService) private readonly svc: MoveService) {}

  @Get(':id/ready-to-move')
  @Endpoint({
    summary:
      'Ready to move: customers that can log in here, those still waiting (with the reason), and usernames the reseller’s routers asked for that do not exist here',
    tags: ['resellers'],
    permission: 'subscribers.read',
    params: idParams,
    query: listQuery,
    response: moveView,
  })
  view(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof listQuery>) {
    return this.svc.view(ctx, p.id, q.list);
  }

  @Get(':id/ready-to-move/export')
  @Endpoint({
    summary: 'One “ready to move” list as Excel',
    tags: ['resellers'],
    audit: 'reseller.move_export',
    permission: 'subscribers.read',
    params: idParams,
    query: listQuery,
  })
  async export(
    @Ctx() ctx: AuthContext,
    @Param() p: Id,
    @Query() q: z.output<typeof listQuery>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const file = await this.svc.excel(ctx, p.id, q.list);
    attach(reply, `move-${q.list}.xlsx`);
    return file;
  }

  @Get(':id/check-list')
  @Endpoint({
    summary:
      'Check list after an import: phones used by more than 5 customers, and addresses that are empty or only the town',
    tags: ['resellers'],
    permission: 'subscribers.read',
    params: idParams,
    response: checkView,
  })
  checkList(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.svc.checkList(ctx, p.id);
  }
}
