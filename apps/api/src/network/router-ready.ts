import { randomBytes } from 'node:crypto';
import {
  Controller,
  Inject,
  Injectable,
  Logger,
  Param,
  Post,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import type { NasDeviceDoc, NasReady } from '@isp/db-mongo';
import { AuditService, noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { CONFIG, type Config } from '../config.js';
import { AppError } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams } from '../http/schemas.js';
import { SessionsService } from '../sessions/sessions.js';
import { IpPoolsService } from './ip-pools.js';
import { NasService } from './nas.js';
import {
  READY_READS,
  READY_EVERY_MS,
  readyCheck,
  readyOf,
  readyReads,
  readyView,
  type ConnectedServices,
} from './ready.js';
import { RouterLiveService } from './router-live.js';
import { renderPutFirst } from './routeros/guided-v6.js';
import { ownIps } from './routeros/pools.js';
import { putServerFirst, readServices } from './routeros/services.js';
import type { ManualWant } from './setup-state.js';

const TICK_MS = 10_000;
/** A claimed check not finished by then (crashed instance) may be claimed again. */
const RECLAIM_MS = 5 * 60_000;
/** The router did not answer: tried again after 5 minutes; the third time in a row it is no longer Operational. */
const RETRY_MS = 5 * 60_000;
const TRIES = 3;
/** From then on, until it answers. */
const OFFLINE_RETRY_MS = 15 * 60_000;

const firstView = z.object({
  ready: readyView.nullable(),
  /** To paste when the panel may not write on this router; null: moved and read back. */
  command: z.string().nullable(),
});

type Reads = (Record<string, string>[] | null)[];

/** Keeps "Operational" true: reads each set-up router once an hour and stores whether it is ready, and why not. */
@Injectable()
export class RouterReadyService implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(IpPoolsService) private readonly pools: IpPoolsService,
  ) {}

  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly log = new Logger('router-ready');

  onModuleInit() {
    if (this.config.NODE_ENV !== 'test')
      this.timer = setInterval(
        () => void this.runDue().catch((e: unknown) => this.log.warn({ err: e }, 'ready check')),
        TICK_MS,
      );
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async want(n: NasDeviceDoc): Promise<ManualWant> {
    const t = this.config.radiusTarget;
    const pg = await this.sessions.pgTenant(n.tenantId).catch(() => null);
    return {
      radiusIp: t.host ?? '',
      authPort: t.authPort,
      acctPort: t.acctPort,
      coaPort: n.coaPort,
      interimMax: pg?.interim ?? 300,
    };
  }

  /**
   * The state to store for these reads (READY_READS). Besides what is connected now, it expects what the last check
   * expected · `one-click` (the verify after a push): what was ticked and is still on the router, and PPPoE as before ·
   * `admin` (pressed Verify): nothing else, the router is right as it is; a menu that could not be read stays expected.
   */
  async judge(n: NasDeviceDoc, reads: Reads, by?: 'admin' | 'one-click'): Promise<NasReady> {
    const r = readyReads(reads);
    const names = (rows: Record<string, string>[] | null) => (rows ?? []).map((x) => x.name);
    const picks = [n.radiusServices, n.setup?.options];
    const ticked: ConnectedServices = {
      ppp: n.ready?.services?.ppp ?? false,
      hotspotProfiles: picks
        .flatMap((x) => x?.hotspotProfiles ?? [])
        .filter((x) => names(r.hotspotProfiles).includes(x)),
      dhcpServers: picks.flatMap((x) => x?.dhcpServers ?? []).filter((x) => names(r.dhcp).includes(x)),
    };
    const last = n.ready?.services ?? ticked;
    const read = (...rows: unknown[]) => !!r.radius && rows.every(Boolean);
    const expected =
      by === 'one-click'
        ? ticked
        : by === 'admin'
          ? {
              ppp: !read(r.pppoe) && last.ppp,
              hotspotProfiles: read(r.hotspots, r.hotspotProfiles) ? [] : last.hotspotProfiles,
              dhcpServers: read(r.dhcp) ? [] : last.dhcpServers,
            }
          : last;
    const { reason, ...c } = readyCheck(r, await this.want(n), expected);
    const at = new Date();
    return { ...c, reason: reason.slice(0, 500), at, nextAt: new Date(at.getTime() + READY_EVERY_MS) };
  }

  /** Read-only check of every due router (claimed, so safe with several API instances). Exposed for tests. */
  async runDue(limit = 20): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let done = 0;
    try {
      for (; done < limit; done++) {
        const now = new Date();
        const claimId = randomBytes(6).toString('hex');
        const n = await this.nas.raw().findOneAndUpdate(
          {
            status: 'active',
            'api.enabled': true,
            'api.password': { $exists: true },
            'ready.nextAt': { $not: { $gt: now } },
            $or: [
              { 'apiPush.state': 'configured' },
              { manualConfig: { $exists: true } },
              { 'setup.completedAt': { $exists: true } },
            ],
          },
          { $set: { 'ready.nextAt': new Date(now.getTime() + RECLAIM_MS), 'ready.claimId': claimId } },
          { returnDocument: 'after' },
        );
        if (!n) break;
        await this.checkOne(n, claimId);
      }
    } finally {
      this.ticking = false;
    }
    return done;
  }

  private async checkOne(n: NasDeviceDoc, claimId: string) {
    const api = n.api!;
    let next: NasReady;
    // A refused destination or an unreadable password counts like a router that does not answer.
    const c = await (async () =>
      this.live.checkAndRead(
        n,
        api.username,
        this.crypto.decrypt(api.password!, `nas.api:${n._id.toHexString()}`),
        { port: api.port, tls: api.tls },
        READY_READS,
      ))().catch((e: unknown) => ({
      ok: false,
      message: e instanceof Error ? e.message : String(e),
      reads: [],
    }));
    if (c.ok) {
      next = await this.judge(n, c.reads);
      const { addresses, pppProfiles } = readyReads(c.reads);
      if (addresses && pppProfiles) await this.pools.learnOwnIps(n, ownIps(addresses, pppProfiles));
    } else {
      const tries = (n.ready?.tries ?? 0) + 1;
      const at = new Date();
      const was = n.ready!;
      next =
        tries < TRIES
          ? { ...was, tries, nextAt: new Date(at.getTime() + RETRY_MS) }
          : {
              ...was,
              tries,
              at,
              nextAt: new Date(at.getTime() + OFFLINE_RETRY_MS),
              ok: false,
              otherFirst: false,
              reason: `The panel could not read the router: ${c.message}`.slice(0, 500),
            };
    }
    // Only this claim writes: a verification or a newer check meanwhile wins.
    const u = await this.nas
      .raw()
      .updateOne({ _id: n._id, 'ready.claimId': claimId }, { $set: { ready: next } });
    if (u.modifiedCount === 1 && next.ok !== undefined && next.ok !== n.ready?.ok)
      await this.audit.record({
        tenantId: n.tenantId,
        actor: { id: 'system:router-ready', type: 'system', name: 'Router check' },
        action: 'nas.ready_check',
        entity: { type: 'nas', id: n._id.toHexString() },
        after: { ready: next.ok, reason: next.reason ?? '' },
      });
  }

  /** Moves our RADIUS entry before the others, over api-ssl only; other routers get the command to paste. */
  async putFirst(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof firstView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    if ((n.vendor ?? 'mikrotik') !== 'mikrotik')
      throw new AppError(409, 'CONFLICT', 'The RADIUS order is changed on MikroTik routers only.');
    const want = await this.want(n);
    if (!want.radiusIp) throw new AppError(409, 'CONFLICT', 'RADIUS_PUBLIC_HOST is not set on this server');
    const run = (w: string[]) => this.live.command(n, w);
    if (!n.api?.tls || !(await readServices(run, want.radiusIp, n.api.username)).canWrite)
      return { ready: readyOf(n), command: renderPutFirst(want.radiusIp) };
    await putServerFirst(run, want);
    const reads: Reads = [];
    for (const w of READY_READS)
      reads.push(
        await run(w).then(
          (x) => x.re,
          () => null,
        ),
      );
    const ready = await this.judge(n, reads);
    await this.nas.raw().updateOne({ _id: n._id, tenantId: n.tenantId }, { $set: { ready } });
    noteChange({ after: { ourRadiusFirst: true, ready: ready.ok }, entityId: n._id });
    if (ready.otherFirst)
      throw new AppError(502, 'ROUTER_UNAVAILABLE', `The router did not keep the order. ${ready.reason}`);
    return { ready: readyOf({ ...n, ready }), command: null };
  }
}

@Controller()
export class RouterReadyController {
  constructor(@Inject(RouterReadyService) private readonly s: RouterReadyService) {}

  @Post('nas/:id/radius-first')
  @Endpoint({
    summary:
      'Put our RADIUS server before the others on the router, over api-ssl, and read it back; a router the panel may only read gets a command to paste',
    tags: ['nas'],
    audit: 'nas.radius_first',
    permission: 'nas.write',
    params: idParams,
    response: firstView,
  })
  putFirst(@Ctx() ctx: AuthContext, @Param() p: { id: ObjectId }) {
    return this.s.putFirst(ctx, p.id);
  }
}
