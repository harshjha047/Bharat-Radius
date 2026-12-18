import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS, integrationClients } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { HOST, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

// PR 156 Phase A: in-memory limits on the integration hot path (key, route, customer), metrics, migration 029.
let h: Harness;
let alpha: ObjectId;
let subA: ObjectId;
const base = '/api/v1/integrations/customers';

async function call(key: string, url: string) {
  const res = await h.app.inject({
    method: 'GET',
    url,
    headers: { host: HOST, authorization: `Bearer ${key}` },
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, headers: res.headers, body: json && res.body ? JSON.parse(res.body) : {} };
}

const mk = async (rateLimit?: { perSecond: number; burst: number }) =>
  createIntegrationClient(h.db, h.crypto, {
    tenantId: alpha,
    name: 'Limiter app',
    scopes: ['staff'],
    ipAllow: [],
    ...(rateLimit ? { rateLimit } : {}),
  });

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'limitalpha');
  subA = await seedSubscriber(h, alpha, 'limit-user');
});
afterAll(async () => {
  await h?.close();
});

describe('integration limiter', () => {
  it('customer reads write no rate-limit counter', async () => {
    const k = await mk();
    // The first call from a new address records it (new-address audit cap): once per address, not per call.
    expect((await call(k.key, `${base}/${subA}`)).status).toBe(200);
    const before = await h.db.collection('rate_limits').countDocuments({});
    for (let i = 0; i < 10; i++) expect((await call(k.key, `${base}/${subA}`)).status).toBe(200);
    expect(await h.db.collection('rate_limits').countDocuments({})).toBe(before);
  });

  it('per customer and route: unknown ids answer 404 but still count, then 429 CUSTOMER_RATE_LIMITED', async () => {
    const k = await mk();
    const ghost = new ObjectId().toHexString();
    // At once, so the 10/s refill cannot keep up however slow the machine is: the burst (20) answers 404, the rest 429.
    const all = await Promise.all(Array.from({ length: 30 }, () => call(k.key, `${base}/${ghost}/sessions`)));
    const codes = all.map((x) => x.status);
    expect(codes.filter((c) => c === 404).length).toBeGreaterThanOrEqual(20);
    expect(new Set(codes)).toEqual(new Set([404, 429]));
    const r = all.find((x) => x.status === 429)!;
    expect(r.body.error.code).toBe('CUSTOMER_RATE_LIMITED');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    // Another route of the same customer, and another customer, still pass.
    expect((await call(k.key, `${base}/${ghost}/usage`)).status).toBe(404);
    expect((await call(k.key, `${base}/${subA}/sessions`)).status).toBe(200);
  });

  it("a key's own rateLimit: 429 TOO_MANY_ATTEMPTS in the standard envelope", async () => {
    const k = await mk({ perSecond: 1, burst: 2 });
    expect((await call(k.key, `${base}/${subA}`)).status).toBe(200);
    expect((await call(k.key, `${base}/${subA}`)).status).toBe(200);
    const r = await call(k.key, `${base}/${subA}`);
    expect(r.status).toBe(429);
    expect(r.body.error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', details: { retryAfterSecs: 1 } });
  });

  it('GET /metrics counts 429s by scope and reason, with no key or customer in the labels', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/metrics', headers: { host: HOST } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(
      /isp_integration_rate_limited_total\{scope="customer",reason="customer"\} [1-9]/,
    );
    expect(res.body).toMatch(/isp_integration_rate_limited_total\{scope="customer",reason="key"\} [1-9]/);
    expect(res.body).not.toMatch(/[0-9a-f]{24}/);
    // Not under /api: the proxy only forwards /api/*.
    for (const url of ['/api/metrics', '/api/v1/metrics'])
      expect((await h.app.inject({ method: 'GET', url, headers: { host: HOST } })).statusCode).toBe(404);
  });
});

describe('migration 029', () => {
  it('runs twice cleanly; keys may hold a rateLimit, a bad one is refused', async () => {
    const m = MIGRATIONS.find((x) => x.id === '029_integration_rate_limit')!;
    await m.up(h.db);
    await m.up(h.db);
    const k = await mk({ perSecond: 5000, burst: 10000 });
    expect((await integrationClients(h.db).findOne({ _id: k.client._id }))?.rateLimit).toEqual({
      perSecond: 5000,
      burst: 10000,
    });
    await expect(
      integrationClients(h.db).updateOne(
        { _id: k.client._id },
        { $set: { rateLimit: { perSecond: 0, burst: 1 } } },
      ),
    ).rejects.toThrow(/validation/i);
    await expect(
      integrationClients(h.db).updateOne(
        { _id: k.client._id },
        { $set: { 'alerts.bulk_search': 'x' as never } },
      ),
    ).rejects.toThrow(/validation/i);
  });
});
