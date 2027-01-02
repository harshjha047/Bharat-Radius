import { Body, Controller, Delete, Get, Inject, Injectable, Param, Post, Put, Query } from '@nestjs/common';
import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import {
  learningOpen,
  ScopedDb,
  type MongoHandle,
  type ResellerDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams, page, pageOf, pageQuery } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { Outbox } from '../sync/outbox.js';
import { ResellersService } from './resellers.js';

/** Window length when opened or extended: default 14 days, at most 30 (review decision). */
export const LEARNING_DEFAULT_DAYS = 14;
export const LEARNING_MAX_DAYS = 30;
const DAY_MS = 86_400_000;

const openBody = z.object({
  mode: z.enum(['confirm', 'trust_first']),
  /** From now; opening again extends (or shortens) the window and may change the mode. */
  days: z.number().int().min(1).max(LEARNING_MAX_DAYS).default(LEARNING_DEFAULT_DAYS),
});
const windowView = z.object({
  open: z.boolean(),
  mode: z.enum(['confirm', 'trust_first']).nullable(),
  until: z.string().nullable(),
  openedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  counts: z.object({ pending: z.number(), learned: z.number() }),
});
const listQuery = pageQuery.extend({ state: z.enum(['pending', 'learned']).default('pending') });
const itemView = z.object({
  id: z.string(),
  username: z.string(),
  name: z.string(),
  state: z.enum(['pending', 'learned']),
  /** Learned: when, from which device (Calling-Station-Id MAC), in which mode. Never the password. */
  learnedAt: z.string().nullable(),
  mac: z.string().nullable(),
  mode: z.enum(['confirm', 'trust_first']).nullable(),
});

@Injectable()
export class PasswordLearningService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(ResellersService) private readonly resellers: ResellersService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  private subs(ctx: AuthContext) {
    return new ScopedDb(this.mongo.db, ctx.scope).collection<SubscriberDoc>('subscribers');
  }

  /** Only ISP staff open, extend or end a window, or reset a learned password (never a reseller). */
  private ispOnly(ctx: AuthContext) {
    if (ctx.scope.kind !== 'tenant') throw forbidden('Only ISP staff manage password learning');
  }

  async view(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof windowView>> {
    const r = await this.resellers.find(ctx, id);
    const w = r.passwordLearning;
    const [pending, learned] = await Promise.all(
      (['pending', 'learned'] as const).map((passwordState) =>
        this.subs(ctx).countDocuments({ resellerId: id, passwordState, status: { $ne: 'deleted' } }),
      ),
    );
    return {
      open: learningOpen(w),
      mode: w?.mode ?? null,
      until: w?.until.toISOString() ?? null,
      openedAt: w?.openedAt.toISOString() ?? null,
      endedAt: w?.endedAt?.toISOString() ?? null,
      counts: { pending: pending!, learned: learned! },
    };
  }

  async open(ctx: AuthContext, id: ObjectId, b: z.output<typeof openBody>) {
    this.ispOnly(ctx);
    const cur = await this.resellers.find(ctx, id);
    if (cur.status === 'deleted') throw notFound('Reseller');
    const now = new Date();
    const window = {
      mode: b.mode,
      until: new Date(now.getTime() + b.days * DAY_MS),
      openedBy: ctx.userId.toHexString(),
      openedAt: now,
    };
    await this.write(ctx, cur, { passwordLearning: window });
    return this.view(ctx, id);
  }

  async end(ctx: AuthContext, id: ObjectId) {
    this.ispOnly(ctx);
    const cur = await this.resellers.find(ctx, id);
    if (!learningOpen(cur.passwordLearning))
      throw conflict('Password learning is not open for this reseller');
    await this.write(ctx, cur, { 'passwordLearning.endedAt': new Date() });
    return this.view(ctx, id);
  }

  /** Reseller change and its RADIUS sync row (learn_windows) in one transaction. */
  private async write(ctx: AuthContext, cur: ResellerDoc, set: Record<string, unknown>) {
    await this.outbox.tx(async (session) => {
      const u = await this.mongo.db.collection<ResellerDoc>('resellers').findOneAndUpdate(
        { _id: cur._id, tenantId: cur.tenantId, version: cur.version },
        {
          $set: { ...set, updatedAt: new Date(), updatedBy: ctx.userId.toHexString() },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!u) throw conflict('The reseller was changed at the same time. Reload and try again.');
      noteChange({
        before: { passwordLearning: cur.passwordLearning ?? null },
        after: { passwordLearning: u.passwordLearning ?? null },
        entityId: u._id,
      });
      await this.outbox.enqueue(session, u.tenantId, 'learn_window', u._id);
    });
  }

  async list(ctx: AuthContext, id: ObjectId, q: z.output<typeof listQuery>) {
    await this.resellers.find(ctx, id);
    const f: Filter<SubscriberDoc> = { resellerId: id, passwordState: q.state, status: { $ne: 'deleted' } };
    if (q.cursor) f._id = { $lt: new ObjectId(q.cursor) };
    const docs = await this.subs(ctx)
      .find(f, {
        sort: { _id: -1 },
        limit: q.limit + 1,
        projection: { username: 1, name: 1, passwordState: 1, learned: 1 },
      })
      .toArray();
    return pageOf(docs, q.limit, (d) => ({
      id: d._id.toHexString(),
      username: d.username ?? '',
      name: d.name,
      state: d.passwordState === 'learned' ? ('learned' as const) : ('pending' as const),
      learnedAt: d.learned?.at.toISOString() ?? null,
      mac: d.learned?.mac ?? null,
      mode: d.learned?.mode ?? null,
    }));
  }

  /**
   * Back to pending: the password is cleared, the epoch bumped (a learn still in flight for the old epoch is
   * ignored), RADIUS synced and the live session disconnected so the next login is learned again.
   */
  async resetPending(ctx: AuthContext, subscriberId: ObjectId) {
    this.ispOnly(ctx);
    const cur = await this.subs(ctx).findOne({ _id: subscriberId, status: { $ne: 'deleted' } });
    if (!cur) throw notFound('Subscriber');
    if (cur.connectionType === 'static')
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'Static IP subscribers log in by MAC: no password to learn',
      );
    const owner = cur.resellerId
      ? await this.mongo.db.collection<ResellerDoc>('resellers').findOne({ _id: cur.resellerId })
      : null;
    if (!owner || !learningOpen(owner.passwordLearning))
      throw conflict('Password learning is not open for this subscriber’s reseller');
    await this.outbox.tx(async (session) => {
      const u = await this.mongo.db.collection<SubscriberDoc>('subscribers').findOneAndUpdate(
        { _id: cur._id, tenantId: cur.tenantId, version: cur.version },
        {
          $set: {
            passwordState: 'pending',
            syncStatus: 'pending',
            updatedAt: new Date(),
            updatedBy: ctx.userId.toHexString(),
          },
          $unset: { pppoePassword: '', learned: '' },
          $inc: { version: 1, learnEpoch: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!u) throw conflict('The subscriber was changed at the same time. Reload and try again.');
      noteChange({ after: { change: 'password reset to pending' }, entityId: u._id });
      await this.outbox.enqueue(session, u.tenantId, 'subscriber', u._id, {
        action: 'disconnect',
        reason: 'password',
      });
    });
    return { ok: true as const };
  }

  /**
   * "Learn passwords again": customers of this reseller that we never accepted here (imported with wrong passwords).
   * Not those who already wait or learned, static IP (MAC login), or who may not log in now (nothing would be learned).
   */
  private async neverIn(ctx: AuthContext, id: ObjectId) {
    this.ispOnly(ctx);
    const r = await this.resellers.find(ctx, id);
    const filter: Filter<SubscriberDoc> = {
      resellerId: id,
      status: { $in: ['active', 'inactive'] },
      connectionType: { $ne: 'static' },
      passwordState: { $nin: ['pending', 'learned'] },
    };
    const docs = await this.subs(ctx)
      .find(filter, { projection: { username: 1 } })
      .toArray();
    return { r, filter, docs: await this.notAccepted(r.tenantId, docs) };
  }

  /** Our own Access-Accept is the only proof: routers also send us the sessions the old RADIUS let in. */
  private async notAccepted<T extends Pick<SubscriberDoc, 'username'>>(tenantId: ObjectId, docs: T[]) {
    if (!docs.length) return docs;
    const t = await this.sessions.pgTenant(tenantId);
    if (!t) return docs;
    const { rows } = await this.sessions.db().query<{ u: string }>(
      `SELECT u FROM unnest($2::text[]) u
        WHERE EXISTS (SELECT 1 FROM radpostauth p
                       WHERE p.tenant_id = $1 AND lower(p.username) = u AND p.reply = 'Access-Accept')`,
      [t.id, docs.map((d) => d.username!.toLowerCase())],
    );
    const seen = new Set(rows.map((x) => x.u));
    return docs.filter((d) => !seen.has(d.username!.toLowerCase()));
  }

  async againCount(ctx: AuthContext, id: ObjectId) {
    return { count: (await this.neverIn(ctx, id)).docs.length };
  }

  async again(ctx: AuthContext, id: ObjectId) {
    const { r, filter, docs } = await this.neverIn(ctx, id);
    if (!learningOpen(r.passwordLearning)) throw conflict('Password learning is not open for this reseller');
    const col = this.mongo.db.collection<SubscriberDoc>('subscribers');
    let count = 0;
    for (let i = 0; i < docs.length; i += 100) {
      // Asked again right before the write: someone may have logged in since the list was made.
      const ids = (await this.notAccepted(r.tenantId, docs.slice(i, i + 100))).map((d) => d._id);
      count += await this.outbox.tx(async (session) => {
        const now = await col
          .find({ ...filter, _id: { $in: ids }, tenantId: r.tenantId }, { projection: { _id: 1 }, session })
          .toArray();
        await col.updateMany(
          { _id: { $in: now.map((d) => d._id) }, tenantId: r.tenantId },
          {
            $set: {
              passwordState: 'pending',
              syncStatus: 'pending',
              updatedAt: new Date(),
              updatedBy: ctx.userId.toHexString(),
            },
            $unset: { pppoePassword: '', learned: '' },
            $inc: { version: 1, learnEpoch: 1 },
          },
          { session },
        );
        // No disconnect: whoever is online now got in through the old RADIUS.
        for (const d of now) await this.outbox.enqueue(session, r.tenantId, 'subscriber', d._id);
        return now.length;
      });
      noteChange({ after: { customers: count }, entityId: id });
    }
    return { count };
  }
}

@Controller('resellers')
export class PasswordLearningController {
  constructor(@Inject(PasswordLearningService) private readonly svc: PasswordLearningService) {}

  @Get(':id/password-learning')
  @Endpoint({
    summary: 'Password learning window of a reseller, with pending and learned counts',
    tags: ['resellers'],
    permission: 'subscribers.read',
    params: idParams,
    response: windowView,
  })
  view(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.svc.view(ctx, p.id);
  }

  @Put(':id/password-learning')
  @Endpoint({
    summary: 'Open or extend password learning for a reseller (ISP staff; default 14 days, at most 30)',
    tags: ['resellers'],
    audit: 'reseller.password_learning_open',
    permission: 'password_learning.manage',
    params: idParams,
    body: openBody,
    response: windowView,
  })
  open(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }, @Body() b: z.output<typeof openBody>) {
    return this.svc.open(ctx, p.id, b);
  }

  @Delete(':id/password-learning')
  @Endpoint({
    summary:
      'End the password learning window now (pending subscribers are then refused: "Password not set")',
    tags: ['resellers'],
    audit: 'reseller.password_learning_end',
    permission: 'password_learning.manage',
    params: idParams,
    response: windowView,
  })
  end(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.svc.end(ctx, p.id);
  }

  @Get(':id/password-learning/subscribers')
  @Endpoint({
    summary:
      'Pending or learned subscribers of a reseller (username, learned at, MAC, mode; never a password)',
    tags: ['resellers'],
    permission: 'subscribers.read',
    params: idParams,
    query: listQuery,
    response: page(itemView),
  })
  list(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }, @Query() q: z.output<typeof listQuery>) {
    return this.svc.list(ctx, p.id, q);
  }

  @Get(':id/password-learning/again')
  @Endpoint({
    summary: 'How many customers of a reseller never logged in here, so their passwords can be learned again',
    tags: ['resellers'],
    permission: 'password_learning.manage',
    params: idParams,
    response: z.object({ count: z.number() }),
  })
  againCount(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.svc.againCount(ctx, p.id);
  }

  @Post(':id/password-learning/again')
  @Endpoint({
    summary:
      'Learn passwords again for the customers of a reseller who never logged in here (open window; nobody is disconnected)',
    tags: ['resellers'],
    audit: 'reseller.password_learn_again',
    permission: 'password_learning.manage',
    params: idParams,
    response: z.object({ count: z.number() }),
  })
  again(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.svc.again(ctx, p.id);
  }
}

@Controller('subscribers')
export class PasswordResetPendingController {
  constructor(@Inject(PasswordLearningService) private readonly svc: PasswordLearningService) {}

  @Post(':id/password/reset-pending')
  @Endpoint({
    summary: 'Reset a password to pending (learned again at the next login; needs an open learning window)',
    tags: ['subscribers'],
    audit: 'subscriber.password_reset_pending',
    permission: 'password_learning.manage',
    params: idParams,
    response: z.object({ ok: z.literal(true) }),
  })
  reset(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.svc.resetPending(ctx, p.id);
  }
}
