import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { hashIntegrationSecret, type IntegrationClientDoc, type MongoHandle } from '@isp/db-mongo';
import type { FastifyRequest } from 'fastify';
import type { AuditService } from '../audit/audit.js';
import type { RateLimiter } from '../auth/rate-limit.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { EndpointOptions } from '../http/endpoint.js';
import { renderMetrics } from '../metrics.js';
import { IntegrationAuth } from './integration-auth.js';

const SECRET = 'S'.repeat(43);
const IP = '203.0.113.5';
const CUSTOMER_ROUTE = '/api/v1/integrations/customers/:id/sessions';

const config = {
  INTEGRATION_KEY_RPS: 100,
  INTEGRATION_KEY_BURST: 200,
  INTEGRATION_CUSTOMER_RPS: 10,
  INTEGRATION_CUSTOMER_BURST: 20,
  INTEGRATION_LIMITER_MAX_ENTRIES: 100_000,
  INTEGRATION_SENSITIVE_PER_MIN: 30,
  INTEGRATION_SENSITIVE_PER_HOUR: 300,
  INTEGRATION_IP_ALLOW_ENFORCED: false,
} as unknown as Config;

function keyDoc(o: Partial<IntegrationClientDoc> = {}): IntegrationClientDoc {
  const now = new Date();
  return {
    _id: new ObjectId(),
    tenantId: new ObjectId(),
    name: 'Test app',
    keyId: '0123456789abcdef',
    keyHash: hashIntegrationSecret(SECRET),
    scopes: ['staff', 'ops'],
    ipAllow: [],
    // Address already known and touched just now: no lastUsedAt write either.
    seen: [{ ip: IP, firstAt: now, lastAt: now }],
    status: 'active',
    createdAt: now,
    updatedAt: now,
    createdBy: 'cli',
    updatedBy: 'cli',
    ...o,
  };
}

function setup(docs: IntegrationClientDoc[]) {
  const col = {
    findOne: vi.fn(async (q: { keyId: string }) => docs.find((d) => d.keyId === q.keyId) ?? null),
    updateOne: vi.fn(async () => ({ modifiedCount: 0 })),
    findOneAndUpdate: vi.fn(),
    insertOne: vi.fn(),
  };
  const mongo = { db: { collection: () => col } } as unknown as MongoHandle;
  const limiter = { hit: vi.fn(async () => ({ count: 1, retryAfterSecs: 60 })) };
  const audit = { record: vi.fn() };
  const auth = new IntegrationAuth(
    mongo,
    config,
    limiter as unknown as RateLimiter,
    audit as unknown as AuditService,
  );
  return { auth, col, limiter, audit };
}

function req(
  doc: IntegrationClientDoc,
  url: string,
  o: { id?: string; method?: string; actor?: string } = {},
): FastifyRequest {
  return {
    headers: {
      authorization: `Bearer brk_${doc.keyId}_${SECRET}`,
      ...(o.actor ? { 'x-actor-id': o.actor, 'x-actor-name': 'Agent' } : {}),
    },
    ip: IP,
    method: o.method ?? 'GET',
    url,
    routeOptions: { url },
    params: o.id ? { id: o.id } : {},
    log: { warn: vi.fn() },
  } as unknown as FastifyRequest;
}

type Opts = Pick<EndpointOptions, 'integration' | 'permission'>;
const customerRead: Opts = { integration: { scope: 'customer' }, permission: 'sessions.read' };

async function refused(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
}

describe('integration limiter (in memory)', () => {
  // Frozen clock: no refill between calls, so counts are exact however slow the machine is.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('no database write on the hot path: key, route and customer limits touch no counter', async () => {
    const doc = keyDoc();
    const { auth, col, limiter } = setup([doc]);
    const id = new ObjectId().toHexString();
    for (let i = 0; i < 20; i++) await auth.authenticate(req(doc, CUSTOMER_ROUTE, { id }), customerRead);
    for (let i = 0; i < 20; i++)
      await auth.authenticate(
        req(doc, '/api/v1/integrations/customers/:id/kick', { id, method: 'POST', actor: 'a1' }),
        {
          integration: { scope: 'ops', actor: true, perMinute: 30 },
          permission: 'subscribers.kick',
        },
      );
    expect(limiter.hit).not.toHaveBeenCalled();
    expect(col.updateOne).not.toHaveBeenCalled();
    expect(col.findOneAndUpdate).not.toHaveBeenCalled();
    expect(col.insertOne).not.toHaveBeenCalled();
    expect(col.findOne).toHaveBeenCalledTimes(1); // the key itself, cached 30 s
  });

  it("per key: the key's own rateLimit, else the default; 429 TOO_MANY_ATTEMPTS + Retry-After, counted by scope", async () => {
    const doc = keyDoc({ rateLimit: { perSecond: 1, burst: 3 } });
    const { auth } = setup([doc]);
    const url = '/api/v1/integrations/snapshot';
    for (let i = 0; i < 3; i++) await auth.authenticate(req(doc, url), customerRead);
    const e = await refused(auth.authenticate(req(doc, url), customerRead));
    expect(e).toMatchObject({ status: 429, code: 'TOO_MANY_ATTEMPTS', details: { retryAfterSecs: 1 } });
    expect(e.headers).toEqual({ 'retry-after': '1' });
    expect(renderMetrics()).toMatch(
      /isp_integration_rate_limited_total\{scope="customer",reason="key"\} [1-9]/,
    );
    expect(renderMetrics()).not.toContain(doc._id.toHexString());
  });

  it('per customer and route: 20 at once, then 429 CUSTOMER_RATE_LIMITED; other routes and customers unaffected', async () => {
    const doc = keyDoc();
    const { auth } = setup([doc]);
    const id = new ObjectId().toHexString();
    for (let i = 0; i < 20; i++) await auth.authenticate(req(doc, CUSTOMER_ROUTE, { id }), customerRead);
    const e = await refused(auth.authenticate(req(doc, CUSTOMER_ROUTE, { id }), customerRead));
    expect(e).toMatchObject({ status: 429, code: 'CUSTOMER_RATE_LIMITED' });
    expect(Number(e.headers!['retry-after'])).toBeGreaterThan(0);
    await auth.authenticate(req(doc, '/api/v1/integrations/customers/:id/usage', { id }), customerRead);
    await auth.authenticate(req(doc, CUSTOMER_ROUTE, { id: new ObjectId().toHexString() }), customerRead);
    expect(renderMetrics()).toMatch(/scope="customer",reason="customer"\} [1-9]/);
  });

  it('the customer is the path id only: X-Actor-Id does not reset it, and any 24-hex id counts before lookup', async () => {
    const doc = keyDoc();
    const { auth } = setup([doc]);
    const unknown = new ObjectId().toHexString(); // no such customer: the handler would answer 404
    for (let i = 0; i < 20; i++)
      await auth.authenticate(req(doc, CUSTOMER_ROUTE, { id: unknown, actor: `agent-${i}` }), customerRead);
    const e = await refused(
      auth.authenticate(req(doc, CUSTOMER_ROUTE, { id: unknown, actor: 'fresh' }), customerRead),
    );
    expect(e.code).toBe('CUSTOMER_RATE_LIMITED');
  });

  it('a non-hex id is never a bucket key (the route answers 400)', async () => {
    const doc = keyDoc();
    const { auth } = setup([doc]);
    for (let i = 0; i < 30; i++)
      await auth.authenticate(req(doc, CUSTOMER_ROUTE, { id: `junk-${i}` }), customerRead);
    expect(auth.buckets.customer.size).toBe(0);
  });

  it("another ISP's key cannot use up this ISP's customer budget", async () => {
    const mine = keyDoc();
    const other = keyDoc({ keyId: 'fedcba9876543210' });
    const { auth } = setup([mine, other]);
    const id = new ObjectId().toHexString();
    for (let i = 0; i < 25; i++)
      await auth.authenticate(req(other, CUSTOMER_ROUTE, { id }), customerRead).catch(() => 0);
    await auth.authenticate(req(mine, CUSTOMER_ROUTE, { id }), customerRead);
  });

  it('verify: 60 a second per key (route layer), no customer layer', async () => {
    const doc = keyDoc();
    const { auth } = setup([doc]);
    const url = '/api/v1/integrations/customers/verify';
    const o: Opts = { integration: { scope: 'customer', perSecond: 60 }, permission: 'subscribers.read' };
    for (let i = 0; i < 60; i++) await auth.authenticate(req(doc, url, { method: 'POST' }), o);
    const e = await refused(auth.authenticate(req(doc, url, { method: 'POST' }), o));
    expect(e).toMatchObject({ status: 429, code: 'TOO_MANY_ATTEMPTS' });
    expect(auth.buckets.customer.size).toBe(0);
  });

  it('per-route limits are per route and per key', async () => {
    const doc = keyDoc();
    const { auth } = setup([doc]);
    const id = new ObjectId().toHexString();
    const act = (path: string, sub = id) =>
      auth.authenticate(
        req(doc, `/api/v1/integrations/customers/:id/${path}`, { id: sub, method: 'POST', actor: 'a' }),
        {
          integration: { scope: 'ops', actor: true, perMinute: 30 },
          permission: 'subscribers.kick',
        },
      );
    // 30 kicks over 30 customers (the customer layer stays out of it).
    for (let i = 0; i < 30; i++) await act('kick', new ObjectId().toHexString());
    expect((await refused(act('kick'))).code).toBe('TOO_MANY_ATTEMPTS');
    await act('mac-reset');
  });

  it('bulk windows are split: search and sensitive calls use separate counters', async () => {
    const doc = keyDoc();
    const { auth, limiter } = setup([doc]);
    const id = doc._id.toHexString();
    await auth.authenticate(req(doc, '/api/v1/integrations/customers'), {
      integration: { scope: 'staff', perMinute: 30, bulk: true },
      permission: 'subscribers.read',
    });
    expect(limiter.hit.mock.calls.map((c) => (c as unknown[])[0])).toEqual([`integration:bulk-search:${id}`]);
    limiter.hit.mockClear();
    await auth.authenticate(
      req(doc, '/api/v1/integrations/customers/:id/password', {
        id: new ObjectId().toHexString(),
        actor: 'a',
      }),
      {
        integration: { scope: 'staff', actor: true },
        permission: 'subscribers.password.reveal',
      },
    );
    expect(limiter.hit.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      `integration:bulk:${id}`,
      `integration:sensitive-hour:${id}`,
      `integration:sensitive:${id}`,
    ]);
  });
});
