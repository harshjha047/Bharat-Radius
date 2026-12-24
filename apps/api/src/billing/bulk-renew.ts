import { createHash } from 'node:crypto';
import { Body, Controller, HttpCode, Inject, Injectable, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ObjectId, type ClientSession } from 'mongodb';
import { z } from 'zod';
import {
  ScopedDb,
  customerPrice,
  grossPrice,
  isPlanAssigned,
  isUnlimited,
  payments,
  performRecharge,
  planSellableIn,
  rechargePeriod,
  walletTerms,
  wallets,
  type BillingTenant,
  type MongoHandle,
  type PaymentDoc,
  type PlanDoc,
  type RechargeDoc,
  type SubscriberDoc,
  type WalletDoc,
  type WalletTerms,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { CONFIG, type Config } from '../config.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { hexId } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { Outbox } from '../sync/outbox.js';
import { assertBranchOpen, idempotencyKey, requireTenant, selfReseller } from './common.js';

/** Complimentary (no invoice, wallets.adjust) bulk renewals take at most this many subscribers. */
export const COMPLIMENTARY_MAX = 50;

const previewBody = z.object({
  /** Ticked rows of one page; each once, at most BULK_RENEW_MAX (checked by the service). */
  subscriberIds: z
    .array(hexId)
    .min(1)
    .max(500)
    .refine((a) => new Set(a).size === a.length, 'each subscriber once'),
  /**
   * ISP staff only, once for the whole batch, as in the single recharge: `cash` (billing.cash) or complimentary
   * `none` (wallets.adjust, a note required, at most 50). A reseller always pays from its own wallet.
   */
  payment: z.enum(['cash', 'none']).optional(),
  note: z.string().trim().min(3).max(200).optional(),
});
const commitBody = previewBody.extend({
  /** `totalPaise` and `previewHash` of the preview the user confirmed. */
  previewTotalPaise: z.number().int().min(0),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/, 'the previewHash of the preview'),
});
type PreviewBody = z.output<typeof previewBody>;
type CommitBody = z.output<typeof commitBody>;

/** Why a ticked subscriber is left out: every refusal of the single recharge, as a code. */
const SKIPS = [
  'deleted',
  'terminated',
  'postpaid',
  'no_plan',
  'plan_archived',
  'plan_not_sellable',
  'branch_suspended',
  'rate_inactive',
] as const;
type Skip = (typeof SKIPS)[number];

const previewItem = z.object({
  subscriber: z.object({
    id: z.string(),
    name: z.string(),
    username: z.string().nullable(),
    customerNo: z.string(),
  }),
  status: z.enum(['eligible', 'skipped']),
  reason: z.enum(SKIPS).nullable(),
  plan: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** Debited from the caller's wallet (0 for ISP staff and a reseller's own plan). */
  walletPricePaise: z.number(),
  /** Invoice: taxable price, GST and total incl. GST (the owning reseller's customer price). */
  customerPricePaise: z.number(),
  taxPaise: z.number(),
  customerTotalPaise: z.number(),
  currentExpiresAt: z.string().nullable(),
  newExpiresAt: z.string().nullable(),
});
export const bulkPreviewView = z.object({
  items: z.array(previewItem),
  eligible: z.number(),
  skipped: z.number(),
  /** How the batch is paid: the reseller's wallet, the customers' cash, or complimentary. */
  payment: z.enum(['wallet', 'cash', 'none']),
  walletTotalPaise: z.number(),
  customerTotalPaise: z.number(),
  /** What Confirm moves: the wallet debit (reseller), the cash collected (staff), 0 when complimentary. */
  totalPaise: z.number(),
  /** null for ISP staff and for an unlimited (level-1) wallet. */
  walletBalancePaise: z.number().nullable(),
  walletUnlimited: z.boolean(),
  /** What the wallet lacks (balance + credit limit); Confirm is refused while above 0. */
  shortfallPaise: z.number(),
  /** Send back with the commit: any change in between gives 409 PREVIEW_STALE with a fresh preview. */
  previewHash: z.string(),
});
export const bulkResultView = z.object({
  batchId: z.string(),
  renewed: z.number(),
  skipped: z.number(),
  recharges: z.array(
    z.object({
      subscriberId: z.string(),
      rechargeId: z.string(),
      invoiceId: z.string().nullable(),
      newExpiresAt: z.string(),
    }),
  ),
  /** Wallet debit of the batch (counted against an app key's money cap). */
  amountPaise: z.number(),
  totalPaise: z.number(),
  replayed: z.boolean(),
});
type PreviewView = z.output<typeof bulkPreviewView>;
type ResultView = z.output<typeof bulkResultView>;

interface BatchDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  idempotencyKey: string;
  /** The commit request (ids, payment, note, preview total and hash): a reused key with another request is refused. */
  requestHash: string;
  subscriberIds: ObjectId[];
  walletId: ObjectId | null;
  payment: 'wallet' | 'cash' | 'none';
  note?: string;
  totalPaise: number;
  rechargeIds: ObjectId[];
  result: Omit<ResultView, 'replayed'>;
  actorId: string;
  createdAt: Date;
}

interface Eligible {
  s: SubscriberDoc;
  plan: PlanDoc;
  terms: WalletTerms | null;
  cp: number;
}

const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

@Injectable()
export class BulkRenewService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private get db() {
    return this.mongo.db;
  }
  private batches() {
    return this.db.collection<BatchDoc>('recharge_batches');
  }

  /** Who may renew how, the same rules as the single recharge plus the batch limits. */
  private rules(ctx: AuthContext, b: PreviewBody) {
    const max = this.config.BULK_RENEW_MAX;
    if (b.subscriberIds.length > max)
      throw new AppError(400, 'VALIDATION_FAILED', `At most ${max} customers in one renewal`);
    if (selfReseller(ctx)) {
      if (b.payment) throw forbidden('A reseller renews from its own wallet');
      return;
    }
    if (!b.payment)
      throw new AppError(400, 'VALIDATION_FAILED', 'Choose how the customers paid: cash or complimentary');
    if (b.payment === 'cash' && !ctx.permissions.has('billing.cash'))
      throw forbidden('You cannot record cash payments');
    if (b.payment === 'none') {
      if (!ctx.permissions.has('wallets.adjust'))
        throw forbidden('Only staff with wallet adjustment rights can give complimentary recharges');
      if (!b.note)
        throw new AppError(400, 'VALIDATION_FAILED', 'Say why the renewal is complimentary (note)');
      if (b.subscriberIds.length > COMPLIMENTARY_MAX)
        throw new AppError(
          400,
          'VALIDATION_FAILED',
          `At most ${COMPLIMENTARY_MAX} customers in one complimentary renewal`,
        );
    }
  }

  /**
   * The preview, worked out exactly as the single recharge would for each subscriber (wallet, rate, customer
   * price, GST, expiry). Any id outside the caller's scope refuses the whole request (404).
   */
  private async evaluate(ctx: AuthContext, b: PreviewBody, session?: ClientSession) {
    const tenantId = requireTenant(ctx);
    const self = selfReseller(ctx);
    const opt = session ? { session } : {};
    const ids = b.subscriberIds.map((x) => new ObjectId(x));
    const found = await new ScopedDb(this.db, ctx.scope)
      .collection<SubscriberDoc>('subscribers')
      .find({ _id: { $in: ids } }, opt)
      .toArray();
    if (found.length !== ids.length) throw notFound('Subscriber');
    const byId = new Map(found.map((s) => [s._id.toHexString(), s]));
    const subs = b.subscriberIds.map((x) => byId.get(x)!);
    const planIds = [...new Set(subs.flatMap((s) => (s.planId ? [s.planId.toHexString()] : [])))];
    const [plans, wallet] = await Promise.all([
      this.db
        .collection<PlanDoc>('plans')
        .find({ _id: { $in: planIds.map((x) => new ObjectId(x)) }, tenantId }, opt)
        .toArray(),
      self ? wallets(this.db).findOne({ ownerId: self, tenantId }, opt) : null,
    ]);
    if (self && !wallet) throw notFound('Wallet');
    const P = new Map(plans.map((p) => [p._id.toHexString(), p]));
    // The same plan for many subscribers: one rate lookup each.
    const termsOf = new Map<string, Promise<WalletTerms>>();
    const priceOf = new Map<string, Promise<number>>();
    const now = new Date();
    const eligible: Eligible[] = [];
    const items: PreviewView['items'] = [];
    const sig: unknown[] = [];

    for (const s of subs) {
      const plan = s.planId ? P.get(s.planId.toHexString()) : undefined;
      let skip: Skip | null = await this.skipOf(ctx, s, plan, session);
      let terms: WalletTerms | null = null;
      if (!skip && self) {
        const k = plan!._id.toHexString();
        if (!termsOf.has(k)) termsOf.set(k, walletTerms(this.db, self, plan!, session));
        try {
          terms = await termsOf.get(k)!;
        } catch (e) {
          if ((e as { status?: number }).status !== 403) throw e;
          skip = 'rate_inactive';
        }
      }
      const base = {
        subscriber: {
          id: s._id.toHexString(),
          name: s.name,
          username: s.username ?? null,
          customerNo: s.customerNo,
        },
        plan: plan ? { id: plan._id.toHexString(), name: plan.name } : null,
        currentExpiresAt: s.expiresAt?.toISOString() ?? null,
      };
      if (skip) {
        items.push({
          ...base,
          status: 'skipped',
          reason: skip,
          walletPricePaise: 0,
          customerPricePaise: 0,
          taxPaise: 0,
          customerTotalPaise: 0,
          newExpiresAt: null,
        });
        sig.push([s._id, s.version, skip]);
        continue;
      }
      const ck = `${s.resellerId?.toHexString() ?? ''}:${plan!._id.toHexString()}`;
      if (!priceOf.has(ck)) priceOf.set(ck, customerPrice(this.db, s.resellerId, plan!, session));
      const cp = await priceOf.get(ck)!;
      const total = grossPrice(cp, plan!.gstRatePercent);
      const period = rechargePeriod(s.expiresAt, plan!.validityDays, 1, now);
      eligible.push({ s, plan: plan!, terms, cp });
      items.push({
        ...base,
        status: 'eligible',
        reason: null,
        walletPricePaise: terms?.amountPaise ?? 0,
        customerPricePaise: cp,
        taxPaise: total - cp,
        customerTotalPaise: total,
        newExpiresAt: period.end.toISOString(),
      });
      // Not `now`: the hash must not change by itself between preview and commit.
      sig.push([
        s._id,
        s.version,
        plan!._id,
        plan!.version,
        terms?.amountPaise ?? 0,
        cp,
        plan!.gstRatePercent,
      ]);
    }

    const walletTotalPaise = items.reduce((a, i) => a + i.walletPricePaise, 0);
    const customerTotalPaise = items.reduce((a, i) => a + i.customerTotalPaise, 0);
    const payment = self ? ('wallet' as const) : b.payment!;
    const unlimited = !!wallet && isUnlimited(wallet);
    const available = wallet && !unlimited ? wallet.balancePaise + (wallet.creditLimitPaise ?? 0) : null;
    const view: PreviewView = {
      items,
      eligible: eligible.length,
      skipped: items.length - eligible.length,
      payment,
      walletTotalPaise,
      customerTotalPaise,
      totalPaise: payment === 'wallet' ? walletTotalPaise : payment === 'cash' ? customerTotalPaise : 0,
      walletBalancePaise: wallet && !unlimited ? wallet.balancePaise : null,
      walletUnlimited: unlimited,
      shortfallPaise: available === null ? 0 : Math.max(0, walletTotalPaise - available),
      previewHash: sha([wallet?._id ?? null, payment, sig]),
    };
    return { view, eligible, wallet };
  }

  /** The single recharge's refusals for this subscriber, as a skip code (null: it can be renewed). */
  private async skipOf(
    ctx: AuthContext,
    s: SubscriberDoc,
    plan: PlanDoc | undefined,
    session?: ClientSession,
  ): Promise<Skip | null> {
    if (s.status === 'deleted') return 'deleted';
    if (s.status === 'terminated') return 'terminated';
    if (s.billingType !== 'prepaid') return 'postpaid';
    if (!s.planId) return 'no_plan';
    if (!plan || plan.status !== 'active' || !plan.billingTypes.includes('prepaid')) return 'plan_archived';
    if (!planSellableIn(plan, s.ancestors) || !(await isPlanAssigned(this.db, plan, s.ancestors, session)))
      return 'plan_not_sellable';
    if (selfReseller(ctx)) {
      try {
        await assertBranchOpen(this.db, s.tenantId, s.ancestors, session);
      } catch (e) {
        if ((e as { code?: string }).code !== 'BRANCH_SUSPENDED') throw e;
        return 'branch_suspended';
      }
    }
    return null;
  }

  async preview(ctx: AuthContext, b: PreviewBody): Promise<PreviewView> {
    this.rules(ctx, b);
    return (await this.evaluate(ctx, b)).view;
  }

  /**
   * All or nothing in one transaction: the preview is worked out again inside it (409 PREVIEW_STALE with the fresh
   * one if anything changed; 409 WALLET_INSUFFICIENT if the wallet is short), then each subscriber is recharged
   * exactly as a single recharge (wallet debit, ledger, expiry, RADIUS sync, invoice, receipt SMS).
   */
  async commit(ctx: AuthContext, key: string, b: CommitBody): Promise<ResultView> {
    this.rules(ctx, b);
    const tenantId = requireTenant(ctx);
    const self = selfReseller(ctx);
    const actor = ctx.userId.toHexString();
    const requestHash = sha([
      b.subscriberIds,
      b.payment ?? null,
      b.note ?? null,
      b.previewTotalPaise,
      b.previewHash,
    ]);
    const replay = async (): Promise<ResultView | null> => {
      const won = await this.batches().findOne({ tenantId, idempotencyKey: key });
      if (!won) return null;
      if (won.requestHash !== requestHash)
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for another renewal',
        );
      return { ...won.result, replayed: true };
    };
    const prior = await replay();
    if (prior) return prior;
    const tenant = (await this.db.collection<BillingTenant>('tenants').findOne({ _id: tenantId }))!;

    let done: { result: ResultView; batch: BatchDoc; rows: RechargeDoc[] } | null;
    try {
      done = await this.outbox.tx(async (session) => {
        // The same request committed meanwhile (a retried transaction sees it): answer with it, outside.
        if (await this.batches().findOne({ tenantId, idempotencyKey: key }, { session })) return null;
        const p = await this.evaluate(ctx, b, session);
        if (p.view.previewHash !== b.previewHash || p.view.totalPaise !== b.previewTotalPaise)
          throw new AppError(409, 'PREVIEW_STALE', 'Something changed since the preview: check it again', {
            preview: p.view,
          });
        if (p.view.shortfallPaise > 0)
          throw new AppError(
            409,
            'WALLET_INSUFFICIENT',
            'The wallet cannot pay for this renewal: nothing was renewed',
            { preview: p.view },
          );
        if (!p.eligible.length)
          throw new AppError(400, 'VALIDATION_FAILED', 'None of these customers can be renewed', {
            preview: p.view,
          });
        const batch: BatchDoc = {
          _id: new ObjectId(),
          tenantId,
          idempotencyKey: key,
          requestHash,
          subscriberIds: b.subscriberIds.map((x) => new ObjectId(x)),
          walletId: p.wallet?._id ?? null,
          payment: p.view.payment,
          ...(b.note ? { note: b.note } : {}),
          totalPaise: p.view.totalPaise,
          rechargeIds: [],
          result: { batchId: '', renewed: 0, skipped: 0, recharges: [], amountPaise: 0, totalPaise: 0 },
          actorId: actor,
          createdAt: new Date(),
        };
        // First write: an identical commit running at the same time conflicts here, not after the debits.
        await this.batches().insertOne(batch, { session });
        const rows: RechargeDoc[] = [];
        for (const e of p.eligible)
          rows.push(await this.renewOne(session, tenant, e, p.wallet, b, key, actor, self));
        const stored: BatchDoc['result'] = {
          batchId: batch._id.toHexString(),
          renewed: rows.length,
          skipped: p.view.skipped,
          recharges: rows.map((r) => ({
            subscriberId: r.subscriberId.toHexString(),
            rechargeId: r._id.toHexString(),
            invoiceId: r.invoiceId?.toHexString() ?? null,
            newExpiresAt: r.newExpiresAt.toISOString(),
          })),
          amountPaise: rows.reduce((a, r) => a + r.amountPaise, 0),
          totalPaise: p.view.totalPaise,
        };
        await this.batches().updateOne(
          { _id: batch._id },
          { $set: { result: stored, rechargeIds: rows.map((r) => r._id) } },
          { session },
        );
        return { result: { ...stored, replayed: false }, batch: { ...batch, result: stored }, rows };
      });
    } catch (e) {
      // The same key committed by a parallel request: its answer, or 409 if the request differs.
      if ((e as { code?: number }).code === 11000) {
        const r = await replay();
        if (r) return r;
      }
      throw e;
    }
    if (!done) return (await replay())!;
    // Audit: the batch (route action recharge.bulk) and each recharge as a single one would be.
    const b0 = done.batch;
    noteChange({
      after: {
        walletId: b0.walletId,
        payment: b0.payment,
        note: b0.note,
        subscriberIds: b0.subscriberIds,
        rechargeIds: done.rows.map((r) => r._id),
        renewed: done.rows.length,
        totalPaise: b0.totalPaise,
        idempotencyKey: b0.idempotencyKey,
      },
      entityId: b0._id,
    });
    for (const r of done.rows) noteChange({ after: r, entityId: r._id, action: 'recharge.create' });
    return done.result;
  }

  /** One subscriber, exactly as RechargesService.create (cash: a captured payment linked to it). */
  private async renewOne(
    session: ClientSession,
    tenant: BillingTenant,
    e: Eligible,
    wallet: WalletDoc | null,
    b: CommitBody,
    key: string,
    actor: string,
    self: ObjectId | null,
  ): Promise<RechargeDoc> {
    let paymentId: ObjectId | undefined;
    if (b.payment === 'cash' && e.cp !== 0) {
      paymentId = new ObjectId();
      const now = new Date();
      const p: PaymentDoc = {
        _id: paymentId,
        tenantId: e.s.tenantId,
        subscriberId: e.s._id,
        ancestors: e.s.ancestors,
        method: 'cash',
        amountPaise: grossPrice(e.cp, e.plan.gstRatePercent),
        status: 'captured',
        purpose: { type: 'recharge', planId: e.plan._id },
        collectedBy: actor,
        capturedAt: now,
        settledAt: now,
        createdAt: now,
        updatedAt: now,
        createdBy: actor,
      };
      await payments(this.db).insertOne(p, { session });
    }
    const r = await performRecharge(this.db, session, {
      tenant,
      subscriber: e.s,
      plan: e.plan,
      channel: self ? 'reseller_wallet' : b.payment === 'cash' ? 'cash' : 'staff',
      ...(self && wallet ? { wallet: { doc: wallet, resellerId: self, ...e.terms! } } : {}),
      customerPricePaise: e.cp,
      quantity: 1,
      invoice: b.payment !== 'none',
      idempotencyKey: `${key}:bulk:${e.s._id.toHexString()}`,
      actor,
      ...(paymentId ? { paymentId } : {}),
    });
    if (paymentId)
      await payments(this.db).updateOne(
        { _id: paymentId },
        {
          $set: {
            rechargeId: r.recharge._id,
            ...(r.recharge.invoiceId ? { invoiceId: r.recharge.invoiceId } : {}),
          },
        },
        { session },
      );
    return r.recharge;
  }
}

@Controller('recharges')
export class BulkRenewController {
  constructor(@Inject(BulkRenewService) private readonly s: BulkRenewService) {}

  @Post('bulk/preview')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Bulk renewal preview: per subscriber eligible (plan, price, GST, expiry) or skipped (reason); totals, wallet, shortfall',
    tags: ['recharges'],
    // A read, but a POST (the ids go in the body): who previewed which customers is kept like any POST.
    audit: 'recharge.bulk_preview',
    permission: 'recharges.create',
    body: previewBody,
    response: bulkPreviewView,
  })
  preview(@Ctx() ctx: AuthContext, @Body() b: PreviewBody) {
    return this.s.preview(ctx, b);
  }

  @Post('bulk')
  @HttpCode(200)
  @Endpoint({
    summary:
      'Bulk renewal, all or nothing (same plan, one invoice each). Send the preview total and hash; Idempotency-Key required',
    tags: ['recharges'],
    audit: 'recharge.bulk',
    permission: 'recharges.create',
    body: commitBody,
    response: bulkResultView,
  })
  bulk(@Ctx() ctx: AuthContext, @Req() req: FastifyRequest, @Body() b: CommitBody) {
    return this.s.commit(ctx, idempotencyKey(req, ctx), b);
  }
}
