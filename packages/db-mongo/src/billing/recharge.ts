import { ObjectId, type ClientSession, type Db } from 'mongodb';
import { coaFor } from '../coa-policy.js';
import { releaseFixedIp } from '../subscriber-write.js';
import { addressKind, firstFreeFixedIp, fixedIpFields } from '../fixed-ip.js';
import type { NasDeviceDoc, OutboxDoc, PlanDoc, ResellerDoc, SubscriberDoc } from '../types.js';
import { invoices, issueCreditNote, issueInvoice, type BillingTenant } from './invoices.js';
import { addToTotals, isUnlimited, move } from './ledger.js';
import {
  MoneyError,
  endOfIstDay,
  grossPrice,
  istDate,
  rechargePeriod,
  rupees,
  taxableForGross,
} from './money.js';
import { notify } from './notify.js';
import type { PaymentDoc, RechargeChannel, RechargeDoc, WalletDoc } from './types.js';

export const recharges = (db: Db) => db.collection<RechargeDoc>('recharges');

export async function enqueueSubscriberSync(
  db: Db,
  session: ClientSession,
  s: Pick<SubscriberDoc, '_id' | 'tenantId'>,
  coa?: OutboxDoc['coa'],
) {
  const now = new Date();
  await db.collection<OutboxDoc>('outbox').insertOne(
    {
      _id: new ObjectId(),
      tenantId: s.tenantId,
      entity: 'subscriber',
      entityId: s._id,
      ...(coa ? { coa } : {}),
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
    },
    { session },
  );
}

/** Applies a subscriber change with optimistic locking, queues the RADIUS sync and the CoA it needs. */
export async function updateSubscriber(
  db: Db,
  session: ClientSession,
  cur: SubscriberDoc,
  set: Record<string, unknown>,
  unset: Record<string, ''> = {},
  actor = 'system',
  coa?: OutboxDoc['coa'],
): Promise<SubscriberDoc> {
  const u = await db.collection<SubscriberDoc>('subscribers').findOneAndUpdate(
    { _id: cur._id, tenantId: cur.tenantId, version: cur.version },
    {
      $set: { ...set, syncStatus: 'pending', updatedAt: new Date(), updatedBy: actor },
      $inc: { version: 1 },
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
    },
    { returnDocument: 'after', session },
  );
  if (!u) throw new MoneyError(409, 'CONFLICT', 'The subscriber was changed at the same time; try again');
  await enqueueSubscriberSync(db, session, u, coa ?? coaFor(cur, u));
  return u;
}

/** SMS to the owning reseller (template fixed_ip_pending): which customer waits for an address, on which router. */
async function fixedIpPendingNotice(
  db: Db,
  session: ClientSession,
  s: SubscriberDoc,
  nasId: ObjectId | null,
  key: string,
) {
  if (!s.resellerId) return; // a direct ISP customer: the staff alert is enough
  const [reseller, router] = await Promise.all([
    db
      .collection<ResellerDoc>('resellers')
      .findOne({ _id: s.resellerId }, { session, projection: { phone: 1 } }),
    nasId
      ? db
          .collection<NasDeviceDoc>('nas_devices')
          .findOne({ _id: nasId }, { session, projection: { name: 1 } })
      : null,
  ]);
  if (!reseller?.phone) return;
  await notify(db, session, {
    tenantId: s.tenantId,
    to: reseller.phone,
    key: 'fixed_ip_pending',
    vars: [`${s.customerNo}${s.username ? ` (${s.username})` : ''}`, router?.name ?? 'unknown router'],
    dedupeKey: `fixed_ip_pending:${key}`,
    ref: { type: 'subscriber', id: s._id },
  });
}

export interface RechargeInput {
  tenant: BillingTenant;
  subscriber: SubscriberDoc;
  plan: PlanDoc;
  channel: RechargeChannel;
  /** The recharging reseller's wallet and the price it pays per period; absent for ISP staff and direct customers. */
  wallet?: {
    doc: WalletDoc;
    resellerId: ObjectId;
    amountPaise: number;
    walletModel?: 'prepaid' | 'revenue_share';
    shareBp?: number;
  };
  /** Taxable price to the customer per period (invoice), excl. GST. */
  customerPricePaise: number;
  /** Periods bought at once (1–12); default 1. */
  quantity?: number;
  /** false for complimentary staff recharges (no invoice). */
  invoice: boolean;
  /**
   * Set by hand in the recharge popup (`recharges.override`): customer total incl. GST (whole rupees) and/or the
   * last valid day. Only the invoice and expiry change; the wallet debit stays the plan price/share × periods.
   */
  override?: { customerTotalPaise?: number; expiresAt?: Date; reason: string };
  idempotencyKey: string;
  actor: string;
  /**
   * Onto a public_fixed plan without a fixed IP: the router to take the next free address from (the one the
   * customer last logged in through, resolved by the caller). Missing or full → refused before any debit.
   */
  fixedNasId?: ObjectId;
  /**
   * Online payment already captured: never refused for the fixed IP (staff assign it from the Fixed IP card) or a
   * terminated account.
   */
  alreadyPaid?: boolean;
  paymentId?: ObjectId;
  now?: Date;
}

export interface RechargeResult {
  recharge: RechargeDoc;
  subscriber: SubscriberDoc | null;
  replayed: boolean;
}

/**
 * Unused days that end when this customer is recharged with `planId`; 0 when none do and the days are added. Below
 * level 1 (the customer's own reseller, whoever recharges) a running period does not carry over to another plan:
 * cheap days would become fast ones. A customer left without a plan counts as being on another one.
 */
export function unusedDaysEnding(
  s: Pick<SubscriberDoc, 'ancestors' | 'planId' | 'expiresAt'>,
  planId: ObjectId | null,
  now = new Date(),
): number {
  if (s.ancestors.length < 2 || !s.expiresAt || s.expiresAt <= now) return 0;
  if (planId && s.planId?.equals(planId)) return 0;
  return Math.ceil((s.expiresAt.getTime() - now.getTime()) / 86_400_000);
}

/** The period a recharge of this customer buys: the quote, the longest allowed date and the recharge itself. */
export const periodFor = (
  s: Pick<SubscriberDoc, 'ancestors' | 'planId' | 'expiresAt'>,
  plan: Pick<PlanDoc, '_id' | 'validityDays'>,
  quantity = 1,
  now = new Date(),
) =>
  rechargePeriod(unusedDaysEnding(s, plan._id, now) ? null : s.expiresAt, plan.validityDays, quantity, now);

/** A terminated subscriber buys nothing until staff activate it. */
export function assertNotTerminated(s: Pick<SubscriberDoc, 'status'>) {
  if (s.status === 'terminated')
    throw new MoneyError(
      409,
      'CONFLICT',
      'This account is terminated; staff must activate it before a recharge',
    );
}

/**
 * Prepaid recharge (accounts team §12, TRD §6.5) in the caller's transaction: idempotency check → conditional
 * debit of the recharging level's wallet only → recharge + RECHARGE ledger entry → new expiry and plan, a suspended
 * or disabled customer active again → RADIUS sync with the CoA that restores speed → paid GST invoice → receipt SMS.
 * Short balance → nothing changes.
 */
export async function performRecharge(
  db: Db,
  session: ClientSession,
  r: RechargeInput,
): Promise<RechargeResult> {
  const prior = await recharges(db).findOne({ idempotencyKey: r.idempotencyKey }, { session });
  if (prior) {
    if (!prior.subscriberId.equals(r.subscriber._id)) {
      throw new MoneyError(409, 'CONFLICT', 'This idempotency key was already used for another recharge');
    }
    return { recharge: prior, subscriber: null, replayed: true };
  }
  const s = r.subscriber;
  if (s.status === 'deleted') throw new MoneyError(404, 'NOT_FOUND', 'Subscriber not found');
  // Paid online before the termination: the money is recorded, but the account stays terminated.
  if (!r.alreadyPaid) assertNotTerminated(s);
  if (s.billingType !== 'prepaid') {
    throw new MoneyError(
      400,
      'VALIDATION_FAILED',
      'Postpaid customers pay their invoices; they are not recharged',
    );
  }
  if (r.plan.status !== 'active' || !r.plan.billingTypes.includes('prepaid')) {
    throw new MoneyError(400, 'VALIDATION_FAILED', 'This plan cannot be sold as prepaid');
  }
  const qty = r.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1 || qty > 12) {
    throw new MoneyError(400, 'VALIDATION_FAILED', 'Quantity must be 1–12');
  }
  // Fixed public IP first: refused here, before any wallet debit or invoice.
  let fixed: Record<string, unknown> = {};
  // Not for a terminated account (paid online before): it cannot log in and must not hold an address. A static IP set
  // by staff stays until they clear it.
  if (r.plan.addressType === 'public_fixed' && !s.network.staticIp && s.status !== 'terminated') {
    const c = r.fixedNasId ? await firstFreeFixedIp(db, s.tenantId, r.fixedNasId, session) : null;
    if (c) fixed = fixedIpFields(c.ip, c.pool);
    else if (r.alreadyPaid) {
      // Paid online and the pools filled up meanwhile: recharge anyway, flag it for staff and tell the reseller.
      fixed = { 'network.fixedIpPending': { nasId: r.fixedNasId ?? null, at: r.now ?? new Date() } };
      await fixedIpPendingNotice(db, session, s, r.fixedNasId ?? null, r.idempotencyKey);
    } else
      throw new MoneyError(
        409,
        'CONFLICT',
        r.fixedNasId
          ? 'No free address in the fixed pools of the router this customer last used; nothing was charged'
          : 'A Public fixed plan takes its address from the router the customer last logged in through, and there is no recent session; nothing was charged',
      );
  }
  const previous =
    s.planId && !s.planId.equals(r.plan._id)
      ? await db
          .collection<PlanDoc>('plans')
          .findOne({ _id: s.planId }, { session, projection: { addressType: 1, ipPool: 1 } })
      : null;
  const now = r.now ?? new Date();
  const id = new ObjectId();
  const walletTotal = (r.wallet?.amountPaise ?? 0) * qty;
  let walletTxnId: ObjectId | null = null;
  const unlimited = !!r.wallet && isUnlimited(r.wallet.doc);
  // Unlimited (L1) wallet: no debit, only its recharged total moves.
  if (unlimited) await addToTotals(db, session, r.wallet!.doc._id, 'rechargedPaise', walletTotal);
  // Zero for a reseller's own plan: the recharge is still recorded against the wallet, with no ledger entry.
  else if (r.wallet && walletTotal > 0) {
    const txn = await move(db, session, {
      tenantId: s.tenantId,
      walletId: r.wallet.doc._id,
      deltaPaise: -walletTotal,
      type: 'RECHARGE',
      referenceId: id,
      description: `Recharge ${s.username ?? s.customerNo} · ${r.plan.name}${qty > 1 ? ` × ${qty}` : ''}`,
      actor: r.actor,
    });
    walletTxnId = txn._id;
  }
  const period = periodFor(s, r.plan, qty, now);
  const o = r.override;
  const newExpiresAt = o?.expiresAt ? endOfIstDay(o.expiresAt) : period.end;
  if (newExpiresAt <= now || newExpiresAt <= period.start) {
    throw new MoneyError(400, 'VALIDATION_FAILED', 'Valid until must be after the period start');
  }
  const quotedTotal = grossPrice(r.customerPricePaise * qty, r.plan.gstRatePercent);
  const priced = o?.customerTotalPaise !== undefined;
  if (priced && !r.invoice) {
    throw new MoneyError(400, 'VALIDATION_FAILED', 'A complimentary recharge has no price to change');
  }
  const taxableTotal = priced
    ? taxableForGross(o.customerTotalPaise!, r.plan.gstRatePercent)
    : r.customerPricePaise * qty;
  const days = Math.round((newExpiresAt.getTime() + 1000 - period.start.getTime()) / 86_400_000);
  const oldStatus = s.status === 'suspended' || s.status === 'disabled' ? s.status : null;
  const updated = await updateSubscriber(
    db,
    session,
    s,
    // A plan activates a `new` (imported, not yet activated) subscriber, and a suspended or disabled one.
    {
      planId: r.plan._id,
      expiresAt: newExpiresAt,
      ...(s.status === 'new' || oldStatus ? { status: 'active' } : {}),
      ...fixed,
    },
    {
      // A plan of another kind releases a fixed public IP (its address is then free for someone else).
      ...((r.plan.addressType !== 'public_fixed' && releaseFixedIp(s)) || {}),
      ...(oldStatus ? { suspendReason: '' } : {}),
    },
    r.actor,
    // Another kind of address (type or pool name), or an earlier end date (the session's time limit is set at login):
    // a reconnect, not a speed CoA.
    (previous && addressKind(previous) !== addressKind(r.plan)) || (s.expiresAt && newExpiresAt < s.expiresAt)
      ? { action: 'disconnect', reason: 'plan_change' }
      : undefined,
  ).catch((e: unknown) => {
    if ((e as { code?: number }).code === 11000 && Object.keys(fixed).length)
      throw new MoneyError(
        409,
        'CONFLICT',
        'The fixed address was taken at the same moment; nothing was charged, try again',
      );
    throw e;
  });

  const grossCustomer = r.invoice
    ? await issueInvoice(db, session, {
        tenant: r.tenant,
        subscriber: updated,
        plan: r.plan,
        ...(priced
          ? { ratePaise: taxableTotal }
          : { ratePaise: r.customerPricePaise, ...(qty > 1 ? { qty } : {}) }),
        description: `${r.plan.name}${priced && qty > 1 ? ` × ${qty}` : ''} · ${o?.expiresAt ? days : r.plan.validityDays * qty} days, ${istDate(period.start)} to ${istDate(newExpiresAt)}`,
        periodStart: period.start,
        periodEnd: newExpiresAt,
        type: 'prepaid_recharge',
        issueDate: now,
        rechargeId: id,
        paidPaise: Number.MAX_SAFE_INTEGER,
        actor: r.actor,
      })
    : null;

  const doc: RechargeDoc = {
    _id: id,
    tenantId: s.tenantId,
    subscriberId: s._id,
    planId: r.plan._id,
    siteResellerId: r.wallet?.resellerId ?? null,
    ancestors: s.ancestors,
    walletId: r.wallet?.doc._id ?? null,
    walletTxnId,
    amountPaise: walletTotal,
    ...(unlimited ? { unlimited: true as const } : {}),
    customerPricePaise: taxableTotal,
    taxPaise: grossCustomer
      ? grossCustomer.totalPaise - grossCustomer.taxablePaise - grossCustomer.roundOffPaise
      : 0,
    channel: r.channel,
    status: 'SUCCESS',
    rechargeDate: now,
    oldExpiresAt: s.expiresAt ?? null,
    newExpiresAt,
    periodStart: period.start,
    ...(qty > 1 ? { quantity: qty } : {}),
    oldPlanId: s.planId ?? null,
    ...(oldStatus ? { oldStatus, ...(s.suspendReason ? { oldSuspendReason: s.suspendReason } : {}) } : {}),
    ...(r.wallet?.walletModel === 'revenue_share'
      ? { walletModel: 'revenue_share' as const, shareBp: r.wallet.shareBp! }
      : {}),
    ...(o && (priced || o.expiresAt)
      ? {
          override: {
            ...(priced ? { customerTotalPaise: { quoted: quotedTotal, set: o.customerTotalPaise! } } : {}),
            ...(o.expiresAt ? { expiresAt: { quoted: period.end, set: newExpiresAt } } : {}),
            reason: o.reason,
          },
        }
      : {}),
    ...(r.paymentId ? { paymentId: r.paymentId } : {}),
    ...(grossCustomer ? { invoiceId: grossCustomer._id } : {}),
    actorId: r.actor,
    idempotencyKey: r.idempotencyKey,
    createdAt: now,
  };
  await recharges(db).insertOne(doc, { session });
  if (grossCustomer) {
    await notify(db, session, {
      tenantId: s.tenantId,
      to: s.phone,
      key: 'payment_receipt',
      vars: [
        s.name,
        rupees(grossCustomer.totalPaise),
        r.plan.name,
        istDate(newExpiresAt),
        grossCustomer.number,
      ],
      ref: { type: 'recharge', id },
    });
  }
  return { recharge: doc, subscriber: updated, replayed: false };
}

/** A reseller below level 1 may refund a recharge for this long. */
const REFUND_WINDOW_HOURS = 24;

/**
 * Why `self`, a reseller below level 1, may not refund this recharge; null when it may. `payer` is the reseller whose
 * wallet paid, `expiresAt` the customer's expiry now, `replaced` when the customer was recharged again since. ISP
 * staff and level 1 have none of these limits.
 */
export function branchRefundProblem(
  rc: RechargeDoc,
  self: ObjectId,
  payer: Pick<ResellerDoc, '_id' | 'ancestors'> | null | undefined,
  expiresAt: Date | null | undefined,
  replaced: boolean,
): string | null {
  if (rc.channel === 'online')
    return 'This recharge was paid online; only ISP staff or the level 1 reseller can refund it';
  if (!rc.walletId || !payer || ![...payer.ancestors, payer._id].some((r) => r.equals(self)))
    return 'No wallet in your branch paid for this recharge, so you cannot refund it';
  if (Date.now() - rc.rechargeDate.getTime() > REFUND_WINDOW_HOURS * 3_600_000)
    return `A recharge can only be refunded within ${REFUND_WINDOW_HOURS} hours`;
  if (expiresAt?.getTime() !== rc.newExpiresAt.getTime())
    return 'The customer’s expiry has changed since this recharge, so it cannot be refunded';
  if (replaced) return 'The customer was recharged again since, so this recharge cannot be refunded';
  return null;
}

/**
 * The recharge whose old state a refund of `rc` puts back: `rc` itself, or the oldest of the refunded ones right below
 * it. An older recharge refunded while a newer one is in force rolls nothing back, so its days and plan are still in
 * the newer one's old state. `status` is the newest status any of them lifted.
 */
async function rollbackTo(db: Db, session: ClientSession, rc: RechargeDoc) {
  let to = rc;
  let status = rc.oldStatus ? rc : null;
  for (;;) {
    const below = await recharges(db).findOne(
      {
        tenantId: rc.tenantId,
        subscriberId: rc.subscriberId,
        createdAt: { $lt: to.createdAt },
        // Refunded before `to` was made: rolled back then, and no part of its old state.
        $or: [{ status: 'SUCCESS' }, { 'reversal.at': { $gt: to.createdAt } }],
      },
      { session, sort: { createdAt: -1 } },
    );
    // Still in force, or the date was changed in between (by hand, a cancelled plan): that state stays.
    if (below?.status !== 'REVERSED' || below.newExpiresAt.getTime() !== to.oldExpiresAt?.getTime())
      return { to, status };
    to = below;
    if (!status && below.oldStatus) status = below;
  }
}

/**
 * Refund / reversal (accounts team §17): a new REFUND credit to the wallet that paid, recharge marked REVERSED,
 * credit note against its invoice; expiry, plan and the status it lifted rolled back while this recharge is still
 * the latest, past any older ones refunded before it. Nothing is edited or deleted.
 */
export async function reverseRecharge(
  db: Db,
  session: ClientSession,
  input: {
    tenant: BillingTenant;
    recharge: RechargeDoc;
    reason: string;
    actor: string;
    /** The refunding reseller when it is below level 1: branchRefundProblem applies. */
    belowLevel1?: ObjectId | null;
  },
): Promise<RechargeDoc> {
  const rc = await recharges(db).findOne(
    { _id: input.recharge._id, tenantId: input.recharge.tenantId },
    { session },
  );
  if (!rc) throw new MoneyError(404, 'NOT_FOUND', 'Recharge not found');
  if (rc.status !== 'SUCCESS') throw new MoneyError(409, 'CONFLICT', 'This recharge is already reversed');
  const sub = await db
    .collection<SubscriberDoc>('subscribers')
    .findOne({ _id: rc.subscriberId }, { session });
  // Two plan changes on one day can end on the same date, so the date alone does not show which is the latest.
  const replaced = !!(await recharges(db).findOne(
    {
      tenantId: rc.tenantId,
      subscriberId: rc.subscriberId,
      status: 'SUCCESS',
      createdAt: { $gt: rc.createdAt },
    },
    { session, projection: { _id: 1 } },
  ));
  if (input.belowLevel1) {
    const payer =
      rc.siteResellerId &&
      (await db
        .collection<ResellerDoc>('resellers')
        .findOne({ _id: rc.siteResellerId }, { session, projection: { ancestors: 1 } }));
    const problem = branchRefundProblem(rc, input.belowLevel1, payer, sub?.expiresAt, replaced);
    if (problem) throw new MoneyError(409, 'CONFLICT', problem);
  }

  if (rc.unlimited && rc.walletId)
    await addToTotals(db, session, rc.walletId, 'refundedPaise', rc.amountPaise);
  const refund =
    !rc.unlimited && rc.walletId && rc.amountPaise > 0
      ? await move(db, session, {
          tenantId: rc.tenantId,
          walletId: rc.walletId,
          deltaPaise: rc.amountPaise,
          type: 'REFUND',
          referenceId: rc._id,
          description: `Refund of recharge — ${input.reason}`,
          actor: input.actor,
        })
      : null;

  if (sub && !replaced && sub.expiresAt?.getTime() === rc.newExpiresAt.getTime()) {
    const { to, status } = await rollbackTo(db, session, rc);
    const set: Record<string, unknown> = { expiresAt: to.oldExpiresAt ?? new Date() };
    const unset: Record<string, ''> = {};
    if (to.oldPlanId) set.planId = to.oldPlanId;
    // Had days but no plan, or an older recharge gave the plan: neither comes back on a refunded plan.
    else if (to !== rc || (to.periodStart && to.oldExpiresAt && to.periodStart < to.oldExpiresAt))
      unset.planId = '';
    // Suspended again or terminated since: that newer decision stays.
    if (status && sub.status === 'active') {
      set.status = status.oldStatus;
      if (status.oldSuspendReason) set.suspendReason = status.oldSuspendReason;
    }
    await updateSubscriber(db, session, sub, set, unset, input.actor);
  }

  let creditNoteId: ObjectId | null = null;
  if (rc.invoiceId) {
    const inv = await invoices(db).findOne({ _id: rc.invoiceId }, { session });
    if (inv && inv.creditedPaise === 0) {
      creditNoteId = (
        await issueCreditNote(db, session, {
          tenant: input.tenant,
          invoice: inv,
          reason: input.reason,
          actor: input.actor,
        })
      )._id;
    }
  }
  if (rc.paymentId) {
    await db
      .collection<PaymentDoc>('payments')
      .updateOne({ _id: rc.paymentId }, { $set: { status: 'refunded', updatedAt: new Date() } }, { session });
  }
  const u = await recharges(db).findOneAndUpdate(
    { _id: rc._id, status: 'SUCCESS' },
    {
      $set: {
        status: 'REVERSED',
        reversal: {
          refundTxnId: refund?._id ?? null,
          creditNoteId,
          reason: input.reason,
          by: input.actor,
          at: new Date(),
        },
      },
    },
    { returnDocument: 'after', session },
  );
  if (!u) throw new MoneyError(409, 'CONFLICT', 'This recharge is already reversed');
  return u;
}
