import { timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  hashIntegrationSecret,
  integrationClients,
  parseIntegrationKey,
  type IntegrationClientDoc,
  type IntegrationScope,
  type MongoHandle,
} from '@isp/db-mongo';
import type { Permission } from '@isp/shared';
import type { AuthContext } from '../auth/context.js';
import { AppError, forbidden, unauthenticated } from '../errors.js';
import type { EndpointOptions } from '../http/endpoint.js';
import { MONGO } from '../infra/infra.module.js';

export const ACTOR_ID_HEADER = 'x-actor-id';
export const ACTOR_NAME_HEADER = 'x-actor-name';

/**
 * What a key may do inside its ISP. The integration routes check scope and actor themselves; these permissions
 * only let them reuse the staff services (subscriber reads, password reveal, KYC, sessions) unchanged.
 */
const PERMISSIONS: Record<IntegrationScope, readonly Permission[]> = {
  customer: ['subscribers.read', 'sessions.read', 'nas.read'],
  staff: [
    'subscribers.read',
    'sessions.read',
    'nas.read',
    'subscribers.password.reveal',
    'kyc.view',
    'billing.read',
    'resellers.read',
  ],
};

const CACHE_TTL_MS = 30_000;
const TOUCH_EVERY_MS = 60_000;
const ACTOR_ID = /^[\w.@:-]{1,64}$/;

interface Cached {
  at: number;
  doc: IntegrationClientDoc;
  allow: BlockList;
}

export const hasScope = (scopes: ReadonlySet<IntegrationScope>, need: IntegrationScope) =>
  scopes.has(need) || (need === 'customer' && scopes.has('staff'));

/** CIDR list ("203.0.113.7/32", "2001:db8::/48", or a bare address) → BlockList; throws on a bad entry. */
export function allowList(cidrs: readonly string[]): BlockList {
  const b = new BlockList();
  for (const raw of cidrs) {
    const [addr, bits] = raw.trim().split('/');
    const family = isIP(addr ?? '');
    if (!family) throw new Error(`not an IP address: ${raw}`);
    const type = family === 6 ? 'ipv6' : 'ipv4';
    const prefix = bits === undefined ? (family === 6 ? 128 : 32) : Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (family === 6 ? 128 : 32))
      throw new Error(`bad prefix length: ${raw}`);
    b.addSubnet(addr!, prefix, type);
  }
  return b;
}

function allowed(list: BlockList, ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const family = isIP(v4);
  return family !== 0 && list.check(v4, family === 6 ? 'ipv6' : 'ipv4');
}

const header = (req: FastifyRequest, name: string) => {
  const v = req.headers[name];
  return typeof v === 'string' ? v.trim() : undefined;
};

/** Bearer server keys for the ISP's own apps: hash check, IP allow-list, scope and actor rules. */
@Injectable()
export class IntegrationAuth {
  private readonly cache = new Map<string, Cached>();

  constructor(@Inject(MONGO) private readonly mongo: MongoHandle) {}

  private async client(keyId: string): Promise<Cached | null> {
    const hit = this.cache.get(keyId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit;
    const doc = await integrationClients(this.mongo.db).findOne({ keyId, status: 'active' });
    if (!doc) {
      this.cache.delete(keyId);
      return null;
    }
    const v = { at: Date.now(), doc, allow: allowList(doc.ipAllow) };
    this.cache.set(keyId, v);
    return v;
  }

  forget(): void {
    this.cache.clear();
  }

  async authenticate(req: FastifyRequest, opts: Pick<EndpointOptions, 'integration'>): Promise<AuthContext> {
    const auth = header(req, 'authorization');
    const key = auth?.startsWith('Bearer ') ? parseIntegrationKey(auth.slice(7).trim()) : null;
    if (!key) throw unauthenticated('Integration key required');
    const c = await this.client(key.keyId);
    const want = Buffer.from(c?.doc.keyHash ?? '0'.repeat(64), 'hex');
    const got = Buffer.from(hashIntegrationSecret(key.secret), 'hex');
    if (!c || !timingSafeEqual(want, got)) throw unauthenticated('Integration key not valid');
    if (!allowed(c.allow, req.ip)) throw forbidden('Calls from this address are not allowed for this key');

    const scopes = new Set(c.doc.scopes);
    const need = opts.integration?.scope ?? 'staff';
    if (!hasScope(scopes, need)) throw forbidden(`This key has no ${need} access`);

    const actorId = header(req, ACTOR_ID_HEADER);
    const actorName = header(req, ACTOR_NAME_HEADER)?.slice(0, 100);
    if (actorId !== undefined && !ACTOR_ID.test(actorId))
      throw new AppError(400, 'VALIDATION_FAILED', 'Bad X-Actor-Id');
    if (opts.integration?.actor && (!actorId || !actorName))
      throw new AppError(400, 'VALIDATION_FAILED', 'Name the signed-in user: X-Actor-Id and X-Actor-Name');
    const actor = actorId && actorName ? { id: actorId, name: actorName } : undefined;

    if (!c.doc.lastUsedAt || Date.now() - c.doc.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
      c.doc.lastUsedAt = new Date();
      void integrationClients(this.mongo.db)
        .updateOne({ _id: c.doc._id }, { $set: { lastUsedAt: c.doc.lastUsedAt } })
        .catch((err: unknown) => req.log.warn({ err }, 'integration lastUsedAt update failed'));
    }

    return {
      userId: c.doc._id,
      tenantId: c.doc.tenantId,
      type: 'staff',
      name: actor ? `${c.doc.name} · ${actor.name}` : c.doc.name,
      permissions: new Set([...scopes].flatMap((s) => PERMISSIONS[s])),
      familyId: `integration:${c.doc._id.toHexString()}`,
      mfa: 'ok',
      scope: { kind: 'tenant', tenantId: c.doc.tenantId },
      integration: {
        clientId: c.doc._id,
        client: c.doc.name,
        scopes,
        ...(actor ? { actor } : {}),
      },
    };
  }
}
