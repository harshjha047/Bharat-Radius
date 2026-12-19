import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { from, mergeMap, type Observable } from 'rxjs';
import { walletTransfers, type CreditNoteDoc, type MongoHandle } from '@isp/db-mongo';
import { ENDPOINT, type EndpointOptions, type MoneyKind } from '../http/endpoint.js';
import { MONGO } from '../infra/infra.module.js';
import { IntegrationAuth } from './integration-auth.js';

type Result = Record<string, unknown> | null | undefined;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const oid = (v: unknown) => (typeof v === 'string' && ObjectId.isValid(v) ? new ObjectId(v) : null);

/**
 * The money a call moved, from the service's own result (or the record it names), never from the request body.
 * A replay the service reports (replayed: true) moved nothing.
 */
export const MONEY_OF: Record<MoneyKind, (db: Db, r: Result) => Promise<number>> = {
  async transfer(db, r) {
    const id = oid(r?.id);
    if (r?.replayed === true || !id) return 0;
    return num(
      (await walletTransfers(db).findOne({ _id: id }, { projection: { amountPaise: 1 } }))?.amountPaise,
    );
  },
  recharge: async (_db, r) => (r?.replayed === true ? 0 : num(r?.amountPaise)),
  refund: async (_db, r) => num(r?.amountPaise),
  cash: async (_db, r) => num(r?.amountPaise),
  topup_approve: async (_db, r) => num(r?.approvedPaise),
  async credit_note(db, r) {
    const id = oid((r?.creditNote as Result)?.id);
    if (!id) return 0;
    const cn = await db
      .collection<CreditNoteDoc>('credit_notes')
      .findOne({ _id: id }, { projection: { totalPaise: 1 } });
    return num(cn?.totalPaise);
  },
};

/**
 * Money velocity cap for app keys (Endpoint integration.money): before the call, refused once the key moved its cap
 * this hour (IntegrationAuth.moneyBefore); after it succeeded, its amount counts. Panel sign-ins are not counted.
 * Runs inside IdempotencyInterceptor, so a replayed answer is not counted twice.
 */
@Injectable()
export class MoneyCapInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(IntegrationAuth) private readonly auth: IntegrationAuth,
  ) {}

  intercept(ec: ExecutionContext, next: CallHandler): Observable<unknown> {
    const opts = this.reflector.get<EndpointOptions | undefined>(ENDPOINT, ec.getHandler());
    const kind = opts?.integration?.money;
    const req = ec.switchToHttp().getRequest<FastifyRequest>();
    const ctx = req.ctx;
    if (!kind || !ctx?.integration) return next.handle();
    // A bulk renewal states its total up front (the service refuses it unless it equals the real total).
    const ahead = num((req.body as Result)?.previewTotalPaise);
    return from(this.auth.moneyBefore(ctx, req, opts.integration!.scope, ahead)).pipe(
      mergeMap(() => next.handle()),
      mergeMap(async (body: unknown) => {
        await this.auth.moneyAfter(ctx, await MONEY_OF[kind](this.mongo.db, body as Result));
        return body;
      }),
    );
  }
}
