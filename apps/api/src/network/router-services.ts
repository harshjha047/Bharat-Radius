import { Body, Controller, Get, Inject, Injectable, Param, Post } from '@nestjs/common';
import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { CONFIG, type Config } from '../config.js';
import { AppError, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams } from '../http/schemas.js';
import { IpPoolsService } from './ip-pools.js';
import { isPrivate, subnet } from './ipv4.js';
import { NasService } from './nas.js';
import { RouterLiveService } from './router-live.js';
import { PUSH_LOCK_MS, rosName } from './router-setup.js';
import { renderServiceSteps } from './routeros/guided-v6.js';
import {
  addPart,
  hotspotProblem,
  isPool,
  missingParts,
  planHotspot,
  readHotspotState,
  readMenus,
  renderHotspotStep,
  undoParts,
} from './routeros/hotspot.js';
import { connectServices, hotspotEntry, readServices } from './routeros/services.js';

const connectBody = z
  .object({
    hotspotProfiles: z.array(rosName).max(20).default([]),
    dhcpServers: z.array(rosName).max(20).default([]),
  })
  .refine((b) => b.hotspotProfiles.length + b.dhcpServers.length > 0, 'Tick at least one');
const servicesView = z.object({
  /** Per Hotspot profile: RADIUS is a setting of the profile, so its Hotspots are connected together. */
  hotspots: z.array(
    z.object({
      profile: z.string(),
      servers: z.array(z.object({ name: z.string(), interface: z.string() })),
      radius: z.boolean(),
    }),
  ),
  dhcpServers: z.array(z.object({ name: z.string(), interface: z.string(), radius: z.boolean() })),
  /** false: a tick answers with commands to paste (note says why). */
  canWrite: z.boolean(),
  note: z.string().nullable(),
});
const commands = z.array(
  z.object({ key: z.string(), title: z.string(), detail: z.string(), command: z.string() }),
);
const connectView = servicesView.extend({
  /** Commands to paste when the panel may not write; empty: connected and read back. */
  commands,
});
const hotspotBody = z.object({
  port: rosName,
  /** "a.b.c.d/nn"; the router takes the first address. */
  cidr: z.string().trim().max(18),
});
const hotspotView = z.object({
  /** Everything read back from the router. false: paste the commands, then send the same request again. */
  done: z.boolean(),
  note: z.string().nullable(),
  commands,
});

/** The Hotspots and DHCP servers of a router; the ticked ones are connected to RADIUS. Never one without a tick. */
@Injectable()
export class RouterServicesService {
  constructor(
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(IpPoolsService) private readonly pools: IpPoolsService,
  ) {}

  private async router(ctx: AuthContext, id: ObjectId) {
    const n = await this.nas.doc(ctx, id, 'manage');
    if ((n.vendor ?? 'mikrotik') !== 'mikrotik')
      throw new AppError(409, 'CONFLICT', 'Hotspots and DHCP servers are read from MikroTik routers only.');
    const radiusIp = this.config.radiusTarget.host;
    if (!radiusIp) throw new AppError(409, 'CONFLICT', 'RADIUS_PUBLIC_HOST is not set on this server');
    return { n, radiusIp, run: (w: string[]) => this.live.command(n, w) };
  }

  private async view({
    n,
    radiusIp,
    run,
  }: Awaited<ReturnType<RouterServicesService['router']>>): Promise<z.output<typeof servicesView>> {
    const s = await readServices(run, radiusIp, n.api?.username ?? '');
    const tls = n.api?.tls === true;
    const canWrite = tls && s.canWrite;
    return {
      ...s,
      canWrite,
      note: canWrite
        ? null
        : tls
          ? 'The panel’s login on this router is read-only: you get commands to paste.'
          : 'This router uses the unencrypted api, so the panel only reads it: you get commands to paste.',
    };
  }

  async list(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof servicesView>> {
    return this.view(await this.router(ctx, id));
  }

  async connect(
    ctx: AuthContext,
    id: ObjectId,
    pick: z.output<typeof connectBody>,
  ): Promise<z.output<typeof connectView>> {
    const r = await this.router(ctx, id);
    const before = await this.view(r);
    if (!before.canWrite) return { ...before, commands: renderServiceSteps(r.radiusIp, pick) };
    await connectServices(r.run, r.radiusIp, pick);
    await this.remember(r.n, pick);
    noteChange({ after: { connectedToRadius: pick }, entityId: r.n._id });
    return { ...(await this.view(r)), commands: [] };
  }

  /** A new Hotspot on a free port. Shares the setup's lock: one run per router. */
  async createHotspot(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof hotspotBody>,
  ): Promise<z.output<typeof hotspotView>> {
    const r = await this.router(ctx, id);
    const now = new Date();
    const lock = new Date(now.getTime() + PUSH_LOCK_MS);
    const held = await this.nas.raw().updateOne(
      {
        _id: r.n._id,
        tenantId: r.n.tenantId,
        $or: [{ apiPushLockUntil: { $exists: false } }, { apiPushLockUntil: { $lt: now } }],
      },
      { $set: { apiPushLockUntil: lock } },
    );
    if (!held.matchedCount)
      throw new AppError(409, 'CONFLICT', 'Another setup of this router is running. Wait for it to finish.');
    try {
      return await this.hotspotLocked(ctx, r, b);
    } finally {
      await this.nas
        .raw()
        .updateOne({ _id: r.n._id, apiPushLockUntil: lock }, { $unset: { apiPushLockUntil: '' } });
    }
  }

  private async hotspotLocked(
    ctx: AuthContext,
    r: Awaited<ReturnType<RouterServicesService['router']>>,
    b: z.output<typeof hotspotBody>,
  ): Promise<z.output<typeof hotspotView>> {
    const { n, run, radiusIp } = r;
    const refuse = (path: string, message: string) =>
      new AppError(409, 'CONFLICT', message, { issues: [{ in: 'body', path, message }] });
    const s = subnet(b.cidr);
    if (!s || s.prefix > 30) throw refuse('cidr', 'IPv4 subnet /16 to /30, e.g. 10.50.0.0/24');
    if (!isPrivate(s.cidr))
      throw refuse('cidr', `${s.cidr} is not a private block: Hotspot customers go out through NAT`);
    const { appIp, payPort } = this.config.routerSetup;
    if (!appIp) throw new AppError(409, 'CONFLICT', 'Set ROUTER_APP_IP on this server (pay page address)');

    const state = await readHotspotState(run);
    const plan = planHotspot(b.port, s, { ip: appIp, port: payPort }, state);
    const problem = hotspotProblem(plan, state);
    if (problem) throw refuse(problem.path, problem.message);
    const saved = await this.pools.saved(n, plan.name);
    if (saved && saved.cidr !== plan.cidr)
      throw refuse('port', `This router already has a pool named ${plan.name} (${saved.cidr})`);
    if (!saved) await this.pools.prepare(ctx, n._id, this.pools.hotspotPool(plan.name, plan.cidr));
    const entry = await hotspotEntry(run, radiusIp);

    const missing = missingParts(plan, state.menus);
    const { canWrite, note } = await this.view(r);
    if ((missing.length || entry) && !canWrite)
      return { done: false, note, commands: [renderHotspotStep(radiusIp, plan)] };
    const pick = { hotspotProfiles: [plan.name], dhcpServers: [] };
    let pool: ObjectId | null = null;
    try {
      for (const p of plan.parts)
        // After the address (the router's own is not in the pool), before the DHCP server that names it.
        if (isPool(p)) pool = await this.pools.createHotspotPool(ctx, n, plan.name, plan.cidr);
        else if (missing.includes(p)) await addPart(run, p);
      if (missing.length || entry) await connectServices(run, radiusIp, pick);
      const lost = missingParts(plan, await readMenus(run));
      if (lost.length)
        throw new AppError(
          502,
          'ROUTER_UNAVAILABLE',
          `The router did not keep ${lost.map((p) => p.menu).join(', ')}`,
        );
      await this.remember(n, pick);
    } catch (e) {
      const left = await undoParts(run, plan, state.menus);
      if (entry)
        await run(['/radius/set', `=.id=${entry['.id']!}`, `=service=${entry.service ?? ''}`]).catch(() =>
          left.push('/radius service'),
        );
      await this.pools.forget(pool);
      throw new AppError(
        e instanceof AppError ? e.status : 502,
        e instanceof AppError ? e.code : 'ROUTER_UNAVAILABLE',
        `${e instanceof Error ? e.message : 'Router API failed'}. ${
          left.length
            ? `Not everything this run made could be removed (${left.join(', ')}): try again when the router answers, it goes on from there.`
            : 'Everything this run made was removed.'
        }`,
      );
    }
    noteChange({ after: { newHotspot: { port: plan.port, cidr: plan.cidr } }, entityId: n._id });
    return { done: true, note: null, commands: [] };
  }

  /** So a later one-line setup, which rebuilds the RADIUS entry's service list, keeps them. */
  private async remember(n: NasDeviceDoc, pick: z.output<typeof connectBody>) {
    const add = (path: string) => ({
      [`${path}.hotspotProfiles`]: { $each: pick.hotspotProfiles },
      [`${path}.dhcpServers`]: { $each: pick.dhcpServers },
    });
    const u = await this.nas.raw().updateOne(
      { _id: n._id, tenantId: n.tenantId, status: { $ne: 'deleted' } },
      {
        $addToSet: {
          ...add('radiusServices'),
          ...(n.setup ? add('setup.options') : {}),
          ...(n.ready?.services ? add('ready.services') : {}),
        } as never,
        // Looked at again right away (ready.ts).
        $set: { 'ready.nextAt': new Date() },
      },
    );
    if (!u.matchedCount) throw notFound('Router');
  }
}

type Id = { id: ObjectId };

@Controller()
export class RouterServicesController {
  constructor(@Inject(RouterServicesService) private readonly s: RouterServicesService) {}

  @Get('nas/:id/services')
  @Endpoint({
    summary:
      'Hotspots and DHCP servers found on the router, and which ones use our RADIUS (read live, read-only)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: servicesView,
  })
  list(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.list(ctx, p.id);
  }

  @Post('nas/:id/services')
  @Endpoint({
    summary:
      'Connect the given Hotspot profiles and DHCP servers to RADIUS over api-ssl and read them back; a router the panel may only read gets commands to paste',
    tags: ['nas'],
    audit: 'nas.services',
    permission: 'nas.write',
    params: idParams,
    body: connectBody,
    response: connectView,
  })
  connect(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof connectBody>) {
    return this.s.connect(ctx, p.id, b);
  }

  @Post('nas/:id/hotspot')
  @Endpoint({
    summary:
      'New Hotspot on a free port: address, pool, DHCP, Hotspot with RADIUS and NAT over api-ssl, read back, undone when a step fails; a router the panel may only read gets commands to paste',
    tags: ['nas'],
    audit: 'nas.hotspot',
    permission: 'nas.write',
    params: idParams,
    body: hotspotBody,
    response: hotspotView,
  })
  createHotspot(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof hotspotBody>) {
    return this.s.createHotspot(ctx, p.id, b);
  }
}
