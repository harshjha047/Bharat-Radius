import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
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
  type NasApiPush,
  type NasManualConfig,
  type NasReady,
  type NasSetupOptions,
  type PlanDoc,
  type ResellerDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import { AuditService } from '../audit/audit.js';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { actorOf } from '../auth/context.js';
import { RateLimiter } from '../auth/rate-limit.js';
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
  enrollCommand,
  oneLineCommand,
  rosString,
  PAY_GATEWAY_DOMAINS,
  renderRemoveScript,
  renderSetupScript,
  SETUP_FILE,
  importCommand,
  LEFTOVER_CLEANUP,
} from './routeros/setup-script.js';
import { RouterOsConnection, RouterOsError } from './routeros/client.js';
import { renderGuidedV6 } from './routeros/guided-v6.js';
import {
  connectForPush,
  mustUseTls,
  pushMessage,
  pushSetup,
  PushError,
  hasControl,
  type PushConn,
  type PushResult,
} from './routeros/push.js';
import { READY_READS, readyOf, readyView } from './ready.js';
import { RouterReadyService } from './router-ready.js';
import {
  ATTEMPT_MS,
  COA_PROBE_STALE_MS,
  attemptState,
  cancelledThis,
  completedAt,
  configCheck,
  configMethod,
  confirmedThis,
  connectionSecurity,
  criticalErrors,
  linkWarnings,
  manualConfigCheck,
  manualOutcome,
  manualProbeId,
  pushOutcome,
  setupState,
  supersededAttempt,
} from './setup-state.js';

/** The fetch link works once, for 15 minutes; the attempt (report) lasts ATTEMPT_MS. */
const LINK_TTL_MS = 15 * 60_000;
const VERIFY_EVERY_MS = 60_000;
/**
 * Automatic verification: tries and the wait before each retry (bounded; CHR-005). no-report starts when the link is
 * issued (one-line install or file upload) and ends ~1.5 h later, inside the attempt's ATTEMPT_MS.
 */
const AUTO_TRIES = { report: 5, 'no-report': 8 } as const;
const AUTO_BACKOFF_MS = {
  report: [15_000, 30_000, 60_000, 120_000],
  'no-report': [120_000, 300_000, 600_000, 900_000, 900_000, 1_200_000, 1_200_000],
};
/** First check of an attempt that has not reported. */
const NO_REPORT_DELAY_MS = 3 * 60_000;
/** For tests: the automatic verification schedule. */
export const AUTO_VERIFY = {
  tries: AUTO_TRIES,
  backoffMs: AUTO_BACKOFF_MS,
  firstDelayMs: NO_REPORT_DELAY_MS,
};
/** A running job not finished by then (crashed instance) may be claimed again. */
const AUTO_RECLAIM_MS = 5 * 60_000;
const AUTO_TICK_MS = 10_000;
/**
 * Writes of automatic verification for an attempt: never once it is cancelled or a manual verification started after
 * it was issued (a delayed job cannot overwrite a manual result).
 */
const autoGuard = (issuedAt: Date) => ({
  'setup.cancelledAt': { $exists: false },
  'manualConfig.requestedAt': { $not: { $gte: issuedAt } },
});

/** RouterOS names as the script quotes them; no quotes or backslashes. */
export const rosName = z.string().regex(/^[^"\\$\r\n]{1,64}$/, 'not a RouterOS name');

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
  /**
   * Admin decision: limit api / api-ssl services that are open to every address to the panel's IPs. Other API tools
   * (Winbox is not affected) then stop working from elsewhere. Default: no (only the panel's own login is limited).
   */
  restrictApiService: z.boolean().optional(),
  /** Admin decision: let the panel's API login write, so IP pools saved in the panel are created on the router. */
  managePools: z.boolean().optional(),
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
  /** For the file upload: import, then delete the file whether the import worked or not. */
  importCommand: z.string(),
  /** Removes leftover setup files (they hold the secret), e.g. after a power cut during the import. */
  cleanupCommand: z.string(),
  /** The link host as routers will see it (loopback, private address …). */
  warnings: z.array(z.string()),
});

/** RouterOS v6 guided setup: the admin's choices (the rest comes from the tenant's and router's settings). */
const guidedBody = z.object({
  /** Explicit consent to the unencrypted api. Default: the saved choice, else no (api-ssl). */
  allowPlainApi: z.boolean().optional(),
  /** Limit an API service open to every address to the panel's IPs. Default: the saved choice, else no. */
  restrictApiService: z.boolean().optional(),
  /** The router's API service port, when it is not the standard one (8729 api-ssl, 8728 api). */
  apiPort: z.number().int().min(1).max(65535).optional(),
  /** Hotspot profiles and DHCP servers to connect to RADIUS: a step each. Default: none (nothing is switched). */
  hotspotProfiles: z.array(rosName).max(20).optional(),
  dhcpServers: z.array(rosName).max(20).optional(),
});
/** One-click setup: the engineer's API login, used for this request only (never stored, logged or returned). */
const pushBody = z.object({
  username: z
    .string()
    .min(1)
    .max(64)
    .refine((u) => !hasControl(u), 'no control characters'),
  password: z.string().min(1).max(128),
  /** Optional ("More"): the router's API port; blank = 8729 encrypted, then 8728. */
  port: z.number().int().min(1).max(65535).optional(),
});
const pushView = z.object({
  id: z.string(),
  /** configured: every step applied and the panel's own user logged in. */
  state: z.enum(['configured', 'failed']),
  at: z.string(),
  username: z.string(),
  routerOs: z.string().nullable(),
  /** The transport the push used (unencrypted is never described as secure). */
  transport: z.object({ port: z.number(), tls: z.boolean(), security: z.string() }).nullable(),
  /** TLS was tried first and ended with this error kind (null: TLS worked, or was not reached). */
  tlsTried: z.object({ port: z.number(), kind: z.string() }).nullable(),
  /** The unencrypted api was used after TLS failed. */
  plainUsed: z.boolean(),
  attempts: z.array(z.object({ port: z.number(), tls: z.boolean(), kind: z.string() })),
  steps: z.array(z.object({ key: z.string(), changed: z.boolean(), note: z.string().nullable() })),
  failedStep: z.string().nullable(),
  message: z.string(),
  warnings: z.array(z.string()),
  /** The second readback ~60 s after the push, over the panel's own user. */
  confirm: z
    .object({
      state: z.enum(['scheduled', 'running', 'ok', 'failed']),
      at: z.string().nullable(),
      message: z.string().nullable(),
    })
    .nullable(),
  /**
   * confirming: Verify or the second readback still to come · failed: the push, Verify or the readback failed ·
   * not_ready: set up, but not ready for customers at the last look (`ready` says why) ·
   * unconfirmed: still not confirmed 5 minutes after the push or the last Verify (Retry verify).
   */
  outcome: z.enum(['none', 'confirming', 'operational', 'not_ready', 'failed', 'unconfirmed']),
  /** Configured, verified (readback and test CoA), confirmed by the second readback, and ready at the last look. */
  operational: z.boolean(),
});
/** Verify's readback when the caller already logged in as the saved user and read READY_READS (one login less). */
type VerifyReads = {
  port: number;
  tls: boolean;
  pinned: boolean;
  reads: (Record<string, string>[] | null)[];
};
const PUSH_BUDGET_MS = 45_000;
const PUSH_LOCK_MS = 2 * 60_000;
const PUSH_CONFIRM_MS = 60_000;
const PUSH_CONFIRM_TRIES = 3;
const PUSH_FAIL_WINDOW_S = 15 * 60;

const guidedView = z.object({
  steps: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      detail: z.string(),
      readOnly: z.boolean(),
      command: z.string(),
    }),
  ),
  /** The login the commands create; manual verification uses it while no API login is saved. */
  login: z.object({ username: z.string(), port: z.number(), tls: z.boolean() }),
  warnings: z.array(z.string()),
});

const manualView = z.object({
  /** api-push: run by the one-click setup right after it configured the router. */
  source: z.enum(['admin', 'api-push']),
  /** checking: configuration read back, test CoA not answered yet. */
  state: z.enum(['checking', 'verified', 'failed']),
  method: z.enum(['automatic', 'manual', 'none']),
  message: z.string(),
  requestedAt: z.string(),
  finishedAt: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  checks: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      state: z.enum(['ok', 'fail', 'skip', 'pending']),
      detail: z.string(),
    }),
  ),
  /** What the API connection used for the check verified (unencrypted is never described as secure). */
  connection: z.object({ port: z.number(), tls: z.boolean(), security: z.string() }).nullable(),
  routerOs: z.string().nullable(),
});
const MANUAL_LABELS: Record<string, string> = {
  api: 'Panel logs in to the router API',
  radius: 'RADIUS server entry',
  services: 'RADIUS used for customer services',
  'ppp-aaa': 'PPP AAA and accounting',
  'coa-config': 'CoA (RADIUS incoming) enabled',
  coa: 'Router answers an authenticated test CoA',
};

/** pending = the panel is actively checking · waiting = nothing to do until outside traffic arrives (no polling). */
const stepState = z.enum(['ok', 'pending', 'waiting', 'warn', 'fail', 'skip']);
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
  /** Management onboarding: this attempt's configuration is confirmed on the router (RADIUS traffic may still be awaited). */
  configured: z.boolean(),
  /** Something is still expected to change (attempt running, test CoA queued): keep polling. */
  waiting: z.boolean(),
  /** Last time the router was set up from the panel (kept across new links). */
  completedAt: z.string().nullable(),
  /** The current / last setup attempt. */
  attempt: z
    .object({
      state: z.enum([
        'issued',
        'downloaded',
        'ran',
        'reported',
        'confirmed',
        'failed',
        'expired',
        'cancelled',
      ]),
      /** Cancelled, or older than a manual verification: kept as history, no longer verified automatically. */
      superseded: z.boolean(),
      cancelledAt: z.string().nullable(),
      link: z.enum(['unused', 'used', 'expired']),
      issuedAt: z.string(),
      linkExpiresAt: z.string(),
      attemptExpiresAt: z.string(),
      fetchedAt: z.string().nullable(),
      reportedAt: z.string().nullable(),
      errors: z.array(z.string()),
      /** The panel's readback of RADIUS-critical settings for this attempt (null = not read yet). */
      configCheck: z.object({ at: z.string(), ok: z.boolean(), mismatches: z.array(z.string()) }).nullable(),
      /** Automatic verification of this attempt (API login, its mark on the router, test CoA). */
      verification: z
        .object({
          state: z.enum(['scheduled', 'running', 'done', 'failed']),
          tries: z.number(),
          nextAt: z.string().nullable(),
          message: z.string().nullable(),
        })
        .nullable(),
    })
    .nullable(),
  /** How the router was configured (apart from attempts, verification and health). */
  method: z.enum(['automatic', 'manual', 'none']),
  /** RouterOS major version as saved for the router (v6 gets guided setup, v7 the one-line install). */
  routerOsVersion: z.enum(['6', '7']).nullable(),
  /** The last generated v6 guided setup (null: none). loginPending: its API login is not in use yet. */
  guided: z
    .object({
      generatedAt: z.string(),
      loginPending: z.boolean(),
      adoptedAt: z.string().nullable(),
    })
    .nullable(),
  /** The last manual configuration verification (null: never run). */
  manual: manualView.nullable(),
  /** The last one-click setup (API push) and its confirmation (null: never run). */
  push: pushView.nullable(),
  /** Ready for customers at the last (hourly) look; null = not looked yet. */
  ready: readyView.nullable(),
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
      httpPeer: z.string().nullable(),
      proxyUntrusted: z.boolean(),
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
    restrictApiService: z.boolean(),
    managePools: z.boolean(),
    fallbackIp: z.string().nullable(),
    fallbackAuthPort: z.number().nullable(),
    fallbackAcctPort: z.number().nullable(),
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
  /** This attempt's mark was found on the router (proof it ran); null = not checked. */
  ran: z.boolean().nullable(),
  /** RADIUS-critical settings read back from the router; null = not read (no API login or no connection). */
  config: z
    .object({ ok: z.boolean(), mismatches: z.array(z.string()), unreadable: z.array(z.string()) })
    .nullable(),
  /** This attempt is confirmed on the router (after this check or earlier). */
  confirmed: z.boolean(),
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
  apiSslManaged: flag,
  apiSslFingerprint: z.string().max(200).default(''),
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
const enrollAad = (id: ObjectId) => `resellers.routerEnroll:${id.toHexString()}`;
/** Self-registered routers one reseller may add per hour (a leaked command cannot flood the panel). */
const ENROLL_PER_HOUR = 20;
const enrollBody = z.object({ enabled: z.boolean(), renew: z.literal(true).optional() });
const enrollView = z.object({
  enabled: z.boolean(),
  /** Paste into any MikroTik's terminal: it is added under this reseller and set up (null when off). */
  command: z.string().nullable(),
  enabledAt: z.string().nullable(),
  routersAdded: z.number(),
});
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
type CheckResult = Omit<z.output<typeof verifyView>, 'confirmed'>;
type Settled = { outcome: 'confirmed' | 'failed' | 'unconfirmed'; message: string; retry: boolean };

@Injectable()
export class RouterSetupService implements OnModuleInit, OnModuleDestroy {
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
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(RouterReadyService) private readonly ready: RouterReadyService,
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

  /**
   * Where CoA comes from: the RADIUS server's address only (CHR-018). RouterOS checks CoA with the sender's /radius
   * entry; the router has one for RADIUS_PUBLIC_HOST, and a CoA-only entry is also sent authentication when the
   * primary is down. The workers' UDP must leave from this address (egress NAT / colocated with FreeRADIUS).
   */
  coaSources(): string[] {
    const host = this.config.radiusTarget.host;
    return host && isIPv4(host) ? [host] : [];
  }

  /** Why the configured CoA source cannot work, or null. */
  coaSourceProblem(): string | null {
    const host = this.config.radiusTarget.host;
    const other = this.config.routerSetup.coaSourceIps.filter((ip) => ip !== host);
    if (!other.length) return null;
    return `ROUTER_COA_SOURCE_IPS has ${other.join(', ')}, not the RADIUS address ${host ?? '(RADIUS_PUBLIC_HOST unset)'}. Routers answer CoA only from their RADIUS server, so CoA from another address is ignored. Make the workers' CoA (UDP 3799) leave from ${host ?? 'the RADIUS address'} (run them on the RADIUS host, with outbound NAT to that address) and set ROUTER_COA_SOURCE_IPS to it or leave it empty.`;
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
      hotspotProfiles: b.hotspotProfiles ?? prev?.hotspotProfiles ?? n.radiusServices?.hotspotProfiles ?? [],
      dhcpServers: b.dhcpServers ?? prev?.dhcpServers ?? n.radiusServices?.dhcpServers ?? [],
      strictExpired: b.strictExpired ?? prev?.strictExpired ?? false,
      createApiUser: b.createApiUser ?? prev?.createApiUser ?? true,
      apiTls: b.apiTls ?? prev?.apiTls ?? true,
      allowPlainApi: b.allowPlainApi ?? prev?.allowPlainApi ?? legacyPlain,
      restrictApiService: b.restrictApiService ?? prev?.restrictApiService ?? false,
      managePools: b.managePools ?? prev?.managePools ?? false,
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
      certMarker: n.setup!.certMarker ?? '',
      certSuffix: n.setup!.certSuffix ?? '',
      attemptId: n.setup!.attemptId ?? '',
      enablePlainApi: o.allowPlainApi ?? false,
      restrictApiService: o.restrictApiService ?? false,
      managePools: o.managePools ?? false,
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
    if (n.guidedSetup?.password) return this.crypto.decrypt(n.guidedSetup.password, apiAad(n._id));
    return randomBytes(18).toString('base64url');
  }

  /**
   * RouterOS v6 guided setup (POST, nas.write, audited): the steps as commands to paste one at a time, filled in from
   * this tenant's and router's settings (same values as the one-line install). Nothing is downloaded, so no trusted
   * CA is needed. The API login it creates is kept (encrypted) for manual verification, which takes it into use once
   * it logs in; nothing is marked configured until that verification passes. Writes nothing to the router.
   */
  async guided(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof guidedBody>,
  ): Promise<z.output<typeof guidedView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    if ((n.vendor ?? 'mikrotik') !== 'mikrotik')
      throw new AppError(409, 'CONFLICT', 'Guided setup gives RouterOS commands: MikroTik routers only.');
    if (n.routerOsVersion === '7')
      throw new AppError(
        409,
        'CONFLICT',
        'This router is saved as RouterOS v7: use the one-line install (automatic setup). Guided setup is for RouterOS v6.',
      );
    const coaProblem = this.coaSourceProblem();
    if (coaProblem) throw new AppError(409, 'CONFLICT', coaProblem);
    const { radiusTarget: t } = this.config;
    // The one-line install's checks: RADIUS host and router address must be IPv4.
    if (!t.host || !isIPv4(t.host))
      throw new AppError(
        409,
        'CONFLICT',
        'RADIUS_PUBLIC_HOST must be this server’s IPv4 address: routers need it for /radius.',
      );
    if (!n.ip || !isIPv4(n.ip)) throw new AppError(409, 'CONFLICT', 'The router needs an IPv4 address');
    const o = this.options(n, {});
    const plain = b.allowPlainApi ?? o.allowPlainApi ?? false;
    const restrict = b.restrictApiService ?? o.restrictApiService ?? false;
    const port = b.apiPort ?? (plain ? 8728 : 8729);
    const password = this.apiPassword(n);
    // Stable per router, so pasting again finds the same certificate; setup (attempt state) is not written.
    const certMarker = n.setup?.certMarker ?? n._id.toHexString().slice(-12);
    const pg = await this.sessions.pgTenant(n.tenantId).catch(() => null);
    const steps = renderGuidedV6({
      radiusIp: t.host,
      radiusSecret: this.crypto.decrypt(n.radiusSecret, secretAad(n._id)),
      authPort: t.authPort,
      acctPort: t.acctPort,
      srcAddress: n.ip,
      interimSeconds: pg?.interim ?? 300,
      coaPort: n.coaPort,
      coaIps: this.coaSources(),
      fallbackIp: o.fallback?.ip ?? '',
      dnsName: new URL(this.base()).hostname,
      apiIps: t.apiSourceIps,
      apiPassword: password,
      writePolicy: o.managePools ?? false,
      plainApi: plain,
      restrictApiService: restrict,
      certName: `isp-radius-api-${certMarker}`,
      hotspotProfiles: b.hotspotProfiles ?? [],
      dhcpServers: b.dhcpServers ?? [],
    });
    const now = new Date();
    // The managed login is already the saved one (e.g. adopted earlier): nothing is pending, and the adoption stays.
    const inUse = n.api?.username === API_USER && !!n.api.password;
    const guidedSetup = {
      generatedAt: now,
      generatedBy: ctx.userId.toHexString(),
      username: API_USER,
      ...(inUse ? {} : { password: this.crypto.encrypt(password, apiAad(n._id)) }),
      port,
      tls: !plain,
      ...(inUse && n.guidedSetup?.adoptedAt ? { adoptedAt: n.guidedSetup.adoptedAt } : {}),
    };
    const r = await this.nas
      .raw()
      .updateOne({ _id: n._id, tenantId: n.tenantId, status: { $ne: 'deleted' } }, { $set: { guidedSetup } });
    if (!r.matchedCount) throw notFound('Router');
    noteChange({
      after: {
        guidedSetup: { username: API_USER, port, tls: !plain, restrictApiService: restrict },
        // The response carries these in the commands; the values themselves are never logged (F10).
        revealed: ['radiusSecret', 'apiPassword'],
      },
      entityId: n._id,
    });
    const warnings: string[] = [];
    if (!t.apiSourceIps.length)
      warnings.push(
        'ROUTER_API_SOURCE_IPS is not set on this server: the API user is not limited by address and no firewall allow rule is added for the panel.',
      );
    if (n.api?.password)
      warnings.push(
        `A router API login (${n.api.username}) is already saved: Verify uses that one. The guided login is used only while none is saved.`,
      );
    if (plain)
      warnings.push('Unencrypted api (your choice): the password and data are readable on the network path.');
    return { steps, login: { username: API_USER, port, tls: !plain }, warnings };
  }

  /** New single-use link (any older one stops working); the router's earlier setup stays recorded (F6). */
  async issue(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof issueBody>,
  ): Promise<z.output<typeof issueView>> {
    const n = await this.nas.doc(ctx, id, 'manage');
    return this.issueFor(n, b, ctx.userId.toHexString());
  }

  private async issueFor(
    n: NasDeviceDoc,
    b: z.output<typeof issueBody>,
    issuedBy: string,
  ): Promise<z.output<typeof issueView>> {
    const id = n._id;
    if (!n.ip) throw new AppError(409, 'CONFLICT', 'The router has no IP address');
    if (this.config.NODE_ENV === 'production' && !this.config.PUBLIC_BASE_URL.startsWith('https://'))
      throw new AppError(
        409,
        'CONFLICT',
        'PUBLIC_BASE_URL must be https: the setup script carries the secret (F8)',
      );
    const token = randomBytes(32).toString('base64url');
    const coaProblem = this.coaSourceProblem();
    if (coaProblem) throw new AppError(409, 'CONFLICT', coaProblem);
    const options = this.options(n, b);
    const apiPassword = options.createApiUser ? this.apiPassword(n) : null;
    const now = new Date();
    const prevDone = completedAt(n.setup);
    const attemptId = randomBytes(4).toString('hex');
    const certMarker = n.setup?.certMarker ?? randomBytes(6).toString('hex');
    const certSuffix = randomBytes(3).toString('hex');
    const set = {
      'setup.tokenHash': hash(token),
      'setup.attemptId': attemptId,
      'setup.certMarker': certMarker,
      'setup.certSuffix': certSuffix,
      'setup.issuedAt': now,
      'setup.issuedBy': issuedBy,
      'setup.expiresAt': new Date(now.getTime() + LINK_TTL_MS),
      'setup.options': options,
      // Checks this attempt from the server until it is confirmed (covers the file upload and routers that cannot
      // report over verified HTTPS); a report replaces it. A new attempt also cuts off the previous one's job.
      'setup.autoVerify': {
        attemptId,
        reason: 'no-report' as const,
        state: 'scheduled' as const,
        tries: 0,
        nextAt: new Date(now.getTime() + NO_REPORT_DELAY_MS),
      },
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
      attemptId,
      certMarker,
      certSuffix,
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
          'setup.configCheck': '',
          'setup.cancelledAt': '',
          'setup.cancelledBy': '',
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
          restrictApiService: options.restrictApiService ?? false,
          managePools: options.managePools ?? false,
          fallbackIp: options.fallback?.ip ?? null,
          fallbackAuthPort: options.fallback?.authPort ?? null,
          fallbackAcctPort: options.fallback?.acctPort ?? null,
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
      importCommand: importCommand(),
      cleanupCommand: LEFTOVER_CLEANUP,
      warnings: linkWarnings(this.config.PUBLIC_BASE_URL),
    };
  }

  // ---- Reseller self-register ("Auto-add routers")

  /** The reseller, if the caller may manage its routers: staff of its ISP, or the reseller itself or one above. */
  private async enrollReseller(ctx: AuthContext, id: ObjectId) {
    if (!ctx.tenantId) throw notFound('Reseller');
    const self = ctx.scope.kind === 'branch' ? ctx.scope.resellerId : null;
    const r = await this.mongo.db.collection<ResellerDoc>('resellers').findOne({
      _id: id,
      tenantId: ctx.tenantId,
      status: { $ne: 'deleted' },
      ...(self ? { $or: [{ _id: self }, { ancestors: self }] } : {}),
    });
    if (!r) throw notFound('Reseller');
    return r;
  }

  private async enrollView(r: ResellerDoc): Promise<z.output<typeof enrollView>> {
    const e = r.routerEnroll;
    const routersAdded = await this.nas.raw().countDocuments({
      tenantId: r.tenantId,
      createdBy: `enroll:${r._id.toHexString()}`,
      status: { $ne: 'deleted' },
    });
    if (!e) return { enabled: false, command: null, enabledAt: null, routersAdded };
    const token = this.crypto.decrypt(e.token, enrollAad(r._id));
    return {
      enabled: true,
      command: enrollCommand(`${this.base()}/api/v1/nas-enroll/${token}`),
      enabledAt: e.createdAt.toISOString(),
      routersAdded,
    };
  }

  async enrollGet(ctx: AuthContext, id: ObjectId) {
    return this.enrollView(await this.enrollReseller(ctx, id));
  }

  /** On (new command, any older one stops working) or off. */
  async enrollSet(ctx: AuthContext, id: ObjectId, b: z.output<typeof enrollBody>) {
    const r = await this.enrollReseller(ctx, id);
    const col = this.mongo.db.collection<ResellerDoc>('resellers');
    if (!b.enabled) {
      await col.updateOne({ _id: r._id }, { $unset: { routerEnroll: '' } });
      noteChange({
        before: { routerEnroll: !!r.routerEnroll },
        after: { routerEnroll: false },
        entityId: r._id,
      });
      const rest: ResellerDoc = { ...r };
      delete rest.routerEnroll;
      return this.enrollView(rest);
    }
    if (r.routerEnroll && !b.renew) return this.enrollView(r);
    if (this.config.NODE_ENV === 'production' && !this.config.PUBLIC_BASE_URL.startsWith('https://'))
      throw new AppError(
        409,
        'CONFLICT',
        'PUBLIC_BASE_URL must be https: the setup script carries the secret (F8)',
      );
    const token = randomBytes(32).toString('base64url');
    const routerEnroll = {
      tokenHash: hash(token),
      token: this.crypto.encrypt(token, enrollAad(r._id)),
      createdAt: new Date(),
      createdBy: ctx.userId.toHexString(),
    };
    await col.updateOne({ _id: r._id }, { $set: { routerEnroll } });
    noteChange({
      before: { routerEnroll: !!r.routerEnroll },
      after: { routerEnroll: true, renewed: !!r.routerEnroll },
      entityId: r._id,
    });
    return this.enrollView({ ...r, routerEnroll });
  }

  /**
   * Public: a MikroTik ran a reseller's self-register command. Adds it under that reseller (IP = where the request
   * came from, name = its identity) and answers with its setup script. Problems come back as a script that prints
   * them on the router, since a failed fetch shows nothing useful there.
   */
  async enroll(token: string, req: FastifyRequest): Promise<string> {
    const fail = (m: string) => `:put ${rosString(`isp-radius: ${m}`)}
:error ${rosString(`isp-radius: ${m}`)}
`;
    const r = await this.mongo.db
      .collection<ResellerDoc>('resellers')
      .findOne({ 'routerEnroll.tokenHash': hash(token), status: 'active' });
    if (!r) return fail('this self-register command is no longer valid. Copy a new one from the panel.');
    const ip = req.ip;
    if (!isIPv4(ip))
      return fail(`the panel saw this router as ${ip}; it needs an IPv4 address. Add it by hand.`);
    const actor = `enroll:${r._id.toHexString()}`;
    const recent = await this.nas.raw().countDocuments({
      tenantId: r.tenantId,
      createdBy: actor,
      createdAt: { $gt: new Date(Date.now() - 3_600_000) },
    });
    if (recent >= ENROLL_PER_HOUR) return fail('too many routers added in the last hour. Try again later.');
    const header = req.headers['x-router-name'];
    const identity = ((Array.isArray(header) ? header[0] : header) ?? '')
      .replace(/[^\w .()-]/g, '')
      .trim()
      .slice(0, 64);
    const e = await this.nas.enroll(r, identity || `MikroTik ${ip}`, ip);
    if ('taken' in e)
      return fail(
        `${ip} is already a router in the panel under another owner. Ask your ISP to move it to you.`,
      );
    let script: string;
    try {
      script = (await this.issueFor(e.doc, issueBody.parse({}), actor)).script;
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'setup could not be prepared');
    }
    // The script was delivered here: the single-use link that came with it must not work again.
    await this.nas
      .raw()
      .updateOne({ _id: e.doc._id }, { $set: { 'setup.fetchedAt': new Date(), 'setup.fetchedFrom': ip } });
    await this.audit.record({
      tenantId: r.tenantId,
      actor: { id: `router:${e.doc._id.toHexString()}`, type: 'router', name: e.doc.name },
      action: 'nas.enroll',
      entity: { type: 'nas', id: e.doc._id.toHexString() },
      after: { ip, name: e.doc.name, reseller: r.code, created: e.created },
      req,
    });
    return script;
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
      {
        $set: { 'setup.fetchedAt': now, 'setup.fetchedFrom': req.ip },
      },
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

  /**
   * Public: what the script found. Records it as this attempt's proof of running, fills RouterOS version and
   * dashboard ports, and schedules the automatic verification that takes the API login into use (CHR-005).
   */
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
    // The TCP peer is the reverse proxy when there is one; req.ip is the forwarded client only when that proxy is in
    // TRUST_PROXY. Neither is the RADIUS source: nothing here suggests changing the NAS address (CHR-009).
    const httpPeer = req.socket.remoteAddress ?? req.ip;
    const proxyUntrusted = req.headers['x-forwarded-for'] !== undefined && req.ip === httpPeer;
    const discovered: NasDiscovered = {
      at: now,
      seenFrom: req.ip,
      httpPeer,
      ...(proxyUntrusted ? { proxyUntrusted: true } : {}),
      ...(b.identity ? { identity: b.identity } : {}),
      ...(b.version ? { version: b.version } : {}),
      ...(b.board ? { board: b.board } : {}),
      pools: b.pools,
      hotspotProfiles: b.hotspotProfiles,
      dhcpServers: b.dhcpServers,
      pppoeInterfaces: b.pppoeInterfaces,
      uplinks: b.uplinks,
      api: { port: b.apiPort, disabled: b.apiDisabled, openToAll: b.apiOpenToAll },
      apiSsl: {
        port: b.apiSslPort,
        disabled: b.apiSslDisabled,
        certificate: b.apiSslCertificate,
        managed: b.apiSslManaged,
        ...(b.apiSslFingerprint ? { fingerprint: b.apiSslFingerprint } : {}),
      },
      natted: b.natted,
      apiEnabledByScript: b.apiEnabledByScript,
      errors,
    };
    const attemptId = n.setup.attemptId;
    // The report is evidence that this attempt ran, not that it worked: confirmation needs the config read back (or,
    // without an API login, a report with no critical errors). See settle() (CHR-012).
    const set: Record<string, unknown> = {
      discovered,
      'setup.reportedAt': now,
      ...(attemptId ? {} : { 'setup.completedAt': now }),
      'setup.errors': errors,
      ...(attemptId
        ? {
            'setup.ranAttemptId': attemptId,
            'setup.ranAt': now,
            'setup.ranEvidence': 'report',
            'setup.autoVerify': {
              attemptId,
              reason: 'report',
              state: 'scheduled',
              tries: 0,
              nextAt: now,
            },
          }
        : {}),
      updatedAt: now,
    };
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
    const u = await this.nas
      .raw()
      .updateOne(
        { _id: n._id, 'setup.tokenHash': n.setup.tokenHash },
        { $set: set, $unset: { 'setup.tokenHash': '' }, $inc: { version: 1 } },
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
        httpPeer,
        attemptId: attemptId ?? null,
        critical: criticalErrors(errors),
        version: b.version ?? null,
        board: b.board ?? null,
        natted: b.natted,
        errors,
        api: n.setup.pendingApi ? 'verified automatically before use' : 'unchanged',
        routerOsVersion: major ?? n.routerOsVersion ?? null,
        monitorPorts: monitorPorts ?? 'unchanged',
      },
      req,
    });
    // Start right away on this instance; the scheduler picks it up anyway if this one stops. (Tests call runDue.)
    if (this.config.NODE_ENV !== 'test')
      setImmediate(() => void this.runDue().catch((e: unknown) => this.log.warn({ err: e }, 'auto verify')));
    return { ok: true as const };
  }

  /** The transport to try first for the script-made login, from what the router reported (F4: never plain unless allowed). */
  private pendingTransport(n: NasDeviceDoc) {
    const allowPlain = n.setup?.options.allowPlainApi ?? false;
    const d = n.discovered;
    if (d && !d.apiSsl.disabled && d.apiSsl.certificate) return { port: d.apiSsl.port, tls: true };
    if (allowPlain) return { port: d?.api.port ?? n.api?.port ?? 8728, tls: false };
    return { port: d?.apiSsl.port ?? 8729, tls: true };
  }

  /**
   * One check of the router for the current attempt: logs in (the script-made login first, else the saved one),
   * reads this attempt's mark from /radius, takes a working script-made login into use (never enabling a disabled
   * one), saves a different working transport (no downgrade), and optionally queues a test CoA. Every write is
   * guarded by the attempt id (stale callbacks / newer attempts) and by the router version.
   */
  private async check(
    n: NasDeviceDoc,
    opts: {
      enqueueCoa: boolean;
      note: (before: Record<string, unknown> | null, after: Record<string, unknown>) => Promise<void> | void;
    },
  ): Promise<CheckResult & { transient: boolean }> {
    const now = new Date();
    const attemptId = n.setup?.attemptId ?? null;
    const pending = n.setup?.pendingApi;
    const managedOrNone = !n.api?.password || n.api.username === API_USER;
    let api: CheckResult['api'] = null;
    let apiSkipped: string | null = null;
    let ran: boolean | null = null;
    let config: CheckResult['config'] = null;
    let transient = false;
    const markIn = (rows: Record<string, string>[] | null) =>
      rows && attemptId ? rows.some((r) => (r.comment ?? '').includes(` a=${attemptId}`)) : null;
    // Read-only: the RADIUS entries (this attempt's mark) and what RADIUS service needs (CHR-012).
    // The mark is on the RADIUS entries the attempt added, and on its CoA firewall rule (a re-run keeps unchanged
    // RADIUS entries with their earlier mark, CHR-020).
    const READS = [
      ['/radius/print'],
      ['/ppp/aaa/print'],
      ['/radius/incoming/print'],
      ['/ip/firewall/filter/print', '=.proplist=comment'],
    ];
    const readBack = (reads: (Record<string, string>[] | null)[]) => {
      const rad = markIn(reads[0] ?? null);
      const fw = markIn(reads[3] ?? null);
      ran = rad === null && fw === null ? null : rad === true || fw === true;
      const host = this.config.radiusTarget.host;
      if (!host) return;
      const r = configCheck(
        { radius: reads[0] ?? null, pppAaa: reads[1] ?? null, incoming: reads[2] ?? null },
        { radiusIp: host },
      );
      config = { ok: !r.mismatches.length && !r.unreadable.length, ...r };
    };

    const usePending = !!pending && managedOrNone;
    if (usePending) {
      const pw = this.crypto.decrypt(pending.password, apiAad(n._id));
      const c = await this.live.checkAndRead(n, pending.username, pw, this.pendingTransport(n), READS);
      if (c.ok) readBack(c.reads);
      api = { ok: c.ok, message: c.message, step: c.step, saved: false, promoted: false };
      if (c.ok) {
        const next = {
          // Never turns live graphs on for a router whose admin turned them off.
          enabled: n.api?.enabled ?? true,
          ...(n.api?.host ? { host: n.api.host } : {}),
          port: c.port!,
          tls: c.tls!,
          username: pending.username,
          password: pending.password,
        };
        const u = await this.nas.raw().updateOne(
          {
            _id: n._id,
            version: n.version,
            'setup.pendingApi.password': pending.password,
            ...(attemptId ? { 'setup.attemptId': attemptId } : {}),
          },
          { $set: { api: next, updatedAt: now }, $unset: { 'setup.pendingApi': '' }, $inc: { version: 1 } },
        );
        if (u.modifiedCount === 1) {
          api = { ...api, saved: true, promoted: true };
          this.live.pool.forget(n._id.toHexString());
          await opts.note(
            { api: n.api ? { ...transport(n.api), username: n.api.username } : null },
            { api: { ...transport(next), username: next.username, adopted: true } },
          );
        }
      } else transient = c.step !== 'login';
      await this.live.noteHealth(
        n._id,
        c.ok
          ? { ok: true, tls: c.tls!, pinned: c.pinned, port: c.port! }
          : { ok: false, kind: c.kind ?? 'offline', message: c.message },
        true,
      );
    } else if (n.api?.password && n.api.enabled) {
      const pw = this.crypto.decrypt(n.api.password, apiAad(n._id));
      const c = await this.live.checkAndRead(n, n.api.username, pw, transport(n.api)!, READS);
      if (c.ok) readBack(c.reads);
      api = { ok: c.ok, message: c.message, step: c.step, saved: false, promoted: false };
      if (c.ok && (c.port !== n.api.port || c.tls !== n.api.tls)) {
        const u = await this.nas
          .raw()
          .updateOne(
            { _id: n._id, version: n.version, 'api.enabled': true, 'api.password': n.api.password },
            { $set: { 'api.port': c.port!, 'api.tls': c.tls!, updatedAt: now }, $inc: { version: 1 } },
          );
        if (u.modifiedCount === 1) {
          api = { ...api, saved: true };
          this.live.pool.forget(n._id.toHexString());
          await opts.note({ api: transport(n.api) }, { api: { port: c.port, tls: c.tls } });
        }
      }
      if (!c.ok) transient = c.step !== 'login';
      await this.live.noteHealth(
        n._id,
        c.ok
          ? { ok: true, tls: c.tls!, pinned: c.pinned, port: c.port! }
          : { ok: false, kind: c.kind ?? 'offline', message: c.message },
        true,
      );
    } else {
      apiSkipped = n.api?.password ? 'Live graphs are turned off for this router.' : 'No API login.';
    }

    // Proof that this attempt ran, read back from the router (only the attempt's own mark counts).
    if (ran && attemptId && n.setup?.ranAttemptId !== attemptId) {
      await this.nas.raw().updateOne(
        { _id: n._id, 'setup.attemptId': attemptId, 'setup.ranAttemptId': { $ne: attemptId } },
        {
          $set: { 'setup.ranAttemptId': attemptId, 'setup.ranAt': now, 'setup.ranEvidence': 'router-mark' },
        },
      );
      await opts.note(null, { ranAttemptId: attemptId, evidence: 'router-mark' });
    }

    if (opts.enqueueCoa) await this.sendProbe(n, attemptId);
    return { api, apiSkipped, ran, config, coaProbe: 'queued', transient };
  }

  /**
   * Queues one harmless test CoA (the workers send it; result on nas_devices.coaProbe). With a guard, nothing is
   * queued unless the router still matches it (false).
   */
  private async sendProbe(
    n: NasDeviceDoc,
    attemptId: string | null,
    guard: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    now = new Date(),
  ): Promise<boolean> {
    return this.outbox.tx(async (session) => {
      const u = await this.nas
        .raw()
        .updateOne(
          { _id: n._id, ...guard },
          { $set: { coaProbe: { requestedAt: now, ...(attemptId ? { attemptId } : {}) }, ...extra } },
          { session },
        );
      if (!u.matchedCount) return false;
      await this.outbox.enqueue(session, n.tenantId, 'nas', n._id, undefined, {
        coaProbe: true,
        coaProbeRequestedAt: now,
      });
      return true;
    });
  }

  /**
   * Decides this attempt from evidence (CHR-005/012): confirmed only with attempt-specific evidence (its report or its
   * mark) and the RADIUS-critical config read back matching; without an API login, a report with no critical
   * errors. A critical section in the report or a readback mismatch fails it. Writes only for the same attempt.
   */
  private async settle(
    n: NasDeviceDoc,
    r: CheckResult & { transient: boolean },
    note: (before: Record<string, unknown> | null, after: Record<string, unknown>) => Promise<void> | void,
  ): Promise<Settled> {
    const s = n.setup!;
    const attemptId = s.attemptId;
    if (!attemptId) return { outcome: 'unconfirmed', message: 'No setup attempt.', retry: false };
    if (supersededAttempt(s, n.manualConfig))
      return {
        outcome: 'unconfirmed',
        message: cancelledThis(s)
          ? 'This setup attempt was cancelled.'
          : 'This setup attempt is older than the manual configuration verification; not checked any more.',
        retry: false,
      };
    const guard = autoGuard(s.issuedAt);
    const now = new Date();
    const reported = !!s.reportedAt && s.ranAttemptId === attemptId && s.ranEvidence === 'report';
    const evidence = reported || r.ran === true || s.ranAttemptId === attemptId;
    const critical = reported ? criticalErrors(s.errors) : [];
    // Before this attempt ran, what the router has is the previous setup's result: nothing to judge yet.
    const cfg = evidence ? r.config : null;
    if (cfg && !cfg.unreadable.length) {
      const check = { attemptId, at: now, ok: cfg.ok, mismatches: cfg.mismatches };
      await this.nas
        .raw()
        .updateOne(
          { _id: n._id, 'setup.attemptId': attemptId, ...guard },
          { $set: { 'setup.configCheck': check } },
        );
      if (!cfg.ok) await note(null, { configCheck: { ok: false, mismatches: cfg.mismatches } });
    }
    if (critical.length)
      return {
        outcome: 'failed',
        message: `The setup failed on the router in: ${critical.join(', ')}. RADIUS service there is not as configured; fix it and run the setup again.`,
        retry: false,
      };
    if (cfg?.mismatches.length)
      return {
        outcome: 'failed',
        message: `The router does not have the settings the setup made: ${cfg.mismatches.join(', ')}. ${
          cfg.mismatches.some((m) => m.startsWith('ppp-'))
            ? 'PPP AAA did not keep its values (seen after import on RouterOS 6.49.22 / 6.49.23; cause unknown): set it on the router with /ppp aaa set use-radius=yes accounting=yes interim-update=5m, then Re-test.'
            : 'Something on the router changed them; check, then run the setup again.'
        }`,
        retry: false,
      };
    if (cfg?.unreadable.length)
      return {
        outcome: 'unconfirmed',
        message: `Could not read ${cfg.unreadable.join(', ')} from the router.`,
        retry: true,
      };
    // Automatic confirmation also needs this attempt's test CoA answered with an authenticated reply (ACK or NAK):
    // it proves the router accepts CoA from the RADIUS address with this secret, not that an operation worked.
    const src = this.coaSources().join(', ') || 'RADIUS_PUBLIC_HOST';
    const coaGate = async (): Promise<Settled | null> => {
      const p = (await this.nas.raw().findOne({ _id: n._id }, { projection: { coaProbe: 1 } }))?.coaProbe;
      // Sent once the attempt's settings are on the router, so the answer is about this setup.
      if (!p || p.attemptId !== attemptId) {
        if (!(await this.sendProbe(n, attemptId, guard)))
          return {
            outcome: 'unconfirmed',
            message: 'Superseded before the test CoA was sent.',
            retry: false,
          };
        return {
          outcome: 'unconfirmed',
          message: `Settings confirmed; test CoA sent, waiting for the router's answer from ${src}.`,
          retry: true,
        };
      }
      if (!p.at || p.at < p.requestedAt)
        return {
          outcome: 'unconfirmed',
          message: `Settings confirmed; waiting for the router to answer the test CoA from ${src}.`,
          retry: true,
        };
      if (p.result === 'ack' || p.result === 'nak') return null;
      return {
        outcome: 'failed',
        message: `The router did not answer the test CoA (${p.result ?? 'error'}${p.message ? `: ${p.message}` : ''}). It answers CoA only from its RADIUS server (${src}) with this router's secret: make the workers' CoA (UDP) leave from ${src}, allow UDP ${n.coaPort} from it, then Re-test.`,
        retry: false,
      };
    };
    const confirm = async (how: string) => {
      const u = await this.nas.raw().updateOne(
        { _id: n._id, 'setup.attemptId': attemptId, ...guard },
        // Looked at again right away (ready.ts).
        { $set: { 'setup.completedAt': now, updatedAt: now, 'ready.nextAt': now } },
      );
      if (u.modifiedCount === 1) await note(null, { confirmed: how });
    };
    if (cfg && evidence) {
      const wait = await coaGate();
      if (wait) return wait;
      await confirm('config read back');
      return {
        outcome: 'confirmed',
        message:
          'Confirmed: RADIUS entry, PPP AAA and CoA settings read back from the router, and the router answered the test CoA.',
        retry: false,
      };
    }
    if (r.config && !evidence)
      return {
        outcome: 'unconfirmed',
        message: 'No report and no mark of this attempt on the router yet.',
        retry: true,
      };
    if (!r.api && reported) {
      const wait = await coaGate();
      if (wait) return wait;
      await confirm('report (no API login)');
      return {
        outcome: 'confirmed',
        message:
          'Confirmed by the router’s report and its answer to the test CoA (no API login to read the settings back).',
        retry: false,
      };
    }
    if (!r.api)
      return {
        outcome: 'unconfirmed',
        message: `No report yet, and the panel cannot check the router: ${r.apiSkipped ?? 'no API login'}`,
        retry: !reported,
      };
    return { outcome: 'unconfirmed', message: r.api.message, retry: r.transient || !evidence };
  }

  /** Re-test (POST, nas.write, audited, once a minute per router): troubleshooting, not an onboarding step. */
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
        { 'retry-after': '60' },
      );
    const note = (before: Record<string, unknown> | null, after: Record<string, unknown>) => {
      noteChange({ ...(before ? { before } : {}), after, entityId: n._id });
    };
    const r = await this.check(n, { enqueueCoa: true, note });
    const settled =
      n.setup?.attemptId && !supersededAttempt(n.setup, n.manualConfig)
        ? await this.settle(n, r, note)
        : null;
    // The test CoA is answered by the workers after this returns: an automatic check finishes the confirmation.
    if (settled?.outcome === 'unconfirmed' && settled.retry && /test CoA/.test(settled.message))
      await this.nas.raw().updateOne(
        { _id: n._id, 'setup.attemptId': n.setup!.attemptId },
        {
          $set: {
            'setup.autoVerify': {
              attemptId: n.setup!.attemptId,
              reason: 'report',
              state: 'scheduled',
              tries: 0,
              nextAt: new Date(Date.now() + AUTO_BACKOFF_MS.report[0]!),
            },
          },
        },
      );
    noteChange({
      after: {
        coaProbe: 'queued',
        ran: r.ran,
        api: r.api ? { ok: r.api.ok, saved: r.api.saved } : r.apiSkipped,
        config: r.config ? { ok: r.config.ok, mismatches: r.config.mismatches } : null,
        outcome: settled?.outcome ?? null,
      },
      entityId: n._id,
    });
    return {
      api: r.api,
      apiSkipped: r.apiSkipped,
      ran: r.ran,
      config: r.config,
      confirmed: settled?.outcome === 'confirmed' || confirmedThis(n.setup),
      coaProbe: r.coaProbe,
    };
  }

  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly log = new Logger('router-setup');

  onModuleInit() {
    if (this.config.NODE_ENV !== 'test')
      this.timer = setInterval(() => {
        void this.runDue().catch((e: unknown) => this.log.warn({ err: e }, 'auto verify'));
        void this.runPushConfirms().catch((e: unknown) => this.log.warn({ err: e }, 'push confirm'));
      }, AUTO_TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Automatic verification (no admin action): claims due jobs atomically (safe with several API instances), checks
   * each router once, then marks it done, retries with backoff, or gives up after AUTO_TRIES. Exposed for tests.
   */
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
            'setup.autoVerify.state': { $in: ['scheduled', 'running'] },
            'setup.autoVerify.nextAt': { $lte: now },
            'setup.issuedAt': { $gt: new Date(now.getTime() - ATTEMPT_MS - 3_600_000) },
            'setup.cancelledAt': { $exists: false },
            $expr: {
              $and: [
                { $eq: ['$setup.autoVerify.attemptId', '$setup.attemptId'] },
                {
                  $or: [
                    { $eq: [{ $type: '$manualConfig.requestedAt' }, 'missing'] },
                    { $gt: ['$setup.issuedAt', '$manualConfig.requestedAt'] },
                  ],
                },
              ],
            },
          },
          {
            $set: {
              'setup.autoVerify.state': 'running',
              'setup.autoVerify.claimedAt': now,
              'setup.autoVerify.claimId': claimId,
              'setup.autoVerify.nextAt': new Date(now.getTime() + AUTO_RECLAIM_MS),
            },
            $inc: { 'setup.autoVerify.tries': 1 },
          },
          { returnDocument: 'after' },
        );
        if (!n?.setup?.autoVerify) break;
        await this.autoOne(n, claimId);
      }
    } finally {
      this.ticking = false;
    }
    return done;
  }

  private async autoOne(n: NasDeviceDoc, claimId: string) {
    const job = n.setup!.autoVerify!;
    const attemptId = job.attemptId;
    const actor = { id: 'system:router-setup', type: 'system', name: 'Router setup' } as const;
    const record = (before: Record<string, unknown> | null, after: Record<string, unknown>) =>
      this.audit.record({
        tenantId: n.tenantId,
        actor,
        action: 'nas.setup_auto_verify',
        entity: { type: 'nas', id: n._id.toHexString() },
        ...(before ? { before } : {}),
        after: { attemptId, ...after },
      });
    let r: (CheckResult & { transient: boolean }) | null = null;
    let settled: Settled;
    try {
      // One test CoA per attempt; Re-test can send more.
      // The test CoA is sent by settle() once this attempt's settings are confirmed.
      r = await this.check(n, { enqueueCoa: false, note: record });
      settled = await this.settle(n, r, record);
    } catch (e) {
      settled = { outcome: 'unconfirmed', message: e instanceof Error ? e.message : String(e), retry: true };
    }
    const userFailed = n.setup?.errors?.includes('api-user') ?? false;
    const retry =
      settled.outcome === 'unconfirmed' && settled.retry && job.tries < AUTO_TRIES[job.reason] && !userFailed;
    const backoff = AUTO_BACKOFF_MS[job.reason];
    const message = settled.message;
    const next =
      settled.outcome === 'confirmed'
        ? { state: 'done', message }
        : retry
          ? {
              state: 'scheduled',
              message,
              nextAt: new Date(Date.now() + backoff[Math.min(job.tries - 1, backoff.length - 1)]!),
            }
          : {
              state: 'failed',
              message:
                userFailed && settled.outcome === 'unconfirmed'
                  ? 'The API user section failed on the router; fix it and run the setup again.'
                  : message,
            };
    const now = new Date();
    // Only this claim of this attempt may write: a newer attempt or a reclaim wins (stale guard).
    await this.nas.raw().updateOne(
      {
        _id: n._id,
        'setup.attemptId': attemptId,
        'setup.autoVerify.claimId': claimId,
        ...autoGuard(n.setup!.issuedAt),
      },
      {
        $set: {
          'setup.autoVerify.state': next.state,
          'setup.autoVerify.message': next.message.slice(0, 300),
          'setup.autoVerify.lastAt': now,
          ...('nextAt' in next ? { 'setup.autoVerify.nextAt': next.nextAt } : {}),
        },
        ...('nextAt' in next ? {} : { $unset: { 'setup.autoVerify.nextAt': '' } }),
      },
    );
    if (next.state !== 'scheduled')
      await record(null, {
        result: next.state,
        outcome: settled.outcome,
        api: r?.api?.ok ?? null,
        ran: r?.ran ?? null,
        config: r?.config ? { ok: r.config.ok, mismatches: r.config.mismatches } : null,
      });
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
      // A different HTTP client address alone proves nothing (proxy, other WAN): only RADIUS packets from that
      // address, unknown to Radius, point at the wrong NAS IP. An untrusted proxy's address is never a candidate.
      const from = n.discovered?.proxyUntrusted ? undefined : n.discovered?.seenFrom;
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
    // Passive: nothing to check or do until a customer connects (CHR-010).
    return {
      step: {
        key: 'radius',
        state: completedAt(n.setup) ? 'waiting' : 'skip',
        label,
        detail: completedAt(n.setup)
          ? 'Waiting for the first customer login or accounting packet. No action needed; this updates when traffic arrives.'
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
          ? n.setup?.autoVerify?.state === 'failed'
            ? `The script’s read-only login could not be used: ${n.setup.autoVerify.message ?? 'see Re-test'}`
            : 'The script creates a read-only login; the panel tests it and takes it into use automatically.'
          : 'No API login (live graphs off).',
      };
    if (!n.api.enabled) return { key: 'api', state: 'skip', label, detail: 'Live graphs are turned off.' };
    const h = n.apiHealth;
    if (!h)
      return {
        key: 'api',
        state: 'pending',
        label,
        detail: `Not tested yet. Saved: ${n.api.tls ? 'api-ssl' : 'api'} on port ${n.api.port}.`,
      };
    // Described from what that connection verified, not from configuration (CHR-017).
    const result = h.ok
      ? `Connected ${h.at.toISOString()} on port ${h.port ?? n.api.port}: ${connectionSecurity(h, n.api.tls)}`
      : (h.message ?? 'The router API did not answer');
    // A result from before this attempt says nothing about it (CHR-005).
    if (n.setup?.issuedAt && h.at < n.setup.issuedAt) {
      const av = n.setup.autoVerify?.attemptId === n.setup.attemptId ? n.setup.autoVerify : null;
      const active = av?.state === 'scheduled' || av?.state === 'running';
      return {
        key: 'api',
        state: active ? 'pending' : 'warn',
        label,
        detail: `Before the current setup attempt: ${result}. ${active ? 'The panel checks it again for this attempt.' : 'Not checked for this attempt: Re-test.'}`,
      };
    }
    return { key: 'api', state: h.ok ? 'ok' : 'fail', label, detail: result };
  }

  /** Real CoA results (coa_log) and the last test CoA; connectivity is reported apart from outcome (F2). */
  private async coaStep(n: NasDeviceDoc): Promise<{ step: Step; coa: z.output<typeof statusView>['coa'] }> {
    const label = 'Router answers disconnect / speed-change requests';
    // Results from before the current attempt do not vouch for it (CHR-005).
    const since = Math.max(Date.now() - 7 * 86_400_000, n.setup?.issuedAt.getTime() ?? 0);
    const logs = n.ip
      ? await this.mongo.db
          .collection<CoaLogDoc>('coa_log')
          .find(
            {
              tenantId: n.tenantId,
              nasIp: n.ip,
              createdAt: { $gt: new Date(since) },
              result: { $in: ['ack', 'nak', 'timeout'] },
            },
            { projection: { result: 1, createdAt: 1, errorCause: 1 } },
          )
          .sort({ createdAt: -1 })
          .limit(20)
          .toArray()
      : [];
    const p =
      n.coaProbe &&
      (!n.setup?.attemptId ||
        n.coaProbe.attemptId === n.setup.attemptId ||
        // A manual verification's test after the attempt is current evidence too.
        (n.coaProbe.attemptId?.startsWith('manual:') && n.coaProbe.requestedAt >= n.setup.issuedAt))
        ? n.coaProbe
        : undefined;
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
            : `No reply on UDP ${n.coaPort}. The router answers CoA only from its RADIUS server (${sources}) with this router's secret: the workers' CoA must leave from that address, and UDP ${n.coaPort} must be allowed from it (run the setup again).`,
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
    // Read-only toward the router; stores a manual run's answered test CoA (DB only).
    const m = await this.finalizeManual(n);
    const manual = m ? this.manualViewOf({ ...n, manualConfig: m }, m) : null;
    const superseded = supersededAttempt(s, m);
    const state = setupState(s, now);
    const done0 = completedAt(s);
    const active = state === 'pending';
    const av = s?.autoVerify && s.autoVerify.attemptId === s.attemptId ? s.autoVerify : null;
    const astate = attemptState(s, now);
    const attempt =
      s && astate !== 'none'
        ? {
            state: astate,
            superseded,
            cancelledAt: s.cancelledAt?.toISOString() ?? null,
            link: (s.fetchedAt ? 'used' : s.expiresAt.getTime() < now ? 'expired' : 'unused') as
              'unused' | 'used' | 'expired',
            issuedAt: s.issuedAt.toISOString(),
            linkExpiresAt: s.expiresAt.toISOString(),
            attemptExpiresAt: new Date(s.issuedAt.getTime() + ATTEMPT_MS).toISOString(),
            fetchedAt: s.fetchedAt?.toISOString() ?? null,
            reportedAt: s.reportedAt?.toISOString() ?? null,
            errors: s.errors ?? [],
            configCheck:
              s.configCheck && s.configCheck.attemptId === s.attemptId
                ? {
                    at: s.configCheck.at.toISOString(),
                    ok: s.configCheck.ok,
                    mismatches: s.configCheck.mismatches,
                  }
                : null,
            verification: av
              ? {
                  state: av.state,
                  tries: av.tries,
                  nextAt: av.nextAt?.toISOString() ?? null,
                  message: av.message ?? null,
                }
              : null,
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
      // Kept as history; it does not judge a router configured or verified another way.
      if (attempt.superseded && attempt.state !== 'confirmed')
        return {
          key: 'script',
          state: 'skip',
          label,
          detail: attempt.cancelledAt
            ? `The automatic setup attempt was cancelled ${attempt.cancelledAt} (kept in the history).`
            : `The automatic setup attempt (${attempt.state}) is older than the manual configuration verification: kept in the history, not checked any more.${attempt.link === 'unused' ? ' Its link still works until it expires; cancel it if it is not needed.' : ''}`,
        };
      const active = av?.state === 'scheduled' || av?.state === 'running';
      const soft = attempt.errors.filter((x) => !criticalErrors([x]).length);
      const softNote = soft.length
        ? ` Sections with errors (they kept their previous config): ${soft.join(', ')}.`
        : '';
      switch (attempt.state) {
        case 'confirmed':
          return {
            key: 'script',
            state: soft.length ? 'warn' : 'ok',
            label,
            detail: attempt.reportedAt
              ? `Reported back and confirmed${attempt.configCheck ? ': RADIUS settings read back from the router' : ' by the report (no API login to read settings back)'}.${softNote}`
              : `Confirmed over the API: this attempt’s RADIUS settings are on the router. No report arrived (the router may not trust the panel’s certificate), so sections other than RADIUS, PPP AAA and CoA are unconfirmed.${softNote}`,
          };
        case 'failed': {
          const crit = criticalErrors(attempt.errors);
          const mm = attempt.configCheck && !attempt.configCheck.ok ? attempt.configCheck.mismatches : [];
          return {
            key: 'script',
            state: 'fail',
            label,
            detail: [
              crit.length ? `Failed on the router in: ${crit.join(', ')}.` : '',
              mm.length ? `Settings read back from the router do not match: ${mm.join(', ')}.` : '',
              'RADIUS service on this router is not as the setup configures it: fix it and run the setup again.',
            ]
              .filter(Boolean)
              .join(' '),
          };
        }
        case 'reported':
          return active
            ? {
                key: 'script',
                state: 'pending',
                label,
                detail: `Reported back; the panel is reading the RADIUS settings back from the router.${softNote}`,
              }
            : {
                key: 'script',
                state: 'warn',
                label,
                detail: `Reported back, but not confirmed on the router: ${av?.message ?? 'the settings could not be read back'}. Re-test once the panel can reach the router API.${softNote}`,
              };
        case 'ran':
          return {
            key: 'script',
            state: active ? 'pending' : 'warn',
            label,
            detail: active
              ? 'This attempt’s mark is on the router; the panel is reading the rest back.'
              : `This attempt’s mark is on the router, but its settings were not confirmed: ${av?.message ?? 'Re-test'}.`,
          };
        case 'downloaded':
          return {
            key: 'script',
            state: 'pending',
            label,
            detail: av
              ? 'The router downloaded the script. A download is not proof it ran: waiting for the report; the panel also checks the router itself.'
              : 'The router downloaded the script; waiting for its report.',
          };
        case 'issued':
          return {
            key: 'script',
            state: 'pending',
            label,
            detail:
              attempt.link === 'expired'
                ? `The command expired unused. A downloaded file can still run until ${attempt.attemptExpiresAt}; then Re-test.`
                : 'Link issued, not used yet: paste the command into the router terminal.',
          };
        default:
          return done0
            ? {
                key: 'script',
                state: 'warn',
                label,
                detail: `The last setup attempt was not confirmed; the router keeps its earlier setup (${done0.toISOString()}).`,
              }
            : {
                key: 'script',
                state: 'fail',
                label,
                detail:
                  'The setup was not confirmed (no report, no mark on the router). If it ran from a file, Re-test; otherwise create a new command.',
              };
      }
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
    if (d?.proxyUntrusted)
      warnings.push(
        `The router’s report reached this server through a proxy (${d.httpPeer ?? d.seenFrom}) that is not in TRUST_PROXY, so the router’s own address is unknown. Add the proxy to TRUST_PROXY. Radius identifies routers by the source of RADIUS packets, not by this address.`,
      );
    if (d?.api.openToAll && !d.api.disabled && !s?.options.restrictApiService)
      warnings.push(
        'The router’s api service is open to every address (Available From is empty); the setup did not change that. Only the panel’s own login is limited to the panel’s IPs, and the firewall rules the setup adds only let the panel in (nothing is blocked). To limit the service, tick “Limit the router API to the panel” and run the setup again.',
      );
    const coaProblem = this.coaSourceProblem();
    if (coaProblem) warnings.push(coaProblem);
    const e = this.egress.peek();
    // Advisory: this is HTTP egress; CoA is UDP and may be routed differently. The test CoA is the real check.
    if (e?.ip && this.coaSources().length && !this.coaSources().includes(e.ip))
      warnings.push(
        `This server's HTTP traffic leaves from ${e.ip}, not the RADIUS address ${this.coaSources().join(', ')}. If CoA (UDP) leaves the same way, routers ignore it. Advisory only: the test CoA shows whether the router answers.`,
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
    // Configured: this attempt confirmed on the router (management onboarding). Done: also RADIUS traffic seen.
    const configured =
      !!done0 &&
      steps.find((x) => x.key === 'script')?.state === 'ok' &&
      !steps.some((x) => x.state === 'fail');
    const done = configured && steps.find((x) => x.key === 'radius')?.state === 'ok';
    const o = s?.options;
    return {
      steps,
      warnings,
      done,
      configured,
      waiting:
        (active && astate !== 'ran' && !superseded) ||
        (!superseded && (av?.state === 'scheduled' || av?.state === 'running')) ||
        manual?.state === 'checking' ||
        coa.coa.probe === 'queued' ||
        pushOutcome(n.apiPush, m, n.coaProbe, readyOf(n)) === 'confirming' ||
        n.radiusId == null,
      completedAt: done0?.toISOString() ?? null,
      attempt,
      method: configMethod(s, m, manual?.state ?? 'none'),
      routerOsVersion: n.routerOsVersion ?? null,
      guided: n.guidedSetup
        ? {
            generatedAt: n.guidedSetup.generatedAt.toISOString(),
            loginPending: !!n.guidedSetup.password,
            adoptedAt: n.guidedSetup.adoptedAt?.toISOString() ?? null,
          }
        : null,
      manual,
      push: n.apiPush ? this.pushViewOf(n, n.apiPush) : null,
      ready: readyOf(n),
      coa: coa.coa,
      discovered: d
        ? {
            at: d.at.toISOString(),
            identity: d.identity ?? null,
            version: d.version ?? null,
            board: d.board ?? null,
            seenFrom: d.seenFrom,
            httpPeer: d.httpPeer ?? null,
            proxyUntrusted: d.proxyUntrusted ?? false,
            pools: d.pools,
            hotspotProfiles: d.hotspotProfiles,
            dhcpServers: d.dhcpServers,
            pppoeInterfaces: d.pppoeInterfaces,
            uplinks: d.uplinks,
            natted: d.natted,
          }
        : null,
      options: {
        hotspotProfiles: o?.hotspotProfiles ?? n.radiusServices?.hotspotProfiles ?? [],
        dhcpServers: o?.dhcpServers ?? n.radiusServices?.dhcpServers ?? [],
        strictExpired: o?.strictExpired ?? false,
        createApiUser: o?.createApiUser ?? true,
        apiTls: o?.apiTls ?? true,
        allowPlainApi: o?.allowPlainApi ?? (n.api?.enabled === true && n.api.tls === false),
        restrictApiService: o?.restrictApiService ?? false,
        managePools: o?.managePools ?? false,
        fallbackIp: o?.fallback?.ip ?? null,
        fallbackAuthPort: o?.fallback?.authPort ?? null,
        fallbackAcctPort: o?.fallback?.acctPort ?? null,
      },
    };
  }

  // ---- Manual configuration: a router configured by hand, verified read-only (no script, marks or report)

  /** Stores the result of a run whose test CoA was answered, replaced or not run in time (once, by run id). */
  private async finalizeManual(n: NasDeviceDoc): Promise<NasManualConfig | undefined> {
    const m = n.manualConfig;
    if (!m || m.state !== 'checking') return m;
    const o = manualOutcome(m, n.coaProbe);
    if (o.state !== 'verified' && o.state !== 'failed') return m;
    const next: NasManualConfig = {
      ...m,
      state: o.state,
      checks: [
        ...m.checks.filter((c) => c.key !== 'coa'),
        {
          key: 'coa',
          state: o.coa === 'ok' ? 'ok' : 'fail',
          detail:
            o.coa === 'ok'
              ? `Authenticated reply (${n.coaProbe?.result}) to a test for a session that does not exist: path and secret work; no customer was affected.`
              : o.message,
        },
      ],
      finishedAt: new Date(),
      message: o.message,
      ...(o.state === 'verified' ? { lastVerifiedAt: m.requestedAt } : {}),
    };
    const u = await this.nas
      .raw()
      .updateOne(
        { _id: n._id, 'manualConfig.id': m.id, 'manualConfig.state': 'checking' },
        { $set: { manualConfig: next } },
      );
    if (u.modifiedCount === 1)
      await this.audit.record({
        tenantId: n.tenantId,
        actor: { id: 'system:router-setup', type: 'system', name: 'Router setup' },
        action: 'nas.manual_verify_result',
        entity: { type: 'nas', id: n._id.toHexString() },
        after: { runId: m.id, result: o.state, coa: n.coaProbe?.result ?? null },
      });
    return next;
  }

  private manualViewOf(n: NasDeviceDoc, m: NasManualConfig): z.output<typeof manualView> {
    const o = manualOutcome(m, n.coaProbe);
    const state = o.state === 'none' ? 'failed' : o.state;
    const last = state === 'verified' ? m.requestedAt : m.lastVerifiedAt;
    return {
      source: m.source ?? 'admin',
      state,
      method: configMethod(n.setup, m, state),
      message: o.message || m.message || '',
      requestedAt: m.requestedAt.toISOString(),
      finishedAt: m.finishedAt?.toISOString() ?? null,
      lastVerifiedAt: last?.toISOString() ?? null,
      checks: m.checks.map((c) => ({ ...c, label: MANUAL_LABELS[c.key] ?? c.key })),
      connection: m.transport
        ? {
            port: m.transport.port,
            tls: m.transport.tls,
            security: connectionSecurity(m.transport, m.transport.tls),
          }
        : null,
      routerOs: m.routerOs ?? null,
    };
  }

  /**
   * Verify manual configuration (POST, nas.write, audited, shares Re-test's once-a-minute limit). Reads the router over
   * the saved API login and its saved transport (plain only when the admin saved it so), checks the RADIUS entry,
   * services, PPP AAA and CoA settings, then sends a harmless test CoA. Never writes to the router, never changes the
   * saved login, needs no setup attempt. Stops automatic verification of an older attempt so it cannot overwrite this.
   */
  async manualVerify(
    ctx: AuthContext,
    id: ObjectId,
    source?: 'api-push',
    pre?: VerifyReads,
  ): Promise<z.output<typeof manualView>> {
    const n0 = await this.nas.doc(ctx, id, 'manage');
    if ((n0.vendor ?? 'mikrotik') !== 'mikrotik')
      throw new AppError(
        409,
        'CONFLICT',
        'Manual verification reads RouterOS settings: MikroTik routers only.',
      );
    // The saved login; else the login the v6 guided setup created (taken into use below once it logs in).
    if (!n0.api?.password && !n0.guidedSetup?.password)
      throw new AppError(
        409,
        'CONFLICT',
        'Save the router API login first (API login on the router page), or run the guided setup commands. Verification only reads the router with it.',
      );
    if (n0.api?.password && !n0.api.enabled)
      throw new AppError(409, 'CONFLICT', 'The router API login is turned off. Turn it on to verify.');
    const t = this.config.radiusTarget;
    if (!t.host || !isIPv4(t.host))
      throw new AppError(
        409,
        'CONFLICT',
        'RADIUS_PUBLIC_HOST must be this server’s IPv4 address to check the router’s RADIUS entry.',
      );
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
    const g = n && !n.api?.password ? n.guidedSetup : undefined;
    const login = n?.api?.password
      ? { username: n.api.username, password: n.api.password, transport: transport(n.api)! }
      : g?.password
        ? { username: g.username, password: g.password, transport: { port: g.port, tls: g.tls } }
        : null;
    if (!n || !login)
      throw new AppError(
        429,
        'TOO_MANY_ATTEMPTS',
        'A check ran less than a minute ago. Try again shortly.',
        undefined,
        { 'retry-after': '60' },
      );
    const prev = await this.finalizeManual(n);
    const pg = await this.sessions.pgTenant(n.tenantId).catch(() => null);
    const pw = this.crypto.decrypt(login.password, apiAad(n._id));
    // Read-only, and without the secret column (never read, logged or stored). Plain only when saved / consented so.
    const c = pre
      ? {
          ok: true,
          port: pre.port,
          tls: pre.tls,
          pinned: pre.pinned,
          step: null,
          kind: null,
          message: '',
          reads: pre.reads,
        }
      : await this.live.checkAndRead(n, login.username, pw, login.transport, READY_READS);
    await this.live.noteHealth(
      n._id,
      c.ok
        ? { ok: true, tls: c.tls!, pinned: c.pinned, port: c.port! }
        : { ok: false, kind: c.kind ?? 'offline', message: c.message },
      true,
    );
    const label = (k: string) => MANUAL_LABELS[k] ?? k;
    const checks: NasManualConfig['checks'] = [];
    const conn = c.ok ? { port: c.port!, tls: c.tls!, pinned: c.pinned } : undefined;
    // The guided login works: it becomes the saved login, only if nobody saved one meanwhile (version guard).
    let adopted: { port: number; tls: boolean; username: string } | null = null;
    if (conn && g?.password) {
      const next = {
        enabled: true,
        port: conn.port,
        tls: conn.tls,
        username: g.username,
        password: g.password,
      };
      const u = await this.nas.raw().updateOne(
        {
          _id: n._id,
          tenantId: n.tenantId,
          version: n.version,
          'api.password': { $exists: false },
          'guidedSetup.password': g.password,
        },
        {
          $set: { api: next, 'guidedSetup.adoptedAt': now, updatedAt: now },
          $unset: { 'guidedSetup.password': '' },
          $inc: { version: 1 },
        },
      );
      if (u.modifiedCount === 1) {
        this.live.pool.forget(n._id.toHexString());
        adopted = { port: next.port, tls: next.tls, username: next.username };
      }
    }
    let state: NasManualConfig['state'] = 'failed';
    let message: string;
    let routerOs: string | undefined;
    if (conn) {
      checks.push({
        key: 'api',
        state: 'ok',
        detail: `Connected on port ${conn.port}: ${connectionSecurity(conn, conn.tls)}`,
      });
      routerOs = c.reads[3]?.[0]?.version?.slice(0, 64);
      const r = manualConfigCheck(
        { radius: c.reads[0] ?? null, pppAaa: c.reads[1] ?? null, incoming: c.reads[2] ?? null },
        {
          radiusIp: t.host,
          authPort: t.authPort,
          acctPort: t.acctPort,
          coaPort: n.coaPort,
          interimMax: pg?.interim ?? 300,
        },
      );
      checks.push(...r.checks);
      if (r.ok) {
        state = 'checking';
        message = 'Configuration read back; waiting for the router to answer the test CoA.';
        checks.push({
          key: 'coa',
          state: 'pending',
          detail: `Test CoA sent from ${this.coaSources().join(', ') || 'RADIUS_PUBLIC_HOST'}; waiting for the router’s answer.`,
        });
      } else {
        const bad = r.checks.filter((x) => x.state === 'fail').map((x) => label(x.key).toLowerCase());
        message = `Not verified: the router’s configuration does not match (${bad.join('; ')}).`;
        checks.push({ key: 'coa', state: 'skip', detail: 'Not tested: fix the configuration first.' });
      }
    } else {
      checks.push({ key: 'api', state: 'fail', detail: c.message });
      for (const k of ['radius', 'services', 'ppp-aaa', 'coa-config', 'coa'])
        checks.push({ key: k, state: 'skip', detail: 'Not checked: no API connection.' });
      message = `Not verified: the panel could not log in to the router API. ${c.message}`;
    }
    const lastVerifiedAt = prev?.state === 'verified' ? prev.requestedAt : prev?.lastVerifiedAt;
    const probeAt = new Date();
    const m: NasManualConfig = {
      id: randomBytes(6).toString('hex'),
      requestedAt: now,
      requestedBy: ctx.userId.toHexString(),
      state,
      checks,
      message,
      ...(conn ? { transport: conn } : {}),
      ...(routerOs ? { routerOs } : {}),
      ...(source ? { source } : {}),
      ...(state === 'checking' ? { probeRequestedAt: probeAt } : { finishedAt: probeAt }),
      ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    };
    // The admin's newer decision: an older attempt's automatic job stops (its history is kept).
    const av = n.setup?.autoVerify;
    const stop =
      av && (av.state === 'scheduled' || av.state === 'running')
        ? {
            'setup.autoVerify.state': 'failed',
            'setup.autoVerify.message': 'Stopped: the router’s configuration was verified manually.',
          }
        : {};
    // Retry verify after a one-click setup: the second readback runs again too (over the panel's own user).
    const p = n.apiPush;
    const reconfirm =
      p?.state === 'configured' && p.confirm?.state !== 'ok' && p.confirm?.state !== 'running'
        ? {
            'apiPush.confirm': {
              state: 'scheduled' as const,
              tries: 0,
              nextAt: new Date(now.getTime() + PUSH_CONFIRM_MS),
            },
          }
        : {};
    const ready = conn ? { ready: await this.ready.judge(n, c.reads, source ? 'one-click' : 'admin') } : {};
    const write = { manualConfig: m, ...ready, ...stop, ...reconfirm };
    if (state === 'checking') await this.sendProbe(n, manualProbeId(m), {}, write, probeAt);
    else await this.nas.raw().updateOne({ _id: n._id, tenantId: n.tenantId }, { $set: write });
    noteChange({
      after: {
        manualVerification: {
          runId: m.id,
          state,
          checks: Object.fromEntries(checks.map((x) => [x.key, x.state])),
          connection: conn ? { port: conn.port, tls: conn.tls, pinned: conn.pinned } : null,
          routerOs: routerOs ?? null,
        },
        ...(av && 'setup.autoVerify.state' in stop ? { stoppedAutoVerify: av.attemptId } : {}),
        // The guided setup's login logged in and is now the saved API login (password never logged).
        ...(adopted ? { api: { ...adopted, adopted: 'guided-setup' } } : {}),
      },
      entityId: n._id,
    });
    return this.manualViewOf(
      {
        ...n,
        manualConfig: m,
        ...(state === 'checking' ? { coaProbe: { requestedAt: probeAt, attemptId: manualProbeId(m) } } : {}),
      },
      m,
    );
  }

  // ---- One-click setup (API push with the engineer's login)

  /**
   * One-click setup (POST, nas.write, audited): logs in once with the engineer's API user (TLS first; plain only when
   * no TLS session came up and TLS is not required), applies the guided-setup changes over the API, checks that the
   * panel's own address-limited user logs in, saves only that user, then verifies (readback and test CoA) and
   * schedules a second readback ~60 s later. The engineer's password lives in this request only: it is never
   * stored, logged, audited or returned.
   */
  async push(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof pushBody>,
  ): Promise<z.output<typeof pushView>> {
    const n0 = await this.nas.doc(ctx, id, 'manage');
    if ((n0.vendor ?? 'mikrotik') !== 'mikrotik')
      throw new AppError(409, 'CONFLICT', 'One-click setup configures RouterOS: MikroTik routers only.');
    if (n0.status !== 'active')
      throw new AppError(409, 'CONFLICT', 'The router is disabled. Turn it on first.');
    const coaProblem = this.coaSourceProblem();
    if (coaProblem) throw new AppError(409, 'CONFLICT', coaProblem);
    const t = this.config.radiusTarget;
    if (!t.host || !isIPv4(t.host))
      throw new AppError(
        409,
        'CONFLICT',
        'RADIUS_PUBLIC_HOST must be this server’s IPv4 address: routers need it for /radius.',
      );
    if (!n0.ip || !isIPv4(n0.ip)) throw new AppError(409, 'CONFLICT', 'The router needs an IPv4 address');
    // D3: the panel's router user must be limited to the panel's own addresses.
    if (!t.apiSourceIps.length)
      throw new AppError(
        409,
        'CONFLICT',
        'ROUTER_API_SOURCE_IPS is not set on this server, so the panel cannot limit its router user to its own addresses. Set it (with the HA standby panel’s address too) and try again.',
      );
    const rs = this.config.routerSetup;
    // Per ISP and router IP: one ISP's failed logins never lock out another's (whatever the IP index).
    const failKey = `router-push-login:${n0.tenantId.toHexString()}:${n0.ip}`;
    const fails = await this.limiter.peek(failKey);
    if (fails.count >= rs.pushLoginFails)
      throw new AppError(
        429,
        'TOO_MANY_ATTEMPTS',
        `Too many failed logins to ${n0.ip}. Check the user name and password, then try again in ${Math.ceil(fails.retryAfterSecs / 60)} min.`,
        undefined,
        { 'retry-after': String(fails.retryAfterSecs) },
      );
    const now = new Date();
    const n = await this.nas.raw().findOneAndUpdate(
      {
        _id: n0._id,
        tenantId: n0.tenantId,
        status: 'active',
        $or: [{ apiPushLockUntil: { $exists: false } }, { apiPushLockUntil: { $lt: now } }],
      },
      { $set: { apiPushLockUntil: new Date(now.getTime() + PUSH_LOCK_MS) } },
      { returnDocument: 'after' },
    );
    if (!n)
      throw new AppError(
        409,
        'CONFLICT',
        'A setup of this router is already running. Wait for it to finish.',
      );
    try {
      // Counted only once this run holds the router (a refused concurrent submit uses no quota).
      const quota = await this.limiter.hit(`router-push:${n0.tenantId.toHexString()}`, 3600);
      if (quota.count > rs.pushPerHour)
        throw new AppError(
          429,
          'TOO_MANY_ATTEMPTS',
          `One-click setup is limited to ${rs.pushPerHour} runs per hour for this ISP. Try again in ${Math.ceil(quota.retryAfterSecs / 60)} min.`,
          undefined,
          { 'retry-after': String(quota.retryAfterSecs) },
        );
      return await this.pushLocked(ctx, n, b, failKey);
    } finally {
      await this.nas.raw().updateOne({ _id: n._id }, { $unset: { apiPushLockUntil: '' } });
    }
  }

  private async pushLocked(
    ctx: AuthContext,
    n: NasDeviceDoc,
    b: z.output<typeof pushBody>,
    failKey: string,
  ): Promise<z.output<typeof pushView>> {
    const t = this.config.radiusTarget;
    const tenant = await this.mongo.db
      .collection<TenantDoc>('tenants')
      .findOne({ _id: n.tenantId }, { projection: { requireEncryptedRouterApi: 1 } });
    const pin = this.live.pinFor(n);
    const requireTls = mustUseTls({
      requireEncrypted: tenant?.requireEncryptedRouterApi === true,
      tlsSince: n.apiTlsSince ?? null,
      savedTls: !!n.api?.password && n.api.tls,
      pinned: !!pin,
    });
    if (!n.ip) throw new AppError(409, 'CONFLICT', 'The router needs an IPv4 address');
    const host = await this.live.destination(n);
    const started = new Date();
    const base = {
      id: randomBytes(4).toString('hex'),
      requestedAt: started,
      requestedBy: ctx.userId.toHexString(),
      username: b.username,
    };
    const apiPassword = this.apiPassword(n);
    const radiusSecret = this.crypto.decrypt(n.radiusSecret, secretAad(n._id));
    // Nothing the router echoes may carry a credential (the engineer's password is never sent after the login).
    const clean = (m: string) => m.split(b.password).join('[redacted]');
    const msgOpts = { username: b.username, panelIps: t.apiSourceIps, port: b.port, requireTls };
    const failed = (
      e: PushError,
      extra: Partial<NasApiPush> & { attempts: NasApiPush['attempts'] },
    ): Promise<never> =>
      this.pushFailed(
        n,
        {
          ...base,
          state: 'failed',
          message: clean(pushMessage(e, msgOpts)),
          warnings: [],
          steps: [],
          ...(e.detail.step ? { failedStep: e.detail.step } : {}),
          ...(e.detail.routerOs ? { routerOs: e.detail.routerOs } : {}),
          ...extra,
        },
        ctx,
        e,
      );
    const strip = (a: { port: number; tls: boolean; kind: string }[]) =>
      a.map((x) => ({ port: x.port, tls: x.tls, kind: x.kind }));

    let connected: Awaited<ReturnType<typeof connectForPush>>;
    try {
      connected = await connectForPush(
        { host, ...(b.port ? { port: b.port } : {}), username: b.username, password: b.password },
        { requireTls, pin },
        (x) => RouterOsConnection.open(x),
      );
    } catch (e) {
      if (!(e instanceof PushError)) throw e;
      if (e.detail.attempts?.some((a) => a.kind === 'login'))
        await this.limiter.hit(failKey, PUSH_FAIL_WINDOW_S);
      return failed(e, { attempts: strip(e.detail.attempts ?? []) });
    }
    const { conn, port, tls } = connected;
    const attempts = strip(connected.attempts);
    const used = { port, tls };
    // 45 s for the whole push: each command gets what is left (at most 15 s).
    const deadline = started.getTime() + PUSH_BUDGET_MS;
    const budgeted: PushConn = {
      run: (w) => {
        const left = deadline - Date.now();
        return left <= 0
          ? Promise.reject(new PushError('budget', 'budget'))
          : conn.run(w, Math.min(15_000, left));
      },
      close: () => conn.close(),
    };
    const pg = await this.sessions.pgTenant(n.tenantId).catch(() => null);
    let result: PushResult;
    try {
      result = await pushSetup(budgeted, {
        username: b.username,
        radiusIp: t.host!,
        radiusSecret,
        authPort: t.authPort,
        acctPort: t.acctPort,
        srcAddress: n.ip,
        interimSeconds: pg?.interim ?? 300,
        coaPort: n.coaPort,
        coaIps: this.coaSources(),
        fallbackIp: n.setup?.options?.fallback?.ip ?? '',
        apiIps: t.apiSourceIps,
        apiPassword,
        // The panel's own user may write only when it logs in over api-ssl (it uses this same transport).
        writePolicy: tls,
        attemptId: base.id,
      });
    } catch (e) {
      const pe =
        e instanceof PushError
          ? e
          : e instanceof RouterOsError
            ? new PushError('budget', 'connection lost or too slow')
            : null;
      if (!pe) throw e;
      return failed(pe, { attempts, transport: used });
    } finally {
      conn.close();
    }

    // The panel's own user must log in from here before it replaces any saved login. The same session reads what
    // Verify needs, so Verify does not log in again (one login less: RouterOS 7 throttles rapid logins).
    let own: RouterOsError | null = null;
    const pinned = !!(tls && pin && pin.port === port);
    let verifyReads: VerifyReads | undefined;
    try {
      const c = await RouterOsConnection.open({
        host,
        port,
        tls,
        username: API_USER,
        password: apiPassword,
        ...(pinned ? { pin: pin!.fingerprint } : {}),
      });
      const reads: VerifyReads['reads'] = [];
      for (const words of READY_READS)
        reads.push(
          await c.run(words, 10_000).then(
            (x) => x.re,
            () => null,
          ),
        );
      c.close();
      verifyReads = { port, tls, pinned, reads };
    } catch (e) {
      if (!(e instanceof RouterOsError)) throw e;
      own = e;
    }
    const steps = result.steps.map((x) => ({
      key: x.key,
      changed: x.changed,
      ...(x.note ? { note: x.note } : {}),
    }));
    if (own)
      return this.pushFailed(
        n,
        {
          ...base,
          state: 'failed',
          routerOs: result.routerOs,
          transport: used,
          attempts,
          steps,
          failedStep: 'readback',
          message: `The router is configured, but the panel’s own user ${API_USER} could not log in from this server (${own.kind}). It accepts only ${t.apiSourceIps.join(', ')}: check that this server’s outbound address is one of them (an HA standby panel needs its own address listed too), then submit again.`,
          warnings: [],
        },
        ctx,
        null,
      );

    const warnings = await this.pushWarnings(n, result, used);
    const record: NasApiPush = {
      ...base,
      state: 'configured',
      routerOs: result.routerOs,
      transport: used,
      attempts,
      steps,
      message: `Configured over the ${tls ? 'encrypted (api-ssl)' : 'unencrypted'} API on port ${port}.`,
      warnings,
      confirm: { state: 'scheduled', tries: 0, nextAt: new Date(Date.now() + PUSH_CONFIRM_MS) },
    };
    const api = {
      enabled: true,
      ...(n.api?.host ? { host: n.api.host } : {}),
      port,
      tls,
      username: API_USER,
      password: this.crypto.encrypt(apiPassword, apiAad(n._id)),
    };
    const u = await this.nas.raw().updateOne(
      { _id: n._id, tenantId: n.tenantId, version: n.version },
      {
        $set: { api, apiPush: record, routerOsVersion: result.major, updatedAt: new Date() },
        // The Verify right after belongs to this push: not held back by an earlier run's once-a-minute limit.
        $unset: { 'guidedSetup.password': '', 'setup.pendingApi': '', verifyAt: '' },
        $inc: { version: 1 },
        ...(tls ? { $min: { apiTlsSince: started } } : {}),
      },
    );
    if (u.modifiedCount !== 1)
      return this.pushFailed(
        n,
        {
          ...base,
          state: 'failed',
          routerOs: result.routerOs,
          transport: used,
          attempts,
          steps,
          failedStep: 'save',
          message: 'The router is configured, but its record in the panel changed meanwhile. Submit again.',
          warnings,
        },
        ctx,
        null,
      );
    this.live.pool.forget(n._id.toHexString());
    // No entityId: kept next to the verification's own entry (noteChange keeps one note per entity).
    noteChange({
      before: { api: n.api ? { ...transport(n.api), username: n.api.username } : null },
      after: { api: { ...used, username: API_USER }, apiPush: this.pushAudit(record) },
    });
    // First readback and test CoA (Verify): its result decides Operational together with the second readback.
    let verifyNote: string | null = null;
    await this.manualVerify(ctx, n._id, 'api-push', verifyReads).catch((e: unknown) => {
      verifyNote =
        e instanceof AppError && e.status === 429 ? null : e instanceof Error ? e.message : String(e);
    });
    const fresh = await this.nas.raw().findOne({ _id: n._id });
    const view = this.pushViewOf(fresh ?? { ...n, apiPush: record }, record);
    return verifyNote
      ? { ...view, warnings: [...view.warnings, `Verification did not run: ${verifyNote}`] }
      : view;
  }

  /** Warnings for a configured router (shown and audited; never blocking). */
  private async pushWarnings(
    n: NasDeviceDoc,
    r: PushResult,
    transport: { port: number; tls: boolean },
  ): Promise<string[]> {
    const w: string[] = [];
    if (!transport.tls)
      w.push(
        'Unencrypted: the API login and the router data crossed the network unencrypted. Delete or disable the temporary admin API user on the router now, and turn on api-ssl.',
      );
    else w.push('The panel did not keep your login: you can delete the API user you made for this setup.');
    const note = (k: string) => r.steps.find((x) => x.key === k)?.note;
    if (note('radius') === 'foreign-entry')
      w.push(
        `A RADIUS entry for ${this.config.radiusTarget.host} that the panel did not make exists on the router: it was left as it is, and the verification checks it.`,
      );
    if (note('radius') === 'not-ppp')
      w.push('The panel’s RADIUS entry is not used for PPP: add ppp to its service.');
    // D4: shared secrets are flagged, never blocked.
    const mine = this.crypto.decrypt(n.radiusSecret, secretAad(n._id));
    const others = this.nas
      .raw()
      .find(
        { tenantId: n.tenantId, _id: { $ne: n._id }, status: { $ne: 'deleted' } },
        { projection: { radiusSecret: 1 } },
      );
    for await (const o of others) {
      let same = false;
      try {
        same = this.crypto.decrypt(o.radiusSecret, secretAad(o._id)) === mine;
      } catch {
        // unreadable secret: not comparable
      }
      if (same) {
        w.push(
          'Another router of this ISP uses the same RADIUS secret. Give each router its own (Edit → Rotate secret).',
        );
        break;
      }
    }
    return w;
  }

  /** Records a refused or failed push (status and audit: never a credential) and answers with its message. */
  private async pushFailed(
    n: NasDeviceDoc,
    record: NasApiPush,
    ctx: AuthContext,
    e: PushError | null,
  ): Promise<never> {
    await this.nas.raw().updateOne({ _id: n._id, tenantId: n.tenantId }, { $set: { apiPush: record } });
    await this.audit.record({
      tenantId: n.tenantId,
      actor: actorOf(ctx),
      action: 'nas.setup_push',
      entity: { type: 'nas', id: n._id.toHexString() },
      after: { apiPush: this.pushAudit(record) },
    });
    const transportFail = e?.code === 'transport';
    throw new AppError(
      transportFail || e?.code === 'trap' || e?.code === 'budget' ? 424 : 409,
      transportFail ? 'ROUTER_UNAVAILABLE' : 'CONFLICT',
      record.message,
      { push: e?.code ?? record.failedStep ?? 'failed', step: record.failedStep ?? null },
    );
  }

  /** The audit entry: version, transport, what TLS ended with and whether plain was used; no credential. */
  private pushAudit(r: NasApiPush) {
    const v = this.pushViewOf(null, r);
    return {
      runId: r.id,
      outcome: r.state,
      username: r.username,
      routerOs: r.routerOs ?? null,
      transport: r.transport ?? null,
      tlsTried: v.tlsTried,
      plainUsed: v.plainUsed,
      attempts: r.attempts,
      steps: Object.fromEntries(r.steps.map((x) => [x.key, x.note ?? (x.changed ? 'changed' : 'unchanged')])),
      failedStep: r.failedStep ?? null,
      message: r.message,
      warnings: r.warnings,
    };
  }

  private pushViewOf(n: NasDeviceDoc | null, r: NasApiPush): z.output<typeof pushView> {
    const first = r.attempts[0];
    const tlsTried = first?.tls && first.kind !== 'ok' ? { port: first.port, kind: first.kind } : null;
    return {
      id: r.id,
      state: r.state,
      at: r.requestedAt.toISOString(),
      username: r.username,
      routerOs: r.routerOs ?? null,
      transport: r.transport
        ? {
            ...r.transport,
            security: connectionSecurity({ tls: r.transport.tls, pinned: false }, r.transport.tls),
          }
        : null,
      tlsTried,
      plainUsed: !!r.transport && !r.transport.tls,
      attempts: r.attempts,
      steps: r.steps.map((x) => ({ key: x.key, changed: x.changed, note: x.note ?? null })),
      failedStep: r.failedStep ?? null,
      message: r.message,
      warnings: r.warnings,
      confirm: r.confirm
        ? {
            state: r.confirm.state,
            at: r.confirm.at?.toISOString() ?? null,
            message: r.confirm.message ?? null,
          }
        : null,
      outcome: pushOutcome(r, n?.manualConfig, n?.coaProbe, n && readyOf(n)),
      operational: pushOutcome(r, n?.manualConfig, n?.coaProbe, n && readyOf(n)) === 'operational',
    };
  }

  /**
   * The second readback (~60 s after a push), over the panel's saved user only: the RADIUS-critical settings must
   * still match. Retries a connection failure up to PUSH_CONFIRM_TRIES; a mismatch fails it. Exposed for tests.
   */
  async runPushConfirms(limit = 20): Promise<number> {
    let done = 0;
    for (; done < limit; done++) {
      const now = new Date();
      const claimId = randomBytes(6).toString('hex');
      const n = await this.nas.raw().findOneAndUpdate(
        {
          status: 'active',
          'apiPush.state': 'configured',
          'apiPush.confirm.state': { $in: ['scheduled', 'running'] },
          'apiPush.confirm.nextAt': { $lte: now },
        },
        {
          $set: {
            'apiPush.confirm.state': 'running',
            'apiPush.confirm.claimId': claimId,
            'apiPush.confirm.nextAt': new Date(now.getTime() + AUTO_RECLAIM_MS),
          },
          $inc: { 'apiPush.confirm.tries': 1 },
        },
        { returnDocument: 'after' },
      );
      if (!n?.apiPush?.confirm) break;
      await this.pushConfirmOne(n, n.apiPush, claimId);
    }
    return done;
  }

  private async pushConfirmOne(n: NasDeviceDoc, p: NasApiPush, claimId: string) {
    const t = this.config.radiusTarget;
    let state: 'ok' | 'failed' | 'scheduled';
    let message: string;
    let ready: NasReady | undefined;
    if (!n.api?.password || !n.api.enabled || n.api.username !== API_USER) {
      state = 'failed';
      message = 'The panel’s router login was changed after the setup: not confirmed.';
    } else {
      const pg = await this.sessions.pgTenant(n.tenantId).catch(() => null);
      const c = await this.live.checkAndRead(
        n,
        API_USER,
        this.crypto.decrypt(n.api.password, apiAad(n._id)),
        { port: n.api.port, tls: n.api.tls },
        READY_READS,
      );
      if (!c.ok) {
        const retry = (p.confirm?.tries ?? 1) < PUSH_CONFIRM_TRIES && c.step !== 'login';
        state = retry ? 'scheduled' : 'failed';
        message = `The panel could not read the router back: ${c.message}`;
      } else {
        ready = await this.ready.judge(n, c.reads);
        const r = manualConfigCheck(
          { radius: c.reads[0] ?? null, pppAaa: c.reads[1] ?? null, incoming: c.reads[2] ?? null },
          {
            radiusIp: t.host ?? '',
            authPort: t.authPort,
            acctPort: t.acctPort,
            coaPort: n.coaPort,
            interimMax: pg?.interim ?? 300,
          },
        );
        // The push's mark is on its RADIUS entry (rewritten on every push; unchanged CoA rules keep an older mark).
        const marked = (c.reads[0] ?? []).some((x) => (x.comment ?? '').includes(` a=${p.id}`));
        const ownEntry = p.steps.find((x) => x.key === 'radius')?.note !== 'foreign-entry';
        const bad = r.checks.filter((x) => x.state === 'fail').map((x) => MANUAL_LABELS[x.key] ?? x.key);
        if (r.ok && (marked || !ownEntry)) {
          state = 'ok';
          message = 'Read back again after a minute: the RADIUS settings are still in place.';
        } else {
          state = 'failed';
          message = r.ok
            ? 'The RADIUS entry this setup made is no longer on the router.'
            : `Read back after a minute, the router’s settings no longer match (${bad.join('; ').toLowerCase()}). Something on the router changed them: check and submit again.`;
        }
      }
    }
    const at = new Date();
    const u = await this.nas.raw().updateOne(
      { _id: n._id, 'apiPush.id': p.id, 'apiPush.confirm.claimId': claimId },
      {
        $set: {
          'apiPush.confirm.state': state,
          'apiPush.confirm.at': at,
          'apiPush.confirm.message': message.slice(0, 300),
          ...(ready ? { ready } : {}),
          ...(state === 'scheduled'
            ? { 'apiPush.confirm.nextAt': new Date(at.getTime() + PUSH_CONFIRM_MS) }
            : {}),
        },
        ...(state === 'scheduled' ? {} : { $unset: { 'apiPush.confirm.nextAt': '' } }),
      },
    );
    if (u.modifiedCount === 1 && state !== 'scheduled')
      await this.audit.record({
        tenantId: n.tenantId,
        actor: { id: 'system:router-setup', type: 'system', name: 'Router setup' },
        action: 'nas.setup_push_confirm',
        entity: { type: 'nas', id: n._id.toHexString() },
        after: { runId: p.id, result: state, message },
      });
  }

  /**
   * Cancels an obsolete setup attempt (POST, nas.write, audited): its link stops working and it is no longer verified
   * automatically; its record (issued, downloaded, report, errors) is kept as history. A confirmed attempt is the
   * router's setup history and is not cancelled.
   */
  async cancelAttempt(ctx: AuthContext, id: ObjectId) {
    const n = await this.nas.doc(ctx, id, 'manage');
    const s = n.setup;
    const st = attemptState(s);
    if (!s?.attemptId || st === 'none')
      throw new AppError(409, 'CONFLICT', 'There is no setup attempt to cancel.');
    if (st === 'confirmed')
      throw new AppError(
        409,
        'CONFLICT',
        'This setup attempt was confirmed on the router; it is the router’s setup history and is not cancelled.',
      );
    if (st !== 'cancelled') {
      const av = s.autoVerify;
      const u = await this.nas.raw().updateOne(
        {
          _id: n._id,
          tenantId: n.tenantId,
          'setup.attemptId': s.attemptId,
          'setup.cancelledAt': { $exists: false },
        },
        {
          $set: {
            'setup.cancelledAt': new Date(),
            'setup.cancelledBy': ctx.userId.toHexString(),
            ...(av && (av.state === 'scheduled' || av.state === 'running')
              ? { 'setup.autoVerify.state': 'failed', 'setup.autoVerify.message': 'Cancelled by an admin.' }
              : {}),
          },
          $unset: { 'setup.tokenHash': '', 'setup.pendingApi': '' },
        },
      );
      if (u.modifiedCount === 1)
        noteChange({
          before: { setupAttempt: { id: s.attemptId, state: st } },
          after: { setupAttempt: { id: s.attemptId, state: 'cancelled' } },
          entityId: n._id,
        });
    }
    return { attempt: 'cancelled' as const };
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

  @Post('nas/:id/setup/manual-verify')
  @Endpoint({
    summary:
      'Verify manual configuration: read-only check of a router configured by hand over the saved API login, then a test CoA (no setup attempt needed; changes nothing on the router)',
    tags: ['nas'],
    audit: 'nas.manual_verify',
    permission: 'nas.write',
    params: idParams,
    response: manualView,
  })
  manualVerify(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.manualVerify(ctx, p.id);
  }

  @Post('nas/:id/setup/guided')
  @Endpoint({
    summary:
      'RouterOS v6 guided setup: step-by-step commands (preflight, RADIUS, PPP AAA, CoA, firewall, API group / user / service, readback) to paste on the router; no download, no trusted CA needed. Verify with manual verification.',
    tags: ['nas'],
    audit: 'nas.setup_guided',
    permission: 'nas.write',
    params: idParams,
    body: guidedBody,
    response: guidedView,
  })
  guided(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof guidedBody>) {
    return this.s.guided(ctx, p.id, b);
  }

  @Post('nas/:id/setup/push')
  @Endpoint({
    summary:
      'One-click setup: the panel logs in once with the engineer’s RouterOS API user (encrypted first; never stored, logged or returned), configures RADIUS, PPP AAA and CoA and its own user (write access only over api-ssl), then verifies',
    tags: ['nas'],
    audit: 'nas.setup_push',
    permission: 'nas.write',
    params: idParams,
    body: pushBody,
    response: pushView,
  })
  push(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof pushBody>) {
    return this.s.push(ctx, p.id, b);
  }

  @Post('nas/:id/setup/cancel')
  @Endpoint({
    summary:
      'Cancel the current (obsolete) automatic setup attempt: its link and automatic verification stop; its history is kept',
    tags: ['nas'],
    audit: 'nas.setup_cancel',
    permission: 'nas.write',
    params: idParams,
    response: z.object({ attempt: z.literal('cancelled') }),
  })
  cancel(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.cancelAttempt(ctx, p.id);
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

  @Get('resellers/:id/router-enroll')
  @Endpoint({
    summary: 'Reseller “Auto-add routers”: on/off and the self-register command',
    tags: ['nas'],
    permission: 'nas.write',
    params: idParams,
    response: enrollView,
  })
  enrollGet(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.s.enrollGet(ctx, p.id);
  }

  @Put('resellers/:id/router-enroll')
  @Endpoint({
    summary: 'Turn “Auto-add routers” on (renew: new command, the old one stops working) or off',
    tags: ['nas'],
    audit: 'reseller.router_enroll',
    permission: 'nas.write',
    params: idParams,
    body: enrollBody,
    response: enrollView,
  })
  enrollSet(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof enrollBody>) {
    return this.s.enrollSet(ctx, p.id, b);
  }

  @Get('nas-enroll/:token')
  @Endpoint({
    auth: 'public',
    summary:
      'Router: self-register under a reseller and fetch its setup script (from the self-register command)',
    tags: ['nas'],
    params: tokenParams,
  })
  async enroll(@Param() p: { token: string }, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const text = await this.s.enroll(p.token, req);
    void reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(text);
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
