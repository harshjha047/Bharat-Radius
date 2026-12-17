import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditLogDoc } from '@isp/db-mongo';
import { CONFIG, type Config } from '../src/config.js';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { HOST, seedSubscriber, seedTenant, startHarness, type Harness } from './harness.js';

// Default config: INTEGRATION_IP_ALLOW_ENFORCED unset (false), so no key is IP-locked, whatever ipAllow it holds.
let h: Harness;
let alpha: ObjectId;
let bravo: ObjectId;
let subA: ObjectId;
const ACTOR = { 'x-actor-id': 'agent-7', 'x-actor-name': 'Ravi (support)' };
// Documentation ranges (RFC 5737): the key is "locked" to one, called from another.
const LISTED = ['203.0.113.0/24'];
const FAR = '198.51.100.9';

async function get(key: string, path: string, headers = {}, remoteAddress = FAR) {
  const res = await h.app.inject({
    method: 'GET',
    url: `/api/v1/integrations/${path}`,
    remoteAddress,
    headers: { host: HOST, authorization: `Bearer ${key}`, ...headers },
  });
  return res.statusCode;
}
const mk = (tenantId: ObjectId, scopes: ('staff' | 'customer')[]) =>
  createIntegrationClient(h.db, h.crypto, { tenantId, name: 'Listed app', scopes, ipAllow: LISTED });

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'alpha');
  bravo = await seedTenant(h.db, 'bravo');
  subA = await seedSubscriber(h, alpha, 'alpha-user');
});
afterAll(async () => {
  await h?.close();
});

describe('INTEGRATION_IP_ALLOW_ENFORCED=false (default): ipAllow is ignored for every key', () => {
  it('is off by default', () => {
    expect(h.app.get<Config>(CONFIG).INTEGRATION_IP_ALLOW_ENFORCED).toBe(false);
  });

  it('a staff key with listed addresses works from an unlisted one, on normal and on password/KYC routes', async () => {
    const k = await mk(alpha, ['staff']);
    expect(k.client.ipAllow).toEqual(LISTED);
    for (const path of [`customers/${subA}`, `customers/${subA}/password`, `customers/${subA}/kyc`])
      expect(await get(k.key, path, ACTOR), path).toBe(200);
    // The reveal is still audited with the caller's address.
    const a = await h.db.collection<AuditLogDoc>('audit_logs').findOne({
      action: 'subscriber.password_reveal',
      'actor.id': `${k.client._id.toHexString()}:agent-7`,
    });
    expect(a).toMatchObject({ entity: { id: subA.toHexString() }, ip: FAR });
  });

  it('a customer key still gets 403 on password and KYC', async () => {
    const k = await mk(alpha, ['customer']);
    for (const path of [`customers/${subA}/password`, `customers/${subA}/kyc`])
      expect(await get(k.key, path, ACTOR), path).toBe(403);
    expect(await get(k.key, `customers/${subA}`)).toBe(200);
  });

  it('another ISP’s key still gets 404 for this ISP’s records', async () => {
    const k = await mk(bravo, ['staff']);
    for (const path of [`customers/${subA}`, `customers/${subA}/password`, `customers/${subA}/kyc`])
      expect(await get(k.key, path, ACTOR), path).toBe(404);
  });

  it('a bad key is still refused before anything else', async () => {
    const k = await mk(alpha, ['staff']);
    expect(await get(`${k.key.slice(0, -4)}AAAA`, `customers/${subA}`)).toBe(401);
  });

  it('the first-seen address is still audited and alerted', async () => {
    const k = await mk(alpha, ['customer']);
    const id = k.client._id.toHexString();
    expect(await get(k.key, `customers/${subA}`)).toBe(200);
    expect(await get(k.key, `customers/${subA}`)).toBe(200);
    const audits = h.db.collection<AuditLogDoc>('audit_logs');
    expect(await audits.countDocuments({ action: 'integration.new_address', 'entity.id': id })).toBe(1);
    expect(
      await audits.countDocuments({
        action: 'integration.alert',
        'entity.id': id,
        'after.kind': 'new_address',
      }),
    ).toBe(1);
  });
});
