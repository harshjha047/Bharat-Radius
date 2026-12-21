import { Body, Controller, Delete, Get, Inject, Injectable, Param, Post, Query } from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import {
  coaFor,
  releaseFixedIp,
  type IpPoolDoc,
  type MongoHandle,
  type PlanDoc,
  type SubscriberDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { AppError, conflict } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { hexId, idParams } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { parseIp, subnet, toIp } from '../network/ipv4.js';
import { NasService } from '../network/nas.js';
import { Outbox } from '../sync/outbox.js';
import { subscriberView, SubscribersService } from './subscribers.js';

/** Tries before giving up when others take the same next-free addresses at the same time. */
const MAX_TRIES = 20;

const assignBody = z.object({
  /** The router the address is routed to; the subscriber logs in only through it. */
  nasId: hexId,
  /** A chosen address from the router's fixed pools; empty = the next free one. */
  address: z
    .string()
    .trim()
    .refine((s) => parseIp(s) !== null, 'must be an IPv4 address')
    .optional(),
});
const freeQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });
const freeView = z.object({
  items: z.array(z.object({ address: z.string(), pool: z.string() })),
});

const bad = (path: string, message: string) =>
  new AppError(400, 'VALIDATION_FAILED', message, { issues: [{ in: 'body', path, message }] });

/** Fixed public IPs (docs/design/per-router-ip-pools.md, part b): one address per subscriber from a fixed pool. */
@Injectable()
export class FixedIpService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(SubscribersService) private readonly subs: SubscribersService,
    @Inject(NasService) private readonly nas: NasService,
    @Inject(Outbox) private readonly outbox: Outbox,
  ) {}

  private col() {
    return this.mongo.db.collection<SubscriberDoc>('subscribers');
  }

  /** The router (the caller must manage it) and its active fixed pools. */
  private async fixedPools(ctx: AuthContext, nasId: ObjectId) {
    const n = await this.nas.doc(ctx, nasId, 'manage');
    const pools = await this.mongo.db
      .collection<IpPoolDoc>('ip_pools')
      .find({ tenantId: n.tenantId, nasId: n._id, use: 'fixed', tag: 'public', status: 'active' })
      .sort({ name: 1 })
      .toArray();
    return { n, pools };
  }

  /** Every address of the pools in order, skipping those already given to someone in the ISP. */
  private async *candidates(tenantId: ObjectId, pools: IpPoolDoc[]) {
    const taken = new Set(
      (await this.col().distinct('network.staticIp', {
        tenantId,
        'network.staticIp': { $type: 'string' },
      })) as string[],
    );
    for (const p of pools) {
      const s = subnet(p.cidr, undefined, p.allIps)!;
      for (let a = parseIp(s.first)!; a <= parseIp(s.last)!; a++) {
        const ip = toIp(a >>> 0);
        if (!taken.has(ip)) yield { ip, pool: p };
      }
    }
  }

  async free(
    ctx: AuthContext,
    nasId: ObjectId,
    q: z.output<typeof freeQuery>,
  ): Promise<z.output<typeof freeView>> {
    const { n, pools } = await this.fixedPools(ctx, nasId);
    const items: z.output<typeof freeView>['items'] = [];
    for await (const c of this.candidates(n.tenantId, pools)) {
      items.push({ address: c.ip, pool: c.pool.name });
      if (items.length >= q.limit) break;
    }
    return { items };
  }

  async assign(ctx: AuthContext, id: ObjectId, b: z.output<typeof assignBody>) {
    const cur = await this.subs.find(ctx, id);
    const plan = cur.planId
      ? await this.mongo.db
          .collection<PlanDoc>('plans')
          .findOne({ _id: cur.planId }, { projection: { addressType: 1 } })
      : null;
    if (plan?.addressType !== 'public_fixed')
      throw conflict('The subscriber’s plan is not a Public fixed plan; change the plan first');
    if (cur.network.staticIp && !cur.network.fixedPoolId)
      throw conflict('The subscriber has a static IP typed by hand; remove it before assigning a fixed IP');
    const { n, pools } = await this.fixedPools(ctx, new ObjectId(b.nasId));
    if (!pools.length) throw bad('nasId', 'This router has no active fixed public pool');

    if (b.address) {
      const pool = pools.find((p) => {
        const s = subnet(p.cidr, undefined, p.allIps)!;
        const a = parseIp(b.address!)!;
        return a >= parseIp(s.first)! && a <= parseIp(s.last)!;
      });
      if (!pool) throw bad('address', 'Not in one of this router’s fixed pools');
      const u = await this.write(ctx, cur, b.address, pool);
      if (!u) {
        const holder = await this.col().findOne(
          { tenantId: cur.tenantId, 'network.staticIp': b.address },
          { projection: { customerNo: 1 } },
        );
        throw conflict(`${b.address} is already given to ${holder?.customerNo ?? 'another subscriber'}`);
      }
      return this.subs.get(ctx, id);
    }
    let tries = 0;
    for await (const c of this.candidates(cur.tenantId, pools)) {
      if (await this.write(ctx, cur, c.ip, c.pool)) return this.subs.get(ctx, id);
      if (++tries >= MAX_TRIES) throw conflict('The pool is busy; try again');
    }
    throw conflict(`No free address in ${n.name}’s fixed pools`);
  }

  /** Writes the address (unique per ISP by index); null when someone else holds it. Disconnects a live session. */
  private async write(ctx: AuthContext, cur: SubscriberDoc, ip: string, pool: IpPoolDoc) {
    try {
      return await this.save(ctx, cur, {
        'network.staticIp': ip,
        'network.fixedPoolId': pool._id,
        'network.fixedNasId': pool.nasId,
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return null;
      throw e;
    }
  }

  async release(ctx: AuthContext, id: ObjectId) {
    const cur = await this.subs.find(ctx, id);
    const unset = releaseFixedIp(cur);
    if (!unset) throw conflict('The subscriber has no fixed IP');
    await this.save(ctx, cur, {}, unset);
    return this.subs.get(ctx, id);
  }

  private async save(
    ctx: AuthContext,
    cur: SubscriberDoc,
    set: Record<string, unknown>,
    unset: Record<string, ''> = {},
  ) {
    return this.outbox.tx(async (session) => {
      const u = await this.col().findOneAndUpdate(
        { _id: cur._id, version: cur.version },
        {
          $set: { ...set, syncStatus: 'pending', updatedAt: new Date(), updatedBy: ctx.userId.toHexString() },
          $inc: { version: 1 },
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
        },
        { returnDocument: 'after', session },
      );
      if (!u) throw conflict('The subscriber was changed at the same time. Reload and try again.');
      noteChange({ before: cur, after: u, entityId: u._id });
      // A new or released address needs a new session: coaFor disconnects on a static IP change.
      await this.outbox.enqueue(session, u.tenantId, 'subscriber', u._id, coaFor(cur, u));
      return u;
    });
  }
}

type Id = { id: ObjectId };

@Controller()
export class FixedIpController {
  constructor(@Inject(FixedIpService) private readonly svc: FixedIpService) {}

  @Get('nas/:id/fixed-ips/free')
  @Endpoint({
    summary: 'Next free addresses in a router’s fixed public pools (for Assign fixed IP)',
    tags: ['subscribers'],
    permission: 'subscribers.write',
    params: idParams,
    query: freeQuery,
    response: freeView,
  })
  free(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof freeQuery>) {
    return this.svc.free(ctx, p.id, q);
  }

  @Post('subscribers/:id/fixed-ip')
  @Endpoint({
    summary:
      'Assign a fixed public IP from a router’s fixed pools (next free, or a chosen one); the live session is disconnected',
    tags: ['subscribers'],
    audit: 'subscriber.fixed_ip_assign',
    permission: 'subscribers.write',
    params: idParams,
    body: assignBody,
    response: subscriberView,
  })
  assign(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof assignBody>) {
    return this.svc.assign(ctx, p.id, b);
  }

  @Delete('subscribers/:id/fixed-ip')
  @Endpoint({
    summary:
      'Release the subscriber’s fixed public IP (the address becomes free); the live session is disconnected',
    tags: ['subscribers'],
    audit: 'subscriber.fixed_ip_release',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  release(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.svc.release(ctx, p.id);
  }
}
