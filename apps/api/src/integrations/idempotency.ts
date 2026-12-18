import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { catchError, from, mergeMap, of, type Observable } from 'rxjs';
import { integrationIdempotency, type MongoHandle } from '@isp/db-mongo';
import { AppError } from '../errors.js';
import { ENDPOINT, type EndpointOptions } from '../http/endpoint.js';
import { MONGO } from '../infra/infra.module.js';

export const IDEMPOTENCY_HEADER = 'idempotency-key';
/** Same format as the panel's money routes (billing/common.ts). */
const KEY = /^[A-Za-z0-9_.:-]{8,100}$/;
/** Kept this long (≥ 24 h): a retry within it gets the first answer. */
export const IDEMPOTENCY_TTL_MS = 48 * 3600_000;
/** A record still pending after this is treated as abandoned (process died); the services' own key still holds. */
const PENDING_STALE_MS = 60_000;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * App-key money and payment-link POSTs (Endpoint integration.idempotent): Idempotency-Key required. The first call
 * runs and its answer is kept 48 h; the same key with the same request replays it (no second effect, header
 * Idempotent-Replayed: true); the same key with a different request is 422; a call while the first still runs is
 * 409. Errors are not kept (a retry runs again; the panel services' own idempotency still stops a second money
 * movement). Registered first, so a replay skips validation, audit and the handler.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(MONGO) private readonly mongo: MongoHandle,
  ) {}

  intercept(ec: ExecutionContext, next: CallHandler): Observable<unknown> {
    const opts = this.reflector.get<EndpointOptions | undefined>(ENDPOINT, ec.getHandler());
    if (!opts?.integration?.idempotent) return next.handle();
    const req = ec.switchToHttp().getRequest<FastifyRequest>();
    const reply = ec.switchToHttp().getResponse<FastifyReply>();
    const ctx = req.ctx!;
    const key = req.headers[IDEMPOTENCY_HEADER];
    if (typeof key !== 'string' || !KEY.test(key))
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'Send an Idempotency-Key header (8–100 letters, digits, . _ : -)',
      );
    const clientId = ctx.integration!.clientId;
    const route = `${req.method} ${req.routeOptions.url ?? req.url}`;
    const _id = sha(`${clientId.toHexString()}|${route}|${key}`);
    const hash = sha(
      JSON.stringify([
        req.params ?? null,
        req.query ?? null,
        Buffer.isBuffer(req.body) ? sha(req.body.toString('base64')) : (req.body ?? null),
        ctx.viewAs?.resellerId.toHexString() ?? null,
        ctx.integration!.actor?.id ?? null,
      ]),
    );
    const col = integrationIdempotency(this.mongo.db);

    const claim = async (): Promise<{ replay: unknown } | null> => {
      const now = new Date();
      try {
        await col.insertOne({
          _id,
          clientId,
          route,
          hash,
          state: 'pending',
          createdAt: now,
          expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
        });
        return null;
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
      }
      const prior = await col.findOne({ _id });
      if (!prior) return claim(); // expired between the two calls
      if (prior.hash !== hash)
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for a different request',
        );
      if (prior.state === 'done') return { replay: prior.body };
      const taken = await col.updateOne(
        { _id, state: 'pending', createdAt: { $lt: new Date(now.getTime() - PENDING_STALE_MS) } },
        { $set: { createdAt: now } },
      );
      if (taken.modifiedCount) return null;
      throw new AppError(409, 'CONFLICT', 'A request with this Idempotency-Key is still running', undefined, {
        'retry-after': '1',
      });
    };

    return from(claim()).pipe(
      mergeMap((c) => {
        if (c) {
          void reply.header('idempotent-replayed', 'true');
          return of(c.replay);
        }
        return next.handle().pipe(
          // Stored before the answer goes out, so an immediate retry replays instead of seeing "still running".
          mergeMap(async (body: unknown) => {
            await col.updateOne({ _id }, { $set: { state: 'done', body: body ?? null } });
            return body;
          }),
          catchError(async (err: unknown) => {
            await col.deleteOne({ _id, state: 'pending' }).catch(() => undefined);
            throw err;
          }),
        );
      }),
    );
  }
}
