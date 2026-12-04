import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { Body, Controller, Get, Inject, Injectable, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  type CoaLogDoc,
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
import { Outbox } from '../sync/outbox.js';
import { EgressService } from './egress.js';
import { NAS_SECRET, NasService } from './nas.js';
import { IFACE_NAME, RouterLiveService } from './router-live.js';
import {
  API_USER,
  oneLineCommand,
  PAY_GATEWAY_DOMAINS,
  renderRemoveScript,
  renderSetupScript,
  SETUP_FILE,
} from './routeros/setup-script.js';
import { ATTEMPT_MS, completedAt, setupState } from './setup-state.js';

/** The fetch link works once, for 15 minutes; the attempt (report) lasts ATTEMPT_MS. */
const LINK_TTL_MS = 15 * 60_000;
const VERIFY_EVERY_MS = 60_000;
/** A test CoA the workers have not answered by then is reported as not run. */
const COA_PROBE_STALE_MS = 2 * 60_000;

/** RouterOS names as the script quotes them; no quotes or backslashes. */
const rosName = z.string().regex(/^[^"\\$\r\n]{1,64}$/, 'not a RouterOS name');

const issueBody = z.object({
  hotspotProfiles: z.array(rosName).max(20).optional(),
  dhcpServers: z.array(rosName).max(20).optional(),
  strictExpired: z.boolean().optional(),
  /** Create the read-only API user isp-radius-api and use it for live graphs (default: yes). */
  createApiUser: z.boolean().optional(),
  /** Encrypted API: api-ssl gets a self-signed certificate if it has none and is turned on for the panel (default: yes). */
  apiTls: z.boolean().optional(),
  /** Admin decision: allow the unencrypted api (turned on for the panel IPs if off). Default: no. */
  allowPlainApi: z.boolean().optional(),
  /** Old RADIUS as fallback during migration; null removes it. The secret may be left out only to keep the saved one for the same IP. */
  fallback: z
    .object({
      ip: z.ipv4(),
      secret: NAS_SECRET.optional(),
      authPort: z.number().int().min(1).max(65535).default(1812),
      acctPort: z.number().int().min(1).max(65535).default(1813),
    })
    .nullable()
    .optional(),
});

const issueView = z.object({
  /** Paste into the router terminal (Winbox → New Terminal, or SSH). Verified HTTPS download. */
  command: z.string(),
  scriptUrl: z.string(),
  expiresAt: z.string(),
  /** The same script, for routers that cannot verify the panel's certificate: upload as a file and /import it. */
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
  /** Radius hears the router, nothing failed and no attempt is still running. */
  done: z.boolean(),
  /** Something is still expected to change (attempt running, test CoA queued): keep polling. */
  waiting: z.boolean(),
  /** Last time the router was set up from the panel (kept across new links). */
  completedAt: z.string().nullable(),
  /** The current / last setup attempt. */
  attempt: z
    .object({
      state: z.enum(['active', 'reported', 'expired']),
      link: z.enum(['unused', 'used', 'expired']),
      issuedAt: z.string(),
      linkExpiresAt: z.string(),
      attemptExpiresAt: z.string(),
      fetchedAt: z.string().nullable(),
      reportedAt: z.string().nullable(),
      errors: z.array(z.string()),
    })
    .nullable(),
  /** Connectivity (an authenticated reply) is not the same as a disconnect that worked. */
  coa: z.object({
    connectivity: z.enum(['verified', 'failed', 'unknown']),
    lastOperation: z.enum(['ack', 'nak', 'timeout']).nullable(),
    lastAt: z.string().nullable(),
    probe: z.enum(['none', 'queued', 'ack', 'nak', 'timeout', 'error', 'stale']),
  }),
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
    apiTls: z.boolean(),
    allowPlainApi: z.boolean(),
    fallbackIp: z.string().nullable(),
  }),
});

const verifyView = z.object({
  api: z
    .object({
      ok: z.boolean(),
      message: z.string(),
      step: z.enum(['service', 'allowList', 'firewall', 'login']).nullable(),
      /** A different working port / TLS was saved. */
      saved: z.boolean(),
      /** The login the setup script created was taken into use. */
      promoted: z.boolean(),
    })
    .nullable(),
  /** Why the API was not tested. */
  apiSkipped: z.string().nullable(),
  coaProbe: z.literal('queued'),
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
  /** Script sections that failed, comma separated ("radius,firewall,"). */
  errors: z.string().max(300).default(''),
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
const SECTIONS = /^[a-z-]{1,20}$/;
const gone = () =>
  new AppError(
    410,
    'LINK_EXPIRED',
    'This setup link has expired or was used. Create a new one in the panel.',
  );
const transport = (a: { port: number; tls: boolean } | undefined | null) =>
  a ? { port: a.port, tls: a.tls } : null;

type Step = z.output<typeof statusView>['steps'][number];

@Injectable()
export class RouterSetupService {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(NasService) private readonly nas: NasService,
    @Inject(RouterLiveService) private readonly live: RouterLiveService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(RadiusLogService) private readonly radiusLog: RadiusLogService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(EgressService) private readonly egress: EgressService,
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

  private appIp(): string | null {
    const t = this.config.radiusTarget.host;
    return this.config.routerSetup.appIp ?? (t && isIPv4(t) ? t : null);
  }

  /** Addresses CoA may come from: configured, else the app IP plus the outbound IPs (F2). */
  coaSources(): string[] {
    const rs = this.config.routerSetup;
    if (rs.coaSourceIps.length) return rs.coaSourceIps;
    const app = this.appIp();
    return [...new Set([...(app ? [app] : []), ...this.config.radiusTarget.apiSourceIps])];
  }

  private options(n: NasDeviceDoc, b: z.output<typeof issueBody>): NasSetupOptions {
    const prev = n.setup?.options;
    let fallback = prev?.fallback;
    if (b.fallback === null) fallback = undefined;
    else if (b.fallback) {
      // A new IP needs its secret: an IP change is never applied with the old secret, nor dropped (F11).
      if (!b.fallback.secret && prev?.fallback?.ip !== b.fallback.ip)
        throw new AppError(400, 'VALIDATION_FAILED', 'Enter the fallback Radius secret for the new IP', {
          fields: { 'fallback.secret': 'Required for a new IP' },
        });
      fallback = {
        ip: b.fallback.ip,
        secret: b.fallback.secret
          ? this.crypto.encrypt(b.fallback.secret, fallbackAad(n._id))
          : prev!.fallback!.secret,
        authPort: b.fallback.authPort,
        acctPort: b.fallback.acctPort,
      };
    }
    // An existing unencrypted login is the admin's earlier decision: keep it working (F4).
    const legacyPlain = n.api?.enabled === true && n.api.tls === false;
    return {
      hotspotProfiles: b.hotspotProfiles ?? prev?.hotspotProfiles ?? [],
      dhcpServers: b.dhcpServers ?? prev?.dhcpServers ?? [],
      strictExpired: b.strictExpired ?? prev?.strictExpired ?? false,
      createApiUser: b.createApiUser ?? prev?.createApiUser ?? true,
      apiTls: b.apiTls ?? prev?.apiTls ?? true,
      allowPlainApi: b.allowPlainApi ?? prev?.allowPlainApi ?? legacyPlain,
      ...(fallback ? { fallback } : {}),
    };
  }

  /** Every value the router needs is checked here, before a script exists (F3). */
  private render(n: NasDeviceDoc, token: string, apiPassword: string | null) {
    const { radiusTarget: t, routerSetup: rs } = this.config;
    if (!t.host)
      throw new AppError(
        409,
        'CONFLICT',
        'RADIUS_PUBLIC_HOST is not set on this server, so routers do not know where to send RADIUS',
      );
    if (!isIPv4(t.host))
      throw new AppError(
        409,
        'CONFLICT',
        `RADIUS_PUBLIC_HOST is "${t.host}": routers need an IPv4 address for /radius. Set it to the server's public IP.`,
      );
    const appIp = this.appIp();
    if (!appIp) throw new AppError(409, 'CONFLICT', 'Set ROUTER_APP_IP on this server (pay page address)');
    if (!n.ip || !isIPv4(n.ip)) throw new AppError(409, 'CONFLICT', 'The router needs an IPv4 address');
    const o = n.setup!.options;
    return renderSetupScript({
      header: [
        `Bharat Radius setup for "${n.name.replace(/[\r\n]/g, ' ')}" (${n.ip}), generated ${new Date().toISOString()}.`,
        'Holds this router’s RADIUS secret: the one-line install deletes it, also when the import fails.',
        'Re-running is safe: new entries are added before the old isp-radius ones are removed; a failed section keeps its previous config.',
      ],
      radiusIp: t.host,
      radiusSecret: this.crypto.decrypt(n.radiusSecret, secretAad(n._id)),
      authPort: t.authPort,
      acctPort: t.acctPort,
      srcAddress: n.ip,
      fallbackIp: o.fallback?.ip ?? '',
      fallbackSecret: o.fallback ? this.crypto.decrypt(o.fallback.secret, fallbackAad(n._id)) : '',
      fallbackAuthPort: o.fallback?.authPort ?? 1812,
      fallbackAcctPort: o.fallback?.acctPort ?? 1813,
      hotspotProfiles: o.hotspotProfiles,
      dhcpServers: o.dhcpServers,
      appIp,
      payPort: rs.payPort,
      coaIps: this.coaSources(),
      apiIps: t.apiSourceIps,
      apiTls: o.apiTls ?? true,
      enablePlainApi: o.allowPlainApi ?? false,
      apiUser: apiPassword ? API_USER : '',
      apiPassword: apiPassword ?? '',
      strictExpired: o.strictExpired,
      payDomains: this.payDomains(),
      reportUrl: `${this.base()}/api/v1/nas-setup/${token}/report`,
    });
  }

  /**
   * The managed login's password: the one already in use (or already pending), so a re-run, a second link or a
   * report that never arrives cannot leave the router and the panel on different passwords (F5).
   */
  private apiPassword(n: NasDeviceDoc): string {
    if (n.api?.username === API_USER && n.api.password)
      return this.crypto.decrypt(n.api.password, apiAad(n._id));
    if (n.setup?.pendingApi) return this.crypto.decrypt(n.setup.pendingApi.password, apiAad(n._id));
    return randomBytes(18).toString('base64url');
  }

  /** New single-use link (any older one stops working); the router's earlier setup stays recorded (F6). */
  async issue(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof issueBody>,
  ): Promise<z.output<typeof issueView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    if (!n.ip) throw new AppError(409, 'CONFLICT', 'The router has no IP address');
    if (this.config.NODE_ENV === 'production' && !this.config.PUBLIC_BASE_URL.startsWith('https://'))
      throw new AppError(
        409,
        'CONFLICT',
        'PUBLIC_BASE_URL must be https: the setup script carries the secret (F8)',
      );
    const token = randomBytes(32).toString('base64url');
    const options = this.options(n, b);
    const apiPassword = options.createApiUser ? this.apiPassword(n) : null;
    const now = new Date();
    const prevDone = completedAt(n.setup);
    const set = {
      'setup.tokenHash': hash(token),
      'setup.issuedAt': now,
      'setup.issuedBy': ctx.userId.toHexString(),
      'setup.expiresAt': new Date(now.getTime() + LINK_TTL_MS),
      'setup.options': options,
      ...(prevDone ? { 'setup.completedAt': prevDone } : {}),
      ...(apiPassword
        ? {
            'setup.pendingApi': {
              username: API_USER,
              password: this.crypto.encrypt(apiPassword, apiAad(id)),
            },
          }
        : {}),
    };
    const setup = {
      ...n.setup,
      tokenHash: set['setup.tokenHash'],
      issuedAt: now,
      issuedBy: set['setup.issuedBy'],
      expiresAt: set['setup.expiresAt'],
      options,
    };
    const script = this.render({ ...n, setup }, token, apiPassword);
    const r = await this.nas.raw().updateOne(
      { _id: id, tenantId: n.tenantId, status: { $ne: 'deleted' } },
      {
        $set: set,
        $unset: {
          'setup.fetchedAt': '',
          'setup.fetchedFrom': '',
          'setup.reportedAt': '',
          'setup.errors': '',
          ...(apiPassword ? {} : { 'setup.pendingApi': '' }),
        },
      },
    );
    if (!r.matchedCount) throw notFound('Router');
    noteChange({
      after: {
        setup: {
          expiresAt: set['setup.expiresAt'],
          hotspotProfiles: options.hotspotProfiles,
          dhcpServers: options.dhcpServers,
          strictExpired: options.strictExpired,
          createApiUser: options.createApiUser,
          apiTls: options.apiTls,
          allowPlainApi: options.allowPlainApi,
          fallbackIp: options.fallback?.ip ?? null,
        },
        // The response carries these in the script; the values themselves are never logged (F10).
        revealed: [
          'radiusSecret',
          ...(apiPassword ? ['apiPassword'] : []),
          ...(options.fallback ? ['fallbackSecret'] : []),
        ],
      },
      entityId: id,
    });
    const scriptUrl = `${this.base()}/api/v1/nas-setup/${token}`;
    return {
      command: oneLineCommand(scriptUrl),
      scriptUrl,
      expiresAt: set['setup.expiresAt'].toISOString(),
      script,
      fileName: SETUP_FILE,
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
    const text = this.render(n, token, apiPassword);
    await this.audit.record({
      tenantId: n.tenantId,
      actor: { id: `router:${n._id.toHexString()}`, type: 'router', name: n.name },
      action: 'nas.setup_fetch',
      entity: { type: 'nas', id: n._id.toHexString() },
      after: { from: req.ip },
      req,
    });
    return text;
  }

  /** Public: what the script found. Promotes the API login, fills RouterOS version and dashboard ports. */
  async report(token: string, b: z.output<typeof reportBody>, req: FastifyRequest) {
    const now = new Date();
    const n = await this.nas.raw().findOne({
      'setup.tokenHash': hash(token),
      'setup.issuedAt': { $gt: new Date(now.getTime() - ATTEMPT_MS) },
      status: { $ne: 'deleted' },
    });
    if (!n?.setup) throw gone();
    const errors = b.errors
      .split(',')
      .map((x) => x.trim())
      .filter((x) => SECTIONS.test(x));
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
      errors,
    };
    const set: Record<string, unknown> = {
      discovered,
      'setup.reportedAt': now,
      'setup.completedAt': now,
      'setup.errors': errors,
      updatedAt: now,
    };
    const pending = n.setup.pendingApi;
    const o = n.setup.options;
    let api: NasDeviceDoc['api'] | null = null;
    if (pending && !errors.includes('api-user')) {
      // Encrypted when api-ssl has a certificate; plain only when the admin allowed it (F4).
      const tlsUp = !b.apiSslDisabled && b.apiSslCertificate;
      const plainUp = !b.apiDisabled && (o.allowPlainApi ?? false);
      api = {
        enabled: tlsUp || plainUp,
        ...(n.api?.host ? { host: n.api.host } : {}),
        port: tlsUp || !plainUp ? b.apiSslPort : b.apiPort,
        tls: tlsUp || !plainUp,
        username: pending.username,
        password: pending.password,
      };
      set.api = api;
    }
    const major = /^\s*([67])\./.exec(b.version ?? '')?.[1] as '6' | '7' | undefined;
    if (major) set.routerOsVersion = major;
    let monitorPorts: { interface: string; label: string }[] | null = null;
    if (!n.monitorPorts?.length) {
      monitorPorts = [
        ...b.uplinks.slice(0, 1).map((i) => ({ interface: i, label: 'Uplink' })),
        ...b.pppoeInterfaces.slice(0, 1).map((i) => ({ interface: i, label: 'PPPoE' })),
      ].filter(
        (p, i, a) => IFACE_NAME.test(p.interface) && a.findIndex((x) => x.interface === p.interface) === i,
      );
      if (monitorPorts.length) set.monitorPorts = monitorPorts;
    }
    // One report per attempt: a concurrent or replayed report finds the token gone and gets 410 (F9).
    const u = await this.nas.raw().updateOne(
      { _id: n._id, 'setup.tokenHash': n.setup.tokenHash },
      {
        $set: set,
        $unset: { 'setup.tokenHash': '', 'setup.pendingApi': '' },
        $inc: { version: 1 },
      },
    );
    if (u.modifiedCount !== 1) throw gone();
    this.live.pool.forget(n._id.toHexString());
    await this.audit.record({
      tenantId: n.tenantId,
      actor: { id: `router:${n._id.toHexString()}`, type: 'router', name: n.name },
      action: 'nas.setup_report',
      entity: { type: 'nas', id: n._id.toHexString() },
      // Transport and ports only: never passwords, secrets or the token (F10).
      before: {
        api: n.api ? { ...transport(n.api), enabled: n.api.enabled, username: n.api.username } : null,
        routerOsVersion: n.routerOsVersion ?? null,
        monitorPorts: n.monitorPorts ?? [],
      },
      after: {
        from: req.ip,
        version: b.version ?? null,
        board: b.board ?? null,
        natted: b.natted,
        errors,
        api: api ? { ...transport(api), enabled: api.enabled, username: api.username } : 'unchanged',
        routerOsVersion: major ?? n.routerOsVersion ?? null,
        monitorPorts: monitorPorts ?? 'unchanged',
      },
      req,
    });
    return { ok: true as const };
  }

  /**
   * Explicit re-test (POST, nas.write, audited, one per minute per router): the API with the saved login (or the
   * one the script created), and a test CoA sent by the workers, the same path and address real CoA uses (F1, F2).
   */
  async verify(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof verifyView>> {
    const n0 = await this.nas.doc(ctx, id, 'manage');
    const now = new Date();
    const n = await this.nas.raw().findOneAndUpdate(
      {
        _id: id,
        tenantId: n0.tenantId,
        status: 'active',
        $or: [
          { verifyAt: { $exists: false } },
          { verifyAt: { $lt: new Date(now.getTime() - VERIFY_EVERY_MS) } },
        ],
      },
      { $set: { verifyAt: now } },
      { returnDocument: 'after' },
    );
    if (!n)
      throw new AppError(
        429,
        'TOO_MANY_ATTEMPTS',
        'A check ran less than a minute ago. Try again shortly.',
        undefined,
        {
          'retry-after': '60',
        },
      );

    let api: z.output<typeof verifyView>['api'] = null;
    let apiSkipped: string | null = null;
    const pending = n.setup?.pendingApi;
    const managedOrNone = !n.api?.password || n.api.username === API_USER;
    if (n.api?.password && n.api.enabled) {
      const c = await this.live.retest(n);
      api = c ? { ok: c.ok, message: c.message, step: c.step, saved: c.saved, promoted: false } : null;
    } else if (n.api?.password && !n.api.enabled) {
      apiSkipped = 'Live graphs are turned off for this router.';
    } else if (!pending) {
      apiSkipped = 'No API login.';
    }
    // The login the script made (file-upload path, or a report that never arrived): take it into use once it works.
    if (pending && managedOrNone && !(api?.ok ?? false) && n.api?.enabled !== false) {
      const pw = this.crypto.decrypt(pending.password, apiAad(n._id));
      const tls = !(n.setup?.options.allowPlainApi ?? false);
      const c = await this.live.check(n, pending.username, pw, {
        port: n.api?.port ?? (tls ? 8729 : 8728),
        tls,
      });
      api = { ok: c.ok, message: c.message, step: c.step, saved: false, promoted: false };
      if (c.ok) {
        const next = {
          enabled: true,
          ...(n.api?.host ? { host: n.api.host } : {}),
          port: c.port!,
          tls: c.tls!,
          username: pending.username,
          password: pending.password,
        };
        const u = await this.nas
          .raw()
          .updateOne(
            { _id: n._id, version: n.version, 'setup.pendingApi.password': pending.password },
            { $set: { api: next, updatedAt: now }, $unset: { 'setup.pendingApi': '' }, $inc: { version: 1 } },
          );
        if (u.modifiedCount === 1) {
          api = { ...api, saved: true, promoted: true };
          this.live.pool.forget(n._id.toHexString());
          noteChange({
            before: { api: n.api ? { ...transport(n.api), username: n.api.username } : null },
            after: { api: { ...transport(next), username: next.username, promoted: true } },
            entityId: n._id,
          });
        }
      }
      this.live.noteHealth(
        n._id,
        c.ok ? { ok: true } : { ok: false, kind: c.kind ?? 'offline', message: c.message },
      );
    }

    await this.outbox.tx(async (session) => {
      await this.nas
        .raw()
        .updateOne({ _id: n._id }, { $set: { coaProbe: { requestedAt: now } } }, { session });
      await this.outbox.enqueue(session, n.tenantId, 'nas', n._id, undefined, { coaProbe: true });
    });
    noteChange({
      after: { coaProbe: 'queued', api: api ? { ok: api.ok, saved: api.saved } : apiSkipped },
      entityId: n._id,
    });
    return { api, apiSkipped, coaProbe: 'queued' };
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
      const lastAuth = h?.lastAuthAt ? new Date(h.lastAuthAt) : null;
      if (lastAuth && (!last || lastAuth > last)) last = lastAuth;
      // Only wrong-secret packets newer than the last setup and the last accepted login count (F6).
      const bad = h?.badSecret ? new Date(h.badSecret.lastSeen) : null;
      const since = completedAt(n.setup);
      badSecret = !!bad && (!since || bad > since) && (!lastAuth || bad > lastAuth);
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
        state: completedAt(n.setup) ? 'pending' : 'skip',
        label,
        detail: completedAt(n.setup)
          ? 'Waiting for the first login or accounting packet (a customer connecting).'
          : null,
      },
      warnings,
    };
  }

  /** Stored results only: opening the page never touches the router (F1). */
  private apiStep(n: NasDeviceDoc): Step {
    const label = 'Panel reaches the router API';
    const pending = n.setup?.pendingApi;
    if (!n.api?.password)
      return {
        key: 'api',
        state: pending ? 'pending' : 'skip',
        label,
        detail: pending
          ? 'The script creates a read-only login. After it ran, Re-test takes it into use.'
          : 'No API login (live graphs off).',
      };
    if (!n.api.enabled) return { key: 'api', state: 'skip', label, detail: 'Live graphs are turned off.' };
    const h = n.apiHealth;
    const how = n.api.tls ? 'api-ssl (encrypted, router identity not verified)' : 'api (unencrypted)';
    if (!h)
      return {
        key: 'api',
        state: 'pending',
        label,
        detail: `Not tested yet. Saved: ${how} on port ${n.api.port}.`,
      };
    if (h.ok) return { key: 'api', state: 'ok', label, detail: `Connected via ${how} on port ${n.api.port}` };
    return { key: 'api', state: 'fail', label, detail: h.message ?? 'The router API did not answer' };
  }

  /** Real CoA results (coa_log) and the last test CoA; connectivity is reported apart from outcome (F2). */
  private async coaStep(n: NasDeviceDoc): Promise<{ step: Step; coa: z.output<typeof statusView>['coa'] }> {
    const label = 'Router answers disconnect / speed-change requests';
    const logs = n.ip
      ? await this.mongo.db
          .collection<CoaLogDoc>('coa_log')
          .find(
            {
              tenantId: n.tenantId,
              nasIp: n.ip,
              createdAt: { $gt: new Date(Date.now() - 7 * 86_400_000) },
              result: { $in: ['ack', 'nak', 'timeout'] },
            },
            { projection: { result: 1, createdAt: 1, errorCause: 1 } },
          )
          .sort({ createdAt: -1 })
          .limit(20)
          .toArray()
      : [];
    const p = n.coaProbe;
    const probe: z.output<typeof statusView>['coa']['probe'] = !p
      ? 'none'
      : p.at && p.at >= p.requestedAt
        ? (p.result ?? 'error')
        : Date.now() - p.requestedAt.getTime() > COA_PROBE_STALE_MS
          ? 'stale'
          : 'queued';
    const last = logs[0] ?? null;
    const answered = logs.find((l) => l.result !== 'timeout');
    const probeAt = p?.at?.getTime() ?? 0;
    const probeNewer = probeAt > (last?.createdAt.getTime() ?? 0);
    const connectivity: 'verified' | 'failed' | 'unknown' =
      probeNewer && (probe === 'ack' || probe === 'nak')
        ? 'verified'
        : probeNewer && (probe === 'timeout' || probe === 'error')
          ? 'failed'
          : answered
            ? 'verified'
            : last
              ? 'failed'
              : probe === 'ack' || probe === 'nak'
                ? 'verified'
                : probe === 'timeout' || probe === 'error'
                  ? 'failed'
                  : 'unknown';
    const coa = {
      connectivity,
      lastOperation: (last?.result as 'ack' | 'nak' | 'timeout' | undefined) ?? null,
      lastAt: last?.createdAt.toISOString() ?? null,
      probe,
    };
    const sources = this.coaSources().join(', ') || 'this server’s outbound IP';
    let step: Step;
    if (probe === 'queued')
      step = {
        key: 'coa',
        state: 'pending',
        label,
        detail: 'Test request sent; waiting for the router’s reply.',
      };
    else if (connectivity === 'verified')
      step = {
        key: 'coa',
        state: 'ok',
        label,
        detail:
          last?.result === 'ack'
            ? `Working: the last real request was applied (${last.createdAt.toISOString()}).`
            : 'Reachable: the router sent an authenticated reply. This proves the path and secret, not a completed disconnect.',
      };
    else if (connectivity === 'failed')
      step = {
        key: 'coa',
        state: 'fail',
        label,
        detail:
          probe === 'error' && probeNewer
            ? `The test could not be sent: ${p?.message ?? 'error'}`
            : `No reply on UDP ${n.coaPort}. The router must accept CoA from ${sources} (run the setup again), and this server’s outbound IP must be one of them (ROUTER_COA_SOURCE_IPS).`,
      };
    else if (probe === 'stale')
      step = {
        key: 'coa',
        state: 'warn',
        label,
        detail: 'The workers did not run the test. Check that isp-workers is up.',
      };
    else
      step = {
        key: 'coa',
        state: completedAt(n.setup) ? 'pending' : 'skip',
        label,
        detail: completedAt(n.setup) ? 'Not tested yet: Re-test sends a harmless test request.' : null,
      };
    return { step, coa };
  }

  async status(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof statusView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    const s = n.setup;
    const d = n.discovered;
    const now = Date.now();
    const state = setupState(s, now);
    const done0 = completedAt(s);
    const active = state === 'pending';
    const attempt = s
      ? {
          state: (s.reportedAt ? 'reported' : active ? 'active' : 'expired') as
            'active' | 'reported' | 'expired',
          link: (s.fetchedAt ? 'used' : s.expiresAt.getTime() < now ? 'expired' : 'unused') as
            'unused' | 'used' | 'expired',
          issuedAt: s.issuedAt.toISOString(),
          linkExpiresAt: s.expiresAt.toISOString(),
          attemptExpiresAt: new Date(s.issuedAt.getTime() + ATTEMPT_MS).toISOString(),
          fetchedAt: s.fetchedAt?.toISOString() ?? null,
          reportedAt: s.reportedAt?.toISOString() ?? null,
          errors: s.errors ?? [],
        }
      : null;
    const scriptStep = ((): Step => {
      const label = 'Setup ran on the router';
      if (!attempt)
        return {
          key: 'script',
          state: 'skip',
          label,
          detail: 'Not set up from the panel (configured by hand, or not yet).',
        };
      if (attempt.state === 'reported')
        return attempt.errors.length
          ? {
              key: 'script',
              state: 'warn',
              label,
              detail: `Ran with errors in: ${attempt.errors.join(', ')}. Those parts kept their previous config; fix and run again.`,
            }
          : { key: 'script', state: 'ok', label, detail: `Reported back ${attempt.reportedAt}` };
      if (attempt.state === 'active')
        return {
          key: 'script',
          state: 'pending',
          label,
          detail:
            attempt.link === 'used'
              ? 'Script downloaded; waiting for it to finish and report back.'
              : attempt.link === 'expired'
                ? `The command expired unused. A downloaded file can still run until ${attempt.attemptExpiresAt}.`
                : 'Paste the command into the router terminal.',
        };
      return done0
        ? {
            key: 'script',
            state: 'warn',
            label,
            detail: `The last setup attempt never reported back; the router keeps its earlier setup (${done0.toISOString()}).`,
          }
        : {
            key: 'script',
            state: 'fail',
            label,
            detail:
              'The setup never reported back. If it ran from a file, Re-test; otherwise create a new command.',
          };
    })();
    const steps: Step[] = [
      {
        key: 'registered',
        state: n.radiusId != null ? 'ok' : 'pending',
        label: 'Radius knows the router',
        detail: n.radiusId != null ? null : 'Syncing to the Radius server (a few seconds).',
      },
      scriptStep,
    ];
    const radius = await this.radiusStep(n);
    steps.push(radius.step);
    steps.push(this.apiStep(n));
    const coa = await this.coaStep(n);
    steps.push(coa.step);
    const warnings = [...radius.warnings];
    if (n.api?.enabled && n.api.password && n.api.tls === false)
      warnings.push('The router API connection is unencrypted (an admin allowed plain api). Prefer api-ssl.');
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
    const e = this.egress.peek();
    if (e?.ip && !this.coaSources().includes(e.ip))
      warnings.push(
        `This server now connects out from ${e.ip}, which routers do not accept CoA from (${this.coaSources().join(', ')}). Add it to ROUTER_COA_SOURCE_IPS and run the setup again.`,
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
      steps.find((x) => x.key === 'radius')?.state === 'ok' &&
      !steps.some((x) => x.state === 'fail') &&
      !active;
    const o = s?.options;
    return {
      steps,
      warnings,
      done,
      waiting: active || coa.coa.probe === 'queued' || n.radiusId == null,
      completedAt: done0?.toISOString() ?? null,
      attempt,
      coa: coa.coa,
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
        apiTls: o?.apiTls ?? true,
        allowPlainApi: o?.allowPlainApi ?? (n.api?.enabled === true && n.api.tls === false),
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
      'Setup checklist (read-only, stored results): script ran, Radius hears the router, API, CoA; what the router has',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: statusView,
  })
  status(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.status(ctx, p.id);
  }

  @Post('nas/:id/setup/verify')
  @Endpoint({
    summary:
      'Re-test the router: API login (saves a working port, never enables or downgrades) and a test CoA from the workers',
    tags: ['nas'],
    audit: 'nas.setup_verify',
    permission: 'nas.write',
    params: idParams,
    response: verifyView,
  })
  verify(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.verify(ctx, p.id);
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
