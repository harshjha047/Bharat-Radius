import { SetMetadata, applyDecorators, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import type { IntegrationScope } from '@isp/db-mongo';
import type { Permission } from '@isp/shared';
import type { AuthContext } from '../auth/context.js';

/**
 * public  — no session (login, refresh, health)
 * enroll  — session that still has to enrol 2FA may call it
 * session — full session (default)
 * portal  — signed-in customer (portal cookie); ctx.subscriberId is the customer
 * integration — one of the ISP's own apps (Samadhan, Drishyam) with its server key; ctx.integration is the app
 */
export type AuthMode = 'public' | 'enroll' | 'session' | 'portal' | 'integration';

export interface EndpointOptions {
  summary: string;
  tags: string[];
  auth?: AuthMode;
  /** A list = any one of them; the handler then checks what each allows. */
  permission?: Permission | readonly Permission[];
  /** Audit action (e.g. "subscriber.update"); required on every change and every secret reveal (unit-tested). */
  audit?: string;
  /**
   * Personal-data read log (DPDP): records who opened which customer's data, kept 3 years in `access_logs`.
   * Value = entity type; the id comes from the :id route param. For views, not changes (those use `audit`).
   */
  access?: 'subscriber' | 'nas';
  /** Super-admin only; anyone else gets 404 so tenant staff cannot even see the route's records exist. */
  platformOnly?: boolean;
  /**
   * auth: 'integration' only. scope: the key scope the route needs (`staff` keys also hold `customer`).
   * actor: the app must name its signed-in user (X-Actor-Id / X-Actor-Name) for the audit log.
   * perMinute / perSecond: this route's own limit per key (429 + Retry-After), on top of the key-wide one.
   * bulk: calls count toward the key's customer-search alert window (password/KYC calls have their own).
   * reseller: a reseller app route (X-Reseller-Id; 'write' requires it for staff keys too).
   * sensitive: counted like password/KYC calls (sensitive limits and their bulk alert).
   */
  integration?: {
    scope: IntegrationScope;
    actor?: boolean;
    perMinute?: number;
    perSecond?: number;
    bulk?: boolean;
    reseller?: 'read' | 'write';
    sensitive?: boolean;
    /** Idempotency-Key required; the answer is kept and replayed (IdempotencyInterceptor). */
    idempotent?: boolean;
    /** Counted toward the key's high-impact alert (INTEGRATION_HIGH_IMPACT_MAX in 10 minutes). */
    highImpact?: boolean;
    /** Moves money: counted against the key's money cap per hour, the amount read from the result. */
    money?: MoneyKind;
  };
  /** Origin + CSRF checks for unsafe methods. Off only for server-to-server routes (webhooks). */
  csrf?: boolean;
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
  response?: ZodType;
}

/** Which service result a money route returns, so its amount can be read (integrations/money-cap.ts). */
export type MoneyKind = 'transfer' | 'recharge' | 'refund' | 'cash' | 'credit_note' | 'topup_approve';

/** The permissions a route accepts (any one is enough); [] = none needed. */
export const permissionsOf = (o: Pick<EndpointOptions, 'permission'>): readonly Permission[] =>
  o.permission === undefined ? [] : typeof o.permission === 'string' ? [o.permission] : o.permission;

export const ENDPOINT = 'isp:endpoint';

export interface RegisteredEndpoint {
  controller: object;
  handler: object;
  opts: EndpointOptions;
}

/** Every @Endpoint in the process, for the OpenAPI document and the cross-tenant test harness. */
export const ENDPOINTS: RegisteredEndpoint[] = [];

export function Endpoint(opts: EndpointOptions): MethodDecorator {
  const meta = SetMetadata(ENDPOINT, opts);
  return applyDecorators((target: object, key: string | symbol, desc: PropertyDescriptor) => {
    ENDPOINTS.push({ controller: target.constructor, handler: desc.value as object, opts });
    meta(target, key, desc);
  });
}

declare module 'fastify' {
  interface FastifyRequest {
    ctx?: AuthContext;
  }
}

/** The authenticated caller; only on routes that are not `auth: 'public'`. */
export const Ctx = createParamDecorator((_: unknown, ec: ExecutionContext): AuthContext => {
  const ctx = ec.switchToHttp().getRequest<FastifyRequest>().ctx;
  if (!ctx) throw new Error('Ctx used on a route without authentication');
  return ctx;
});
