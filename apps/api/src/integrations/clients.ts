import { randomBytes } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import {
  INTEGRATION_EVENT_TYPES,
  INTEGRATION_SCOPES,
  hashIntegrationSecret,
  integrationClients,
  type AuditLogDoc,
  type IntegrationClientDoc,
  type IntegrationEventType,
  type IntegrationScope,
  type TenantDoc,
} from '@isp/db-mongo';
import type { FieldCrypto } from '@isp/shared';
import { allowList } from './integration-auth.js';

/** Server command line only: integration keys are created by whoever runs the platform, never from the panel. */
const ACTOR = { id: 'cli', type: 'system', name: 'server command line' };

export const webhookAad = (clientId: ObjectId) => `integration.webhook:${clientId.toHexString()}`;

function newKey() {
  const keyId = randomBytes(8).toString('hex');
  const part = randomBytes(32).toString('base64url');
  return { keyId, keyHash: hashIntegrationSecret(part), key: `brk_${keyId}_${part}` };
}

/** https only, except loopback (local testing). */
export function checkWebhookUrl(raw: string): string {
  const u = new URL(raw);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
    throw new Error('webhook URL must be https://');
  if (u.username || u.password) throw new Error('webhook URL must not carry credentials');
  return u.toString();
}

export function parseScopes(raw: string): IntegrationScope[] {
  const s = [...new Set(raw.split(',').map((x) => x.trim()))];
  for (const x of s)
    if (!(INTEGRATION_SCOPES as readonly string[]).includes(x))
      throw new Error(`scope must be one of: ${INTEGRATION_SCOPES.join(', ')}`);
  return s as IntegrationScope[];
}

/** INTEGRATION_IP_ALLOW_ENFORCED as the API reads it (config.ts `bool`): off unless "true" or "1". */
export const ipAllowEnforced = (v = process.env.INTEGRATION_IP_ALLOW_ENFORCED) => v === 'true' || v === '1';
export const IP_IGNORED_NOTE = '--ip: ignored while INTEGRATION_IP_ALLOW_ENFORCED is false';

/** Printed for every new key. */
export const ANY_ADDRESS_WARNING =
  'This key works from any address, including password reveal and KYC: keep it secret, rotate it if exposed.';

/** Optional lock: empty (no --ip) = any address. */
export function parseIpAllow(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  allowList(list);
  return list;
}

/** --expires: an ISO date or date-time in the future. */
/** --rps and --burst: both or neither, whole numbers of at least 1. */
export function parseRateLimit(
  rps?: string,
  burst?: string,
): { perSecond: number; burst: number } | undefined {
  if (rps === undefined && burst === undefined) return undefined;
  const n = (x: string | undefined) => (x !== undefined && /^[1-9]\d{0,6}$/.test(x) ? Number(x) : NaN);
  const r = { perSecond: n(rps), burst: n(burst) };
  if (Number.isNaN(r.perSecond) || Number.isNaN(r.burst))
    throw new Error('give --rps and --burst together, each a whole number from 1');
  return r;
}

export function parseExpiry(raw: string, now = new Date()): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime()))
    throw new Error('--expires must be a date, e.g. 2027-06-30 or 2027-06-30T18:00:00+05:30');
  if (d <= now) throw new Error('--expires must be in the future');
  return d;
}

async function audit(db: Db, c: IntegrationClientDoc, action: string, after: Record<string, unknown>) {
  await db.collection<AuditLogDoc>('audit_logs').insertOne({
    _id: new ObjectId(),
    tenantId: c.tenantId,
    actor: ACTOR,
    action,
    entity: { type: 'integration', id: c._id.toHexString() },
    after,
    createdAt: new Date(),
  });
}

export async function createIntegrationClient(
  db: Db,
  crypto: FieldCrypto,
  input: {
    tenantId: ObjectId;
    name: string;
    scopes: IntegrationScope[];
    ipAllow: string[];
    expiresAt?: Date;
    rateLimit?: { perSecond: number; burst: number };
    webhookUrl?: string;
  },
): Promise<{ client: IntegrationClientDoc; key: string; webhookSecret: string | null }> {
  const now = new Date();
  const _id = new ObjectId();
  const k = newKey();
  const webhookSecret = input.webhookUrl ? `whsec_${randomBytes(32).toString('base64url')}` : null;
  const client: IntegrationClientDoc = {
    _id,
    tenantId: input.tenantId,
    name: input.name,
    keyId: k.keyId,
    keyHash: k.keyHash,
    scopes: input.scopes,
    ipAllow: input.ipAllow,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(input.rateLimit ? { rateLimit: input.rateLimit } : {}),
    ...(input.webhookUrl && webhookSecret
      ? {
          webhook: {
            url: checkWebhookUrl(input.webhookUrl),
            secret: crypto.encrypt(webhookSecret, webhookAad(_id)),
            // Start from now: a new app does not get the week of history at once (it can replay it).
            cursor: ObjectId.createFromTime(Math.floor(now.getTime() / 1000)),
          },
        }
      : {}),
    status: 'active',
    createdAt: now,
    updatedAt: now,
    createdBy: 'cli',
    updatedBy: 'cli',
  };
  await integrationClients(db).insertOne(client);
  await audit(db, client, 'integration.create', {
    name: client.name,
    scopes: client.scopes,
    ipAllow: client.ipAllow,
    expiresAt: client.expiresAt?.toISOString() ?? null,
    webhook: client.webhook?.url ?? null,
  });
  return { client, key: k.key, webhookSecret };
}

async function load(db: Db, id: string) {
  if (!ObjectId.isValid(id)) throw new Error('--id must be an integration id');
  const c = await integrationClients(db).findOne({ _id: new ObjectId(id) });
  if (!c) throw new Error('integration not found');
  return c;
}

/** New key at once; the old one stops working within 30 s (API key cache). */
export async function rotateIntegrationKey(db: Db, id: string): Promise<string> {
  const c = await load(db, id);
  const k = newKey();
  await integrationClients(db).updateOne(
    { _id: c._id },
    { $set: { keyId: k.keyId, keyHash: k.keyHash, updatedAt: new Date(), updatedBy: 'cli' } },
  );
  await audit(db, c, 'integration.rotate_key', { keyId: k.keyId });
  return k.key;
}

/** --types for a webhook: event types (comma-separated) or `all`; null = all. */
export function parseEventTypes(raw: string): IntegrationEventType[] | null {
  if (raw.trim() === 'all') return null;
  const t = [...new Set(raw.split(',').map((x) => x.trim()))];
  for (const x of t)
    if (!(INTEGRATION_EVENT_TYPES as readonly string[]).includes(x))
      throw new Error(`event type must be one of: ${INTEGRATION_EVENT_TYPES.join(', ')} (or all)`);
  return t as IntegrationEventType[];
}

/** Which event types the key's webhook gets (null = all). The replay feed always has all. Audited. */
export async function setWebhookTypes(db: Db, id: string, types: IntegrationEventType[] | null) {
  const c = await load(db, id);
  if (!c.webhook) throw new Error('this key has no webhook');
  const set = { updatedAt: new Date(), updatedBy: 'cli' };
  await integrationClients(db).updateOne(
    { _id: c._id },
    types ? { $set: { ...set, 'webhook.types': types } } : { $set: set, $unset: { 'webhook.types': '' } },
  );
  await audit(db, c, 'integration.webhook_types', { types });
}

export async function setIntegrationWebhook(
  db: Db,
  crypto: FieldCrypto,
  id: string,
  url: string | null,
): Promise<string | null> {
  const c = await load(db, id);
  const now = new Date();
  if (url === null) {
    await integrationClients(db).updateOne(
      { _id: c._id },
      { $unset: { webhook: '' }, $set: { updatedAt: now, updatedBy: 'cli' } },
    );
    await audit(db, c, 'integration.webhook_remove', {});
    return null;
  }
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  await integrationClients(db).updateOne(
    { _id: c._id },
    {
      $set: {
        webhook: {
          url: checkWebhookUrl(url),
          secret: crypto.encrypt(secret, webhookAad(c._id)),
          cursor: c.webhook?.cursor ?? ObjectId.createFromTime(Math.floor(now.getTime() / 1000)),
        },
        updatedAt: now,
        updatedBy: 'cli',
      },
    },
  );
  await audit(db, c, 'integration.webhook_set', { url });
  return secret;
}

export async function setIntegrationStatus(db: Db, id: string, status: 'active' | 'disabled') {
  const c = await load(db, id);
  await integrationClients(db).updateOne(
    { _id: c._id },
    { $set: { status, updatedAt: new Date(), updatedBy: 'cli' } },
  );
  await audit(db, c, status === 'active' ? 'integration.enable' : 'integration.disable', {});
}

/** --money-cap-paise: a whole number of paise from 1, or `default` (null). */
export function parseMoneyCap(raw: string): number | null {
  if (raw.trim() === 'default') return null;
  if (!/^[1-9]\d{0,12}$/.test(raw.trim()))
    throw new Error('--money-cap-paise must be whole paise from 1, or default');
  return Number(raw.trim());
}

/** The key's money per hour (paise); null = INTEGRATION_MONEY_CAP_PAISE_PER_HOUR. Applies within 30 s. Audited. */
export async function setMoneyCap(db: Db, id: string, paise: number | null) {
  const c = await load(db, id);
  const set = { updatedAt: new Date(), updatedBy: 'cli' };
  await integrationClients(db).updateOne(
    { _id: c._id },
    paise
      ? { $set: { ...set, moneyCapPaisePerHour: paise } }
      : { $set: set, $unset: { moneyCapPaisePerHour: '' } },
  );
  await audit(db, c, 'integration.money_cap', { moneyCapPaisePerHour: paise });
}

/** The key's own rate limit; null = back to INTEGRATION_KEY_RPS / _BURST. Applies within 30 s (key cache). */
export async function setIntegrationRateLimit(
  db: Db,
  id: string,
  rateLimit: { perSecond: number; burst: number } | null,
) {
  const c = await load(db, id);
  const set = { updatedAt: new Date(), updatedBy: 'cli' };
  await integrationClients(db).updateOne(
    { _id: c._id },
    rateLimit ? { $set: { ...set, rateLimit } } : { $set: set, $unset: { rateLimit: '' } },
  );
  await audit(db, c, 'integration.rate_limit', { rateLimit });
}

/**
 * Reseller app API switches (default on): router secrets, KYC files. Read per call, so they apply at once. Audited.
 */
export async function setIntegrationSetting(
  db: Db,
  tenantId: ObjectId,
  name: 'resellerNasSecret' | 'resellerKycFiles',
  on: boolean,
) {
  const now = new Date();
  await db
    .collection<TenantDoc>('tenants')
    .updateOne(
      { _id: tenantId },
      { $set: { [`integration.${name}`]: on, updatedAt: now, updatedBy: 'cli' } },
    );
  await db.collection<AuditLogDoc>('audit_logs').insertOne({
    _id: new ObjectId(),
    tenantId,
    actor: ACTOR,
    action: 'integration.setting',
    entity: { type: 'tenant', id: tenantId.toHexString() },
    after: { [name]: on },
    createdAt: now,
  });
}

export async function listIntegrationClients(db: Db, tenantId?: ObjectId) {
  return integrationClients(db)
    .find(tenantId ? { tenantId } : {}, {
      sort: { createdAt: 1 },
      projection: { keyHash: 0, 'webhook.secret': 0, seen: 0 },
    })
    .toArray();
}
