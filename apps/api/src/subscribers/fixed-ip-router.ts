import { Inject, Injectable } from '@nestjs/common';
import type { ObjectId } from 'mongodb';
import { firstFreeFixedIp, type MongoHandle, type NasDeviceDoc, type SubscriberDoc } from '@isp/db-mongo';
import type { AuthContext } from '../auth/context.js';
import { conflict } from '../errors.js';
import { MONGO } from '../infra/infra.module.js';
import { NasService } from '../network/nas.js';
import { SessionsService } from '../sessions/sessions.js';

/** A new customer on a Public fixed plan has no previous session to take a router from (create and import). */
export const FIXED_NEEDS_ROUTER =
  'A Public fixed plan takes its address from a router, and a new customer has no previous session. Pick the router when adding the customer in the panel, or import on another plan and change it after the first login.';

/**
 * Where an automatic fixed public IP comes from when a subscriber moves onto a Public fixed plan (recharge, plan
 * change, payment link): the router of their last session. Refuses (409, in words) when there is none, it is not
 * one of the ISP's routers, it is outside the caller's scope, or its fixed pools are full.
 */
@Injectable()
export class FixedIpRouter {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(NasService) private readonly nas: NasService,
  ) {}

  /** A router the caller manages, for a fixed address chosen by staff (create): 409 in words otherwise. */
  async managed(ctx: AuthContext, nasId: ObjectId): Promise<NasDeviceDoc> {
    return this.nas.doc(ctx, nasId, 'manage').catch(() => {
      throw conflict('That router is not one you manage.');
    });
  }

  /** ctx null: the signed-in customer (portal), who has no router scope. */
  async forSubscriber(ctx: AuthContext | null, s: SubscriberDoc): Promise<ObjectId> {
    const last = s.username
      ? (await this.sessions.lastNas(s.tenantId, [s.username])).get(s.username.toLowerCase())
      : undefined;
    if (!last)
      throw conflict(
        'A Public fixed plan takes its address from the router the customer last logged in through, and there is no recent session. Nothing was changed.',
      );
    const n = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .findOne({ tenantId: s.tenantId, ip: last.ip, status: { $ne: 'deleted' } });
    if (!n)
      throw conflict(`The customer last logged in through ${last.ip}, which is not a router of this ISP.`);
    if (ctx)
      await this.nas.doc(ctx, n._id, 'manage').catch(() => {
        throw conflict(`The customer last logged in through router ${n.name}, which you do not manage.`);
      });
    if (!(await firstFreeFixedIp(this.mongo.db, s.tenantId, n._id)))
      throw conflict(`No free address in the fixed pools of router ${n.name}. Nothing was changed.`);
    return n._id;
  }
}
