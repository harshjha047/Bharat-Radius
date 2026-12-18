import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc } from '@isp/db-mongo';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { Files } from '../src/storage/storage.js';
import { HOST, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

// Own harness: the per-minute limit is raised so that only the hourly one can refuse.
let h: Harness;
let dir: string;
let tenant: ObjectId;
let sub: ObjectId;
const ACTOR = { 'x-actor-id': 'agent-7', 'x-actor-name': 'Ravi (support)' };

async function get(key: string | null, url: string, headers = {}) {
  const res = await h.app.inject({
    method: 'GET',
    url,
    remoteAddress: '198.51.100.9',
    headers: { host: HOST, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
  });
  const json = /^application\/json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.statusCode, headers: res.headers, body: json && res.body ? JSON.parse(res.body) : {} };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'isp-int-'));
  h = await startHarness({
    FILES_DIR: dir,
    INTEGRATION_SENSITIVE_PER_MIN: '1000',
    // 298 calls on one customer with one key: only the hourly sensitive limit is under test here.
    INTEGRATION_CUSTOMER_BURST: '1000',
    INTEGRATION_KEY_BURST: '1000',
  });
  tenant = await seedTenant(h.db, 'hourly');
  sub = await seedSubscriber(h, tenant, 'hourly-user');
  const docId = new ObjectId();
  const storageKey = `kyc/${tenant.toHexString()}/${sub.toHexString()}/${docId.toHexString()}.jpg`;
  await h.app.get(Files).put(storageKey, Buffer.from('fake-jpeg'));
  await h.db.collection('kyc_documents').insertOne({
    _id: docId,
    tenantId: tenant,
    subscriberId: sub,
    ancestors: [],
    kind: 'photo',
    storageKey,
    sha256: 'x',
    mimeType: 'image/jpeg',
    sizeBytes: 9,
    uploadedBy: 'test',
    uploadedVia: 'staff',
    createdAt: new Date(),
  });
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('password/KYC calls per key per hour (INTEGRATION_SENSITIVE_PER_HOUR, 300)', () => {
  it('refuses the 301st call in an hour (KYC file opens count), audits once; another key is unaffected', async () => {
    const mk = () =>
      createIntegrationClient(h.db, h.crypto, {
        tenantId: tenant,
        name: 'App',
        scopes: ['staff'],
        ipAllow: [],
      });
    const k = await mk();
    const other = await mk();
    const password = `/api/v1/integrations/customers/${sub}/password`;
    for (let i = 1; i <= 298; i++) expect((await get(k.key, password, ACTOR)).status, `call ${i}`).toBe(200);
    const kyc = await get(k.key, `/api/v1/integrations/customers/${sub}/kyc`, ACTOR); // 299
    expect(kyc.status).toBe(200);
    const url = new URL(kyc.body.documents[0].url);
    expect((await get(null, url.pathname + url.search)).status).toBe(200); // 300: a file open

    const over = await get(null, url.pathname + url.search); // 301
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(60);
    const again = await get(k.key, password, ACTOR); // 302
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(60);

    const limited = await h.db.collection<AuditLogDoc>('audit_logs').countDocuments({
      action: 'integration.sensitive_limited',
      'entity.id': k.client._id.toHexString(),
      'after.perHour': 300,
    });
    expect(limited).toBe(1);
    expect((await get(other.key, password, ACTOR)).status).toBe(200);
  }, 120_000);
});
