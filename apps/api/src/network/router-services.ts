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
import { NasService } from './nas.js';
import { RouterLiveService } from './router-live.js';
import { rosName } from './router-setup.js';
import { renderServiceSteps } from './routeros/guided-v6.js';
import { connectServices, readServices } from './routeros/services.js';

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
const connectView = servicesView.extend({
  /** Commands to paste when the panel may not write; empty: connected and read back. */
  commands: z.array(
    z.object({ key: z.string(), title: z.string(), detail: z.string(), command: z.string() }),
  ),
});

/** The Hotspots and DHCP servers of a router; the ticked ones are connected to RADIUS. Never one without a tick. */
@Injectable()
export class RouterServicesService {
  constructor(
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(CONFIG) private readonly config: Config,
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
}
