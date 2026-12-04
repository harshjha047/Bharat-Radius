import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { Body, Controller, Get, Inject, Injectable, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  type MongoHandle,
  type NasDeviceDoc,
  type NasDiscovered,
  type NasHealthDoc,
  type NasSetupOptions,
  type PlanDoc,
} from '@isp/db-mongo';
import { AuditService } from '../audit/audit.js';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { CONFIG, type Config } from '../config.js';
import { AppError, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { RadiusLogService } from '../sessions/radius-log.js';
import { SessionsService } from '../sessions/sessions.js';
import { NasService } from './nas.js';
import { RouterLiveService } from './router-live.js';
import {
  API_USER,
  oneLineCommand,
  PAY_GATEWAY_DOMAINS,
  renderRemoveScript,
  renderSetupScript,
} from './routeros/setup-script.js';

/** Fetch link lifetime; the report is accepted for REPORT_WINDOW_MS after issue (a downloaded file runs later). */
const LINK_TTL_MS = 15 * 60_000;
const REPORT_WINDOW_MS = 2 * 3_600_000;
const STATUS_PROBE_TTL_MS = 15_000;

/** RouterOS names as the script quotes them; no quotes or backslashes. */
const rosName = z.string().regex(/^[^"\\$\r\n]{1,64}$/, 'not a RouterOS name');
const secret = z.string().regex(/^[A-Za-z0-9!#%+,.:=@_^~-]{8,64}$/, '8-64 characters, no spaces or quotes');

const issueBody = z.object({
  hotspotProfiles: z.array(rosName).max(20).optional(),
  dhcpServers: z.array(rosName).max(20).optional(),
  strictExpired: z.boolean().optional(),
  /** Create the read-only API user isp-radius-api and use it for live graphs (default: yes). */
  createApiUser: z.boolean().optional(),
  /** Old RADIUS as fallback during migration; null removes it. */
  fallback: z
    .object({
      ip: z.ipv4(),
      secret,
      authPort: z.number().int().min(1).max(65535).default(1812),
      acctPort: z.number().int().min(1).max(65535).default(1813),
    })
    .nullable()
    .optional(),
});

const issueView = z.object({
  /** Paste into the router terminal (Winbox → New Terminal, or SSH). */
  command: z.string(),
  scriptUrl: z.string(),
  expiresAt: z.string(),
  /** The same script, for routers that cannot fetch over HTTPS: upload as a file and /import it. */
  script: z.string(),
  fileName: z.string(),
});

const stepState = z.enum(['ok', 'pending', 'warn', 'fail', 'skip']);
const statusView = z.object({
  steps: z.array(
    z.object({
      key: z.enum(['registered', 'script', 'radius', 'api', 'coa']),
      state: stepState,
      label: z.string(),
      detail: z.string().nullable(),
    }),
  ),
  warnings: z.array(z.string()),
  /** RADIUS heard from the router and nothing failed: setup is complete. */
  done: z.boolean(),
  setup: z
    .object({
      issuedAt: z.string(),
      expiresAt: z.string(),
      fetchedAt: z.string().nullable(),
      reportedAt: z.string().nullable(),
    })
    .nullable(),
  discovered: z
    .object({
      at: z.string(),
      identity: z.string().nullable(),
      version: z.string().nullable(),
      board: z.string().nullable(),
      seenFrom: z.string(),
      pools: z.array(z.string()),
      hotspotProfiles: z.array(z.string()),
      dhcpServers: z.array(z.string()),
      pppoeInterfaces: z.array(z.string()),
      uplinks: z.array(z.string()),
      natted: z.boolean(),
    })
    .nullable(),
  options: z.object({
    hotspotProfiles: z.array(z.string()),
    dhcpServers: z.array(z.string()),
    strictExpired: z.boolean(),
    createApiUser: z.boolean(),
    fallbackIp: z.string().nullable(),
  }),
});

const flag = z.preprocess((v) => v === true || v === 'true' || v === 'yes', z.boolean());
const port = z.coerce.number().int().min(1).max(65535);
const names = z.array(z.string().max(128)).max(500).default([]);
const reportBody = z.object({
  identity: z.string().max(128).optional(),
  version: z.string().max(64).optional(),
  board: z.string().max(128).optional(),
  apiPort: port.default(8728),
  apiDisabled: flag,
  apiOpenToAll: flag,
  apiSslPort: port.default(8729),
  apiSslDisabled: flag,
  apiSslCertificate: flag,
  natted: flag,
  apiEnabledByScript: flag,
  pools: names,
  hotspotProfiles: names,
  dhcpServers: names,
  pppoeInterfaces: names,
  uplinks: names,
});
const tokenParams = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const apiAad = (id: ObjectId) => `nas.api:${id.toHexString()}`;
const secretAad = (id: ObjectId) => `nas.secret:${id.toHexString()}`;
const fallbackAad = (id: ObjectId) => `nas.setup.fallback:${id.toHexString()}`;
const IFACE = /^[\w.@<>:/ -]{1,64}$/;
const gone = () =>
  new AppError(
    410,
    'LINK_EXPIRED',
    'This setup link has expired or was used. Create a new one in the panel.',
  );

type Step = z.output<typeof statusView>['steps'][number];

@Injectable()
export class RouterSetupService {
  private readonly probed = new Map<
    string,
    { at: number; v: Awaited<ReturnType<RouterLiveService['heal']>> }
  >();

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(RadiusLogService) private readonly radiusLog: RadiusLogService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private base() {
    return this.config.PUBLIC_BASE_URL.replace(/\/+$/, '');
  }

  /** Every address the pay page and the panel are served on, plus the payment gateways. */
  private payDomains() {
    const hosts = [this.config.PUBLIC_BASE_URL, ...this.config.allowedOrigins].map(
      (u) => new URL(u).hostname,
    );
    return [...new Set([...PAY_GATEWAY_DOMAINS, ...hosts])].filter((h) => h !== 'localhost');
  }

  private options(n: NasDeviceDoc, b: z.output<typeof issueBody>): NasSetupOptions {
    const prev = n.setup?.options;
    const fallback =
      b.fallback === null
        ? undefined
        : b.fallback
          ? {
              ip: b.fallback.ip,
              secret: this.crypto.encrypt(b.fallback.secret, fallbackAad(n._id)),
              authPort: b.fallback.authPort,
              acctPort: b.fallback.acctPort,
            }
          : prev?.fallback;
    return {
      hotspotProfiles: b.hotspotProfiles ?? prev?.hotspotProfiles ?? [],
      dhcpServers: b.dhcpServers ?? prev?.dhcpServers ?? [],
      strictExpired: b.strictExpired ?? prev?.strictExpired ?? false,
      createApiUser: b.createApiUser ?? prev?.createApiUser ?? true,
      ...(fallback ? { fallback } : {}),
    };
  }

  private render(n: NasDeviceDoc, token: string, apiPassword: string | null) {
    const { radiusTarget: t, routerSetup: rs } = this.config;
    if (!t.host)
      throw new AppError(
        409,
        'CONFLICT',
        'RADIUS_PUBLIC_HOST is not set on this server, so routers do not know where to send RADIUS',
      );
    const appIp = rs.appIp ?? (isIPv4(t.host) ? t.host : null);
    if (!appIp)
      throw new AppError(409, 'CONFLICT', 'Set ROUTER_APP_IP on this server (CoA and pay page address)');
    const o = n.setup!.options;
    return renderSetupScript({
      header: [
        `Bharat Radius setup for "${n.name.replace(/[\r\n]/g, ' ')}" (${n.ip ?? ''}), generated ${new Date().toISOString()}.`,
        'Holds this router’s RADIUS secret: the one-line install deletes it after import.',
        'Re-running is safe: everything is tagged "isp-radius" and replaced. Rollback: Routers → Remove from router.',
      ],
      radiusIp: t.host,
      radiusSecret: this.crypto.decrypt(n.radiusSecret, secretAad(n._id)),
      authPort: t.authPort,
      acctPort: t.acctPort,
      srcAddress: n.ip ?? '',
      fallbackIp: o.fallback?.ip ?? '',
      fallbackSecret: o.fallback ? this.crypto.decrypt(o.fallback.secret, fallbackAad(n._id)) : '',
      fallbackAuthPort: o.fallback?.authPort ?? 1812,
      fallbackAcctPort: o.fallback?.acctPort ?? 1813,
      hotspotProfiles: o.hotspotProfiles,
      dhcpServers: o.dhcpServers,
      appIp,
      payPort: rs.payPort,
      apiIps: t.apiSourceIps,
      enableApi: true,
      apiUser: apiPassword ? API_USER : '',
      apiPassword: apiPassword ?? '',
      strictExpired: o.strictExpired,
      payDomains: this.payDomains(),
      reportUrl: `${this.base()}/api/v1/nas-setup/${token}/report`,
    });
  }

  /** New single-use link (any older one stops working) and the script it serves. */
  async issue(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof issueBody>,
  ): Promise<z.output<typeof issueView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    if (!n.ip) throw new AppError(409, 'CONFLICT', 'The router has no IP address');
    const token = randomBytes(32).toString('base64url');
    const options = this.options(n, b);
    const apiPassword = options.createApiUser ? randomBytes(18).toString('base64url') : null;
    const now = new Date();
    const setup: NonNullable<NasDeviceDoc['setup']> = {
      tokenHash: hash(token),
      issuedAt: now,
      issuedBy: ctx.userId.toHexString(),
      expiresAt: new Date(now.getTime() + LINK_TTL_MS),
      options,
      ...(apiPassword
        ? { pendingApi: { username: API_USER, password: this.crypto.encrypt(apiPassword, apiAad(id)) } }
        : {}),
    };
    const script = this.render({ ...n, setup }, token, apiPassword);
    const r = await this.nas
      .raw()
      .updateOne({ _id: id, tenantId: n.tenantId, status: { $ne: 'deleted' } }, { $set: { setup } });
    if (!r.matchedCount) throw notFound('Router');
    noteChange({
      after: {
        setup: {
          expiresAt: setup.expiresAt,
          hotspotProfiles: options.hotspotProfiles,
          dhcpServers: options.dhcpServers,
          strictExpired: options.strictExpired,
          createApiUser: options.createApiUser,
          fallbackIp: options.fallback?.ip ?? null,
        },
      },
      entityId: id,
    });
    const scriptUrl = `${this.base()}/api/v1/nas-setup/${token}`;
    return {
      command: oneLineCommand(scriptUrl),
      scriptUrl,
      expiresAt: setup.expiresAt.toISOString(),
      script,
      fileName: 'isp-radius-setup.rsc',
    };
  }

  /** Public: the router fetches its script once. */
  async script(token: string, req: FastifyRequest): Promise<string> {
    const now = new Date();
    const n = await this.nas.raw().findOneAndUpdate(
      {
        'setup.tokenHash': hash(token),
        'setup.expiresAt': { $gt: now },
        'setup.fetchedAt': { $exists: false },
        status: 'active',
      },
      { $set: { 'setup.fetchedAt': now, 'setup.fetchedFrom': req.ip } },
      { returnDocument: 'after' },
    );
    if (!n?.setup) throw gone();
    const apiPassword = n.setup.pendingApi
      ? this.crypto.decrypt(n.setup.pendingApi.password, apiAad(n._id))
      : null;
    await this.audit.record({
      tenantId: n.tenantId,
      actor: { id: `router:${n._id.toHexString()}`, type: 'router', name: n.name },
      action: 'nas.setup_fetch',
      entity: { type: 'nas', id: n._id.toHexString() },
      after: { from: req.ip },
      req,
    });
    return this.render(n, token, apiPassword);
  }

  /** Public: what the script found. Promotes the API login, fills RouterOS version and dashboard ports. */
  async report(token: string, b: z.output<typeof reportBody>, req: FastifyRequest) {
    const now = new Date();
    const n = await this.nas.raw().findOne({
      'setup.tokenHash': hash(token),
      'setup.issuedAt': { $gt: new Date(now.getTime() - REPORT_WINDOW_MS) },
      status: { $ne: 'deleted' },
    });
    if (!n?.setup) throw gone();
    const discovered: NasDiscovered = {
      at: now,
      seenFrom: req.ip,
      ...(b.identity ? { identity: b.identity } : {}),
      ...(b.version ? { version: b.version } : {}),
      ...(b.board ? { board: b.board } : {}),
      pools: b.pools,
      hotspotProfiles: b.hotspotProfiles,
      dhcpServers: b.dhcpServers,
      pppoeInterfaces: b.pppoeInterfaces,
      uplinks: b.uplinks,
      api: { port: b.apiPort, disabled: b.apiDisabled, openToAll: b.apiOpenToAll },
      apiSsl: { port: b.apiSslPort, disabled: b.apiSslDisabled, certificate: b.apiSslCertificate },
      natted: b.natted,
      apiEnabledByScript: b.apiEnabledByScript,
    };
    const set: Record<string, unknown> = { discovered, 'setup.reportedAt': now, updatedAt: now };
    const pending = n.setup.pendingApi;
    if (pending) {
      const ssl = b.apiDisabled && !b.apiSslDisabled && b.apiSslCertificate;
      set.api = {
        enabled: !b.apiDisabled || ssl,
        ...(n.api?.host ? { host: n.api.host } : {}),
        port: ssl ? b.apiSslPort : b.apiPort,
        tls: ssl,
        username: pending.username,
        password: pending.password,
      };
    }
    const major = /^\s*([67])\./.exec(b.version ?? '')?.[1] as '6' | '7' | undefined;
    if (major) set.routerOsVersion = major;
    if (!n.monitorPorts?.length) {
      const ports = [
        ...b.uplinks.slice(0, 1).map((i) => ({ interface: i, label: 'Uplink' })),
        ...b.pppoeInterfaces.slice(0, 1).map((i) => ({ interface: i, label: 'PPPoE' })),
      ].filter((p, i, a) => IFACE.test(p.interface) && a.findIndex((x) => x.interface === p.interface) === i);
      if (ports.length) set.monitorPorts = ports;
    }
    await this.nas
      .raw()
      .updateOne(
        { _id: n._id, 'setup.tokenHash': n.setup.tokenHash },
        { $set: set, $unset: { 'setup.tokenHash': '', 'setup.pendingApi': '' }, $inc: { version: 1 } },
      );
    this.live.pool.forget(n._id.toHexString());
    this.probed.delete(n._id.toHexString());
    await this.audit.record({
      tenantId: n.tenantId,
      actor: { id: `router:${n._id.toHexString()}`, type: 'router', name: n.name },
      action: 'nas.setup_report',
      entity: { type: 'nas', id: n._id.toHexString() },
      after: {
        from: req.ip,
        version: b.version ?? null,
        board: b.board ?? null,
        natted: b.natted,
        apiUser: !!pending,
      },
      req,
    });
    return { ok: true as const };
  }

  private async radiusStep(n: NasDeviceDoc): Promise<{ step: Step; warnings: string[] }> {
    const warnings: string[] = [];
    const label = 'Radius hears the router';
    const [health, pg] = await Promise.all([
      this.mongo.db.collection<NasHealthDoc>('nas_health').findOne({ _id: n._id }),
      this.sessions.pgTenant(n.tenantId).catch(() => null),
    ]);
    let last = health?.lastPacketAt ?? null;
    let badSecret = false;
    let suspect = false;
    let wrongSource: string | null = null;
    if (pg && n.ip) {
      const [h] = await this.radiusLog.routerHealth(pg.id, [n.ip]).catch(() => []);
      if (h?.lastAuthAt && (!last || new Date(h.lastAuthAt) > last)) last = new Date(h.lastAuthAt);
      badSecret = !!h?.badSecret;
      suspect = !!h?.suspectSecret;
      const from = n.discovered?.seenFrom;
      if (!last && from && from !== n.ip) {
        const r = await this.sessions
          .db()
          .query<{ n: string }>(
            `SELECT count(*) AS n FROM radius_events
              WHERE kind = 'unknown_client' AND src_ip = $1::inet AND minute > now() - interval '1 hour'`,
            [from],
          )
          .catch(() => ({ rows: [{ n: '0' }] }));
        if (Number(r.rows[0]?.n ?? 0) > 0) wrongSource = from;
      }
    }
    if (badSecret)
      return {
        step: {
          key: 'radius',
          state: 'fail',
          label,
          detail:
            'Packets arrive with the wrong secret. Run the setup again so the router gets the current one.',
        },
        warnings,
      };
    if (wrongSource)
      return {
        step: {
          key: 'radius',
          state: 'fail',
          label,
          detail: `The router sends Radius from ${wrongSource}, but it is registered as ${n.ip}. Edit the router’s IP to ${wrongSource}.`,
        },
        warnings,
      };
    if (suspect)
      warnings.push('Many “wrong password” rejects and no accepts in the last hour: check the secret.');
    if (last)
      return {
        step: { key: 'radius', state: 'ok', label, detail: `Last packet ${last.toISOString()}` },
        warnings,
      };
    return {
      step: {
        key: 'radius',
        state: n.setup?.reportedAt ? 'pending' : 'skip',
        label,
        detail: n.setup?.reportedAt
          ? 'Waiting for the first login or accounting packet (a customer connecting).'
          : null,
      },
      warnings,
    };
  }

  private async apiStep(n: NasDeviceDoc): Promise<Step> {
    const label = 'Panel reaches the router API';
    if (!n.api?.password)
      return {
        key: 'api',
        state: n.setup?.pendingApi ? 'pending' : 'skip',
        label,
        detail: n.setup?.pendingApi ? 'The script creates the login.' : 'No API login (live graphs off).',
      };
    const key = `${n._id.toHexString()}:${n.version}`;
    let hit = this.probed.get(key);
    if (!hit || Date.now() - hit.at > STATUS_PROBE_TTL_MS) {
      hit = { at: Date.now(), v: await this.live.heal(n).catch(() => null) };
      if (this.probed.size > 2000) this.probed.clear();
      this.probed.set(key, hit);
    }
    const c = hit.v;
    if (!c) return { key: 'api', state: 'fail', label, detail: 'The router API check failed' };
    return { key: 'api', state: c.ok ? 'ok' : 'fail', label, detail: c.message };
  }

  async status(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof statusView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    const s = n.setup;
    const d = n.discovered;
    const now = Date.now();
    const steps: Step[] = [
      {
        key: 'registered',
        state: n.radiusId != null ? 'ok' : 'pending',
        label: 'Radius knows the router',
        detail: n.radiusId != null ? null : 'Syncing to the Radius server (a few seconds).',
      },
      {
        key: 'script',
        state: s?.reportedAt
          ? 'ok'
          : s?.fetchedAt
            ? 'pending'
            : s && s.expiresAt.getTime() < now
              ? 'fail'
              : s
                ? 'pending'
                : 'skip',
        label: 'Setup ran on the router',
        detail: s?.reportedAt
          ? `Reported back ${s.reportedAt.toISOString()}`
          : s?.fetchedAt
            ? 'Script downloaded; waiting for it to finish and report back.'
            : s && s.expiresAt.getTime() < now
              ? 'The link expired before the router fetched it. Create a new one.'
              : s
                ? 'Paste the command into the router terminal.'
                : 'Not set up from the panel yet.',
      },
    ];
    const radius = await this.radiusStep(n);
    steps.push(radius.step);
    steps.push(await this.apiStep(n));
    steps.push({
      key: 'coa',
      state: s?.reportedAt ? 'ok' : 'skip',
      label: 'Router accepts disconnect / speed changes',
      detail: s?.reportedAt ? 'RADIUS incoming on port 3799, allowed from the app server only.' : null,
    });
    const warnings = [...radius.warnings];
    if (d?.natted)
      warnings.push(
        `${n.ip} is not an address on the router (it is behind NAT). Radius identifies it by the address packets arrive from: keep the panel IP equal to that public address.`,
      );
    if (d && d.seenFrom !== n.ip && !d.natted)
      warnings.push(
        `The router reached the panel from ${d.seenFrom}, not ${n.ip}. If Radius stays silent, that is the address to register.`,
      );
    if (d?.api.openToAll && !d.api.disabled)
      warnings.push(
        'The router’s api service is open to every address (Available From is empty). Consider limiting it to the panel’s IPs.',
      );
    if (d) {
      const plans = await this.mongo.db
        .collection<PlanDoc>('plans')
        .find({ tenantId: n.tenantId, ipPool: { $type: 'string' } }, { projection: { name: 1, ipPool: 1 } })
        .limit(500)
        .toArray();
      const missing = [...new Set(plans.map((p) => p.ipPool!).filter((p) => p && !d.pools.includes(p)))];
      if (missing.length)
        warnings.push(
          `Plans use IP pool${missing.length > 1 ? 's' : ''} ${missing.slice(0, 5).join(', ')} that ${missing.length > 1 ? 'are' : 'is'} not on this router; customers on ${missing.length > 1 ? 'them' : 'it'} get no address here.`,
        );
    }
    const done =
      steps.find((x) => x.key === 'radius')?.state === 'ok' && !steps.some((x) => x.state === 'fail');
    const o = s?.options;
    return {
      steps,
      warnings,
      done,
      setup: s
        ? {
            issuedAt: s.issuedAt.toISOString(),
            expiresAt: s.expiresAt.toISOString(),
            fetchedAt: s.fetchedAt?.toISOString() ?? null,
            reportedAt: s.reportedAt?.toISOString() ?? null,
          }
        : null,
      discovered: d
        ? {
            at: d.at.toISOString(),
            identity: d.identity ?? null,
            version: d.version ?? null,
            board: d.board ?? null,
            seenFrom: d.seenFrom,
            pools: d.pools,
            hotspotProfiles: d.hotspotProfiles,
            dhcpServers: d.dhcpServers,
            pppoeInterfaces: d.pppoeInterfaces,
            uplinks: d.uplinks,
            natted: d.natted,
          }
        : null,
      options: {
        hotspotProfiles: o?.hotspotProfiles ?? [],
        dhcpServers: o?.dhcpServers ?? [],
        strictExpired: o?.strictExpired ?? false,
        createApiUser: o?.createApiUser ?? true,
        fallbackIp: o?.fallback?.ip ?? null,
      },
    };
  }

  async removeScript(ctx: AuthContext, id: ObjectId) {
    await this.nas.doc(ctx, id, 'manage');
    return { script: renderRemoveScript() };
  }
}

type Id = { id: ObjectId };

@Controller()
export class RouterSetupController {
  constructor(@Inject(RouterSetupService) private readonly s: RouterSetupService) {}

  @Post('nas/:id/setup')
  @Endpoint({
    summary: 'One-line router install: single-use link (15 min) to a setup script with every value filled in',
    tags: ['nas'],
    audit: 'nas.setup_issue',
    permission: 'nas.write',
    params: idParams,
    body: issueBody,
    response: issueView,
  })
  issue(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof issueBody>) {
    return this.s.issue(ctx, p.id, b);
  }

  @Get('nas/:id/setup/status')
  @Endpoint({
    summary:
      'Setup checklist: script ran, Radius hears the router, API reachable, CoA; plus what the router has',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: statusView,
  })
  status(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.status(ctx, p.id);
  }

  @Get('nas/:id/setup/remove-script')
  @Endpoint({
    summary: 'Script that removes everything the setup added (paste into the router terminal)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: z.object({ script: z.string() }),
  })
  remove(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.removeScript(ctx, p.id);
  }

  @Get('nas-setup/:token')
  @Endpoint({
    auth: 'public',
    summary: 'Router: fetch its setup script (once, from the one-line install)',
    tags: ['nas'],
    params: tokenParams,
  })
  async script(@Param() p: { token: string }, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const text = await this.s.script(p.token, req);
    void reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(text);
  }

  @Post('nas-setup/:token/report')
  @Endpoint({
    auth: 'public',
    csrf: false,
    summary: 'Router: report version, API service, pools and ports after the setup script ran',
    tags: ['nas'],
    params: tokenParams,
    body: reportBody,
    response: z.object({ ok: z.literal(true) }),
  })
  report(@Param() p: { token: string }, @Body() b: z.output<typeof reportBody>, @Req() req: FastifyRequest) {
    return this.s.report(p.token, b, req);
  }
}
