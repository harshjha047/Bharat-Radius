import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Param,
  Post,
  Put,
  Query,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { FieldCrypto } from '@isp/shared';
import {
  ScopedDb,
  type MongoHandle,
  type NasDeviceDoc,
  type SubscriberDoc,
  type TenantDoc,
} from '@isp/db-mongo';
import { noteChange } from '../audit/audit.js';
import type { AuthContext } from '../auth/context.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { CONFIG, type Config } from '../config.js';
import { AppError, notFound, tooMany } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { hexId, idParams } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import { SessionsService } from '../sessions/sessions.js';
import { NasService } from './nas.js';
import { normalizeFingerprint, RouterOsError, type RouterOsTarget } from './routeros/client.js';
import { RouterOsPool } from './routeros/pool.js';
import { DestinationError, DestinationPolicy, type DestinationRule } from './routeros/destination.js';
import { candidates, diagnose, loginHelp, probe, stepOf, withPin } from './routeros/probe.js';
import { API_USER } from './routeros/setup-script.js';
import { uplinkOf } from './routeros/uplink.js';
import { connectionSecurity } from './setup-state.js';

/** RouterOS interface names: letters, digits and . _ - / @ < > : space (e.g. "ether1", "<pppoe-raj>", "vlan 100"). */
export const IFACE_NAME = /^[\w.@<>:/ -]{1,64}$/;
const ifaceName = z.string().regex(IFACE_NAME, 'not an interface name');
const apiBody = z.object({
  enabled: z.boolean(),
  /** Default: the router's RADIUS IP. */
  host: z
    .string()
    .trim()
    .refine((s) => isIP(s) !== 0 || /^[a-z0-9.-]{1,253}$/i.test(s), 'must be an IP or host name')
    .nullable()
    .optional(),
  port: z.number().int().min(1).max(65535).default(8728),
  tls: z.boolean().default(false),
  /** Try the given port and 8728 (api) / 8729 (api-ssl), save the one that logs in, and say why when none does. */
  auto: z.boolean().default(false),
  username: z.string().trim().min(1).max(64),
  /** Omit to keep the saved password. */
  password: z.string().min(1).max(128).optional(),
  monitorPorts: z
    .array(z.object({ interface: ifaceName, label: z.string().trim().max(40).optional() }))
    .max(12)
    .default([]),
});
const apiStep = z.enum(['service', 'allowList', 'firewall', 'login']);
const attemptView = z.object({ port: z.number(), tls: z.boolean(), kind: z.string(), message: z.string() });
const apiView = z.object({
  enabled: z.boolean(),
  host: z.string().nullable(),
  port: z.number(),
  tls: z.boolean(),
  username: z.string().nullable(),
  hasPassword: z.boolean(),
  /** The login was created by the panel's setup script (read-only user isp-radius-api). */
  managed: z.boolean(),
  /** IPs the router sees this server connect from: allow them on the API port. */
  sourceIps: z.array(z.string()),
  monitorPorts: z.array(z.object({ interface: z.string(), label: z.string().nullable() })),
  /** Last API call: ok, or the setup step it points at. */
  health: z
    .object({
      ok: z.boolean(),
      at: z.string(),
      kind: z.string().nullable(),
      step: apiStep.nullable(),
      message: z.string().nullable(),
      /** What the last successful connection verified; null = not recorded (older record, or a failure). */
      tls: z.boolean().nullable(),
      /** The router's certificate matched the fingerprint pinned from the setup's verified report. */
      pinned: z.boolean().nullable(),
      /** Plain-language description of what the last successful connection verified; null when it failed. */
      security: z.string().nullable(),
    })
    .nullable(),
  /** Reported by the setup script: the api service has an empty Available From (open to every address). */
  openToAll: z.boolean().nullable(),
});
const putApiView = apiView.extend({
  /** Result of the connection test (auto: every transport tried). */
  check: z
    .object({
      ok: z.boolean(),
      port: z.number().nullable(),
      tls: z.boolean().nullable(),
      /** The router's certificate matched the setup's pinned fingerprint on this test. */
      pinned: z.boolean(),
      step: apiStep.nullable(),
      message: z.string(),
      attempts: z.array(attemptView),
    })
    .nullable(),
});
const infoView = z.object({
  identity: z.string().nullable(),
  version: z.string().nullable(),
  board: z.string().nullable(),
  uptime: z.string().nullable(),
  cpuLoadPct: z.number().nullable(),
  memoryUsedPct: z.number().nullable(),
});
const ifaceView = z.object({
  name: z.string(),
  type: z.string().nullable(),
  running: z.boolean(),
  disabled: z.boolean(),
  comment: z.string().nullable(),
});
const trafficQuery = z.object({
  /** Comma-separated, at most 12. Default: the router's dashboard ports. */
  interfaces: z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(ifaceName).min(1).max(12))
    .optional(),
});
const trafficView = z.object({
  at: z.string(),
  interfaces: z.array(z.object({ name: z.string(), rxBps: z.number(), txBps: z.number() })),
});
const speedView = z.object({
  at: z.string(),
  /** Sum over every monitored port of every router polled: RX ≈ download on uplink ports, TX ≈ upload. */
  rxBps: z.number(),
  txBps: z.number(),
  routers: z.array(
    z.object({ id: z.string(), name: z.string(), rxBps: z.number(), txBps: z.number(), ok: z.boolean() }),
  ),
  /** Only with `choices=1`: routers the caller may pick (same scope as the poll); `reason` says why one has no live speed. */
  choices: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        monitored: z.boolean(),
        reason: z.enum(['no monitored port', 'no router API login']).nullable(),
      }),
    )
    .optional(),
});
type SpeedChoice = NonNullable<z.output<typeof speedView>['choices']>[number];
/** Routers polled per live-speed request (each is one RouterOS call, in parallel). */
const SPEED_MAX_ROUTERS = 40;
/** Routers one request may pick (`nasIds`); all of them are polled. */
const SPEED_MAX_PICK = 50;
/** Routers listed for the picker. */
const SPEED_MAX_CHOICES = 500;
const speedQuery = z.object({
  /** Comma-separated router ids (at most 50); empty = every router. */
  nasIds: z
    .string()
    .optional()
    .transform((s) => [
      ...new Set(
        (s ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.string().regex(/^[0-9a-f]{24}$/, 'router ids, 24 hex characters')).max(SPEED_MAX_PICK))
    .transform((ids) => ids.map((x) => new ObjectId(x))),
  /** 1 = also list the routers the caller may pick (first load, picker opened); polls leave it out. */
  choices: z.enum(['0', '1']).optional(),
});
const SPEED_TTL_MS = 2_000;
/** "Detect uplink ports" calls per user per minute (each reaches up to 50 routers). */
const UPLINK_DETECT_PER_MIN = 5;
const CHOICES_TTL_MS = 60_000;

const portsReason = z.enum([
  'no monitored port',
  'no router API login',
  'no monitored port, no router API login',
]);
const uplinkPortsView = z.object({
  /** Active routers in the live-speed card's scope, and why each one is or is not in its chart. */
  routers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      apiEnabled: z.boolean(),
      /** Last API call worked; null = never called. */
      apiOk: z.boolean().nullable(),
      monitorPorts: z.number(),
      reason: portsReason.nullable(),
      /** The caller may change it (a reseller: routers its branch added), so may run "Detect uplink ports" on it. */
      canManage: z.boolean(),
    }),
  ),
  noPort: z.number(),
  noApi: z.number(),
  /** Routers "Detect uplink ports" can fill: the caller manages it, API login on, no monitored port. */
  detectable: z.number(),
});
/** Routers one "Detect uplink ports" call may take. */
export const UPLINK_DETECT_MAX = 50;
const UPLINK_LABEL = 'Uplink (auto)';
const uplinkDetectBody = z.object({
  nasIds: z
    .array(hexId)
    .min(1)
    .max(UPLINK_DETECT_MAX)
    .transform((ids) => [...new Set(ids)].map((x) => new ObjectId(x))),
});
const uplinkDetectView = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      outcome: z.enum(['set', 'skipped', 'failed']),
      /** The port saved (set) or already monitored (skipped); null otherwise. */
      interface: z.string().nullable(),
      reason: z.string().nullable(),
    }),
  ),
});
type UplinkResult = z.output<typeof uplinkDetectView>['results'][number];

const pingQuery = z.object({
  address: z
    .string()
    .trim()
    .refine((s) => isIP(s) !== 0 || /^[a-z0-9.-]{1,253}$/i.test(s), 'must be an IP or host name')
    .default('8.8.8.8'),
});
const pingView = z.object({
  address: z.string(),
  sent: z.number(),
  received: z.number(),
  lossPct: z.number(),
  minMs: z.number().nullable(),
  avgMs: z.number().nullable(),
  maxMs: z.number().nullable(),
  lastMs: z.number().nullable(),
});
const liveSpeedView = z.object({
  online: z.boolean(),
  nasName: z.string().nullable(),
  interface: z.string().nullable(),
  downloadBps: z.number().nullable(),
  uploadBps: z.number().nullable(),
  /** Why live speed is not available (offline, no API login, router error). */
  note: z.string().nullable(),
});

const aad = (id: ObjectId) => `nas.api:${id.toHexString()}`;
const num = (v: string | undefined) => (v === undefined || v === '' ? null : Number(v));

/** RouterOS durations: "12ms", "12ms345us", "1s20ms", "850us" → milliseconds. */
export function rttMs(v: string | undefined): number | null {
  if (!v) return null;
  let ms = 0;
  let any = false;
  for (const [, n, u] of v.matchAll(/(\d+(?:\.\d+)?)(ms|us|s)/g)) {
    any = true;
    ms += Number(n) * (u === 's' ? 1000 : u === 'us' ? 0.001 : 1);
  }
  return any ? Math.round(ms * 100) / 100 : null;
}

/** Once an encrypted login worked on this router (apiTlsSince), only TLS transports are tried (F4 candidates). */
export function sticky(
  n: Pick<NasDeviceDoc, 'apiTlsSince'>,
  preferred?: { port: number; tls: boolean },
): { port: number; tls: boolean } | undefined {
  return n.apiTlsSince && preferred ? { ...preferred, tls: true } : preferred;
}

export function routerError(e: unknown, apiSourceIps: readonly string[] = []): AppError {
  if (e instanceof RouterOsError) {
    const status =
      e.kind === 'trap'
        ? 400
        : e.kind === 'login' || e.kind === 'refused' || e.kind === 'portClosed' || e.kind === 'tls'
          ? 424
          : 504;
    const ips = apiSourceIps.length
      ? apiSourceIps.map((ip) => `${ip}/32`).join(', ')
      : 'this server’s outbound IP';
    const fix =
      e.kind === 'refused'
        ? apiSourceIps.length
          ? `. On the router, add ${ips} to that address list (keep the entries already there)`
          : '. On the router, add this server’s outbound IP to that address list (keep the entries already there)'
        : e.kind === 'offline'
          ? `. Allow ${ips} to the API port in the router’s firewall (input chain), and check the address`
          : e.kind === 'portClosed' || e.kind === 'tls'
            ? '. Router → API login → Save and connect finds the right port by itself'
            : e.kind === 'login'
              ? `. ${loginHelp(apiSourceIps)}`
              : '';
    return new AppError(
      status,
      e.kind === 'trap' ? 'VALIDATION_FAILED' : 'ROUTER_UNAVAILABLE',
      e.message + fix,
      { kind: e.kind, step: stepOf(e.kind) },
    );
  }
  return e instanceof AppError ? e : new AppError(502, 'ROUTER_UNAVAILABLE', 'Router API failed');
}

@Injectable()
export class RouterLiveService implements OnModuleDestroy {
  readonly pool = new RouterOsPool();

  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(FieldCrypto) private readonly crypto: FieldCrypto,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(NasService) private readonly nasDevices: NasService,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {
    this.destinations = new DestinationPolicy(config.routerSetup.apiBlockedCidrs, {
      allowLoopback: config.routerSetup.apiAllowLoopback,
    });
  }

  onModuleDestroy() {
    this.pool.close();
  }

  /** Live tools and API credentials: staff, or the reseller that added the router. */
  private nas(ctx: AuthContext, id: ObjectId) {
    return this.nasDevices.doc(ctx, id, 'manage');
  }

  private readonly destinations: DestinationPolicy;
  /** Approved private networks for the router's tenant (read each time: an admin change applies at once). */
  private async rule(n: NasDeviceDoc): Promise<DestinationRule> {
    const t = await this.mongo.db
      .collection<TenantDoc>('tenants')
      .findOne({ _id: n.tenantId }, { projection: { routerApiNetworks: 1 } });
    const networks = t?.routerApiNetworks ?? [];
    return { networks, allowAllPrivate: !networks.length && !n.resellerId };
  }

  /** The approved IP to connect to for this router (every API connection goes through here). */
  async destination(n: NasDeviceDoc, host = n.api?.host ?? n.ip): Promise<string> {
    if (!host) throw new AppError(409, 'CONFLICT', 'The router has no IP address');
    try {
      return await this.destinations.resolve(host, await this.rule(n));
    } catch (e) {
      if (e instanceof DestinationError)
        throw new AppError(403, 'FORBIDDEN', e.message, { kind: 'destination', step: null });
      throw e;
    }
  }

  /**
   * The api-ssl certificate the setup created, from the router's certificate-checked report (CHR-008): connections
   * to that port must present it. None for certificates the setup did not create or reports without a fingerprint.
   */
  pinFor(n: NasDeviceDoc): { port: number; fingerprint: string } | null {
    const s = n.discovered?.apiSsl;
    const fp = s?.fingerprint ? normalizeFingerprint(s.fingerprint) : '';
    return s?.managed && /^[0-9a-f]{64}$/.test(fp) ? { port: s.port, fingerprint: fp } : null;
  }

  private async target(n: NasDeviceDoc): Promise<RouterOsTarget> {
    if (!n.api?.enabled) {
      throw new AppError(
        409,
        'CONFLICT',
        'Set up this router’s API login first (Routers → Live → API login)',
      );
    }
    return {
      host: await this.destination(n),
      port: n.api.port,
      tls: n.api.tls,
      username: n.api.username,
      password: this.crypto.decrypt(n.api.password, aad(n._id)),
      ...withPin([{ port: n.api.port, tls: n.api.tls }], this.pinFor(n))[0],
    };
  }

  /**
   * One RouterOS API command on a router the caller was already authorised for (IP pools, Hotspot and DHCP). The only
   * path for changes with the panel's saved login: never over the unencrypted api.
   */
  async command(n: NasDeviceDoc, words: string[], timeoutMs?: number) {
    if (!words[0]!.endsWith('/print') && !n.api?.tls)
      throw new AppError(
        409,
        'CONFLICT',
        'The panel changes a router only over api-ssl; this one uses the unencrypted api.',
      );
    return this.run(n, words, timeoutMs);
  }

  private async run(n: NasDeviceDoc, words: string[], timeoutMs?: number) {
    const target = await this.target(n);
    try {
      const r = await this.pool.run(`${n._id.toHexString()}:${n.version}`, target, words, timeoutMs);
      // The pool connection used this target: TLS and the pin (when there is one) were checked on it.
      void this.noteHealth(n._id, {
        ok: true,
        tls: target.tls,
        pinned: target.tls && !!target.pin,
        port: target.port,
      });
      return r;
    } catch (e) {
      if (e instanceof RouterOsError && e.kind !== 'trap')
        void this.noteHealth(n._id, { ok: false, kind: e.kind, message: e.message });
      throw routerError(e, this.config.radiusTarget.apiSourceIps);
    }
  }

  private readonly healthSeen = new Map<string, { sig: string; at: number }>();

  /**
   * Keeps nas.apiHealth current for the router list: written on a change (including what the connection verified),
   * else at most once a minute.
   */
  noteHealth(
    id: ObjectId,
    h: { ok: boolean; kind?: string; message?: string; tls?: boolean; pinned?: boolean; port?: number },
    /** Setup checks: always record (the time is evidence for the current attempt). */
    force = false,
  ): Promise<void> {
    const key = id.toHexString();
    const prev = this.healthSeen.get(key);
    const now = Date.now();
    const sig = `${h.ok}|${h.kind ?? ''}|${h.tls ?? ''}|${h.pinned ?? ''}|${h.port ?? ''}`;
    if (!force && prev && prev.sig === sig && now - prev.at < 60_000) return Promise.resolve();
    if (this.healthSeen.size > 10_000) this.healthSeen.clear();
    this.healthSeen.set(key, { sig, at: now });
    const apiHealth = {
      ok: h.ok,
      at: new Date(now),
      ...(h.kind ? { kind: h.kind } : {}),
      ...(h.message ? { message: h.message.slice(0, 300) } : {}),
      ...(h.ok && h.tls !== undefined ? { tls: h.tls, pinned: h.tls && !!h.pinned } : {}),
      ...(h.ok && h.port ? { port: h.port } : {}),
    };
    // An encrypted login worked: remembered (first time only), so the plain api is never used again (no downgrade).
    const tlsSeen = h.ok && h.tls ? { $min: { apiTlsSince: new Date(now) } } : {};
    return this.nasDevices
      .raw()
      .updateOne({ _id: id }, { $set: { apiHealth }, ...tlsSeen })
      .then(
        () => undefined,
        () => {
          this.healthSeen.delete(key);
        },
      );
  }

  /** Every transport at once with the saved login; the saved one first. Closes what it opened. */
  /**
   * Tries the transports at once with the given login (closes what it opened). A TLS preference is never answered
   * with plain: only an admin who allows plain gets plain candidates (F4).
   */
  async check(
    n: NasDeviceDoc,
    username: string,
    password: string,
    preferred?: { port: number; tls: boolean },
    host?: string,
  ) {
    const ip = await this.destination(n, host ?? n.api?.host ?? n.ip);
    const r = await probe(ip, username, password, withPin(candidates(sticky(n, preferred)), this.pinFor(n)));
    r.ok?.conn.close();
    const diag = r.ok ? null : diagnose(r.attempts, this.config.radiusTarget.apiSourceIps, username);
    return {
      ok: !!r.ok,
      port: r.ok?.port ?? null,
      tls: r.ok?.tls ?? null,
      pinned: !!r.ok && r.ok.tls && !!r.ok.pin,
      step: diag?.step ?? null,
      kind: diag?.kind ?? null,
      message: r.ok
        ? `Connected on port ${r.ok.port} (${r.ok.tls ? (r.ok.pin ? 'api-ssl, encrypted; certificate matches the one the setup created' : 'api-ssl, encrypted; router identity not verified') : 'api, unencrypted'})`
        : diag!.message,
      attempts: r.attempts,
    };
  }

  /**
   * Like check, then runs each command on the connection that logged in (one session, closed after); a command the
   * router refuses gives null. Used to read the setup attempt's mark and RADIUS-critical config back.
   */
  async checkAndRead(
    n: NasDeviceDoc,
    username: string,
    password: string,
    preferred: { port: number; tls: boolean },
    commands: string[][],
  ) {
    const ip = await this.destination(n);
    const r = await probe(ip, username, password, withPin(candidates(sticky(n, preferred)), this.pinFor(n)));
    const reads: (Record<string, string>[] | null)[] = [];
    if (r.ok) {
      for (const words of commands)
        reads.push(
          await r.ok.conn.run(words, 10_000).then(
            (x) => x.re,
            () => null,
          ),
        );
      r.ok.conn.close();
    }
    const diag = r.ok ? null : diagnose(r.attempts, this.config.radiusTarget.apiSourceIps, username);
    return {
      ok: !!r.ok,
      port: r.ok?.port ?? null,
      tls: r.ok?.tls ?? null,
      pinned: !!r.ok && r.ok.tls && !!r.ok.pin,
      step: diag?.step ?? null,
      kind: diag?.kind ?? null,
      message: r.ok
        ? `Connected on port ${r.ok.port} (${r.ok.tls ? (r.ok.pin ? 'api-ssl, encrypted; certificate matches the one the setup created' : 'api-ssl, encrypted; router identity not verified') : 'api, unencrypted'})`
        : diag!.message,
      reads,
    };
  }

  /**
   * Setup verification (POST, nas.write, audited): re-tests the saved login and saves a different working port /
   * TLS only if nobody changed the router meanwhile. Never turns a disabled login on, never downgrades TLS.
   */
  async retest(n: NasDeviceDoc) {
    if (!n.api?.password || !n.api.enabled) return null;
    const c = await this.check(n, n.api.username, this.crypto.decrypt(n.api.password, aad(n._id)), {
      port: n.api.port,
      tls: n.api.tls,
    });
    void this.noteHealth(
      n._id,
      c.ok
        ? { ok: true, tls: c.tls!, pinned: c.pinned, port: c.port! }
        : { ok: false, kind: c.kind ?? 'offline', message: c.message },
    );
    let saved = false;
    if (c.ok && (c.port !== n.api.port || c.tls !== n.api.tls)) {
      const u = await this.nasDevices
        .raw()
        .updateOne(
          { _id: n._id, version: n.version, 'api.enabled': true },
          { $set: { 'api.port': c.port!, 'api.tls': c.tls!, updatedAt: new Date() }, $inc: { version: 1 } },
        );
      saved = u.modifiedCount === 1;
      if (saved) {
        this.pool.forget(n._id.toHexString());
        noteChange({
          before: { api: { port: n.api.port, tls: n.api.tls } },
          after: { api: { port: c.port, tls: c.tls } },
          entityId: n._id,
        });
      }
    }
    return { ...c, saved };
  }

  getApi = async (ctx: AuthContext, id: ObjectId): Promise<z.output<typeof apiView>> => {
    const n = await this.nas(ctx, id);
    return this.apiOf(n);
  };

  private apiOf(n: NasDeviceDoc): z.output<typeof apiView> {
    const h = n.apiHealth;
    return {
      enabled: n.api?.enabled ?? false,
      host: n.api?.host ?? null,
      port: n.api?.port ?? 8728,
      tls: n.api?.tls ?? false,
      username: n.api?.username ?? null,
      hasPassword: !!n.api?.password,
      managed: n.api?.username === API_USER,
      sourceIps: this.config.radiusTarget.apiSourceIps,
      monitorPorts: (n.monitorPorts ?? []).map((p) => ({ interface: p.interface, label: p.label ?? null })),
      health: h
        ? {
            ok: h.ok,
            at: h.at.toISOString(),
            kind: h.kind ?? null,
            step: h.kind ? stepOf(h.kind as RouterOsError['kind']) : null,
            message: h.message ?? null,
            tls: h.ok ? (h.tls ?? null) : null,
            pinned: h.ok ? (h.pinned ?? null) : null,
            security: h.ok ? connectionSecurity(h, n.api?.tls ?? false) : null,
          }
        : null,
      openToAll: n.discovered ? n.discovered.api.openToAll : null,
    };
  }

  async putApi(
    ctx: AuthContext,
    id: ObjectId,
    b: z.output<typeof apiBody>,
  ): Promise<z.output<typeof putApiView>> {
    const cur = await this.nas(ctx, id);
    if (!b.password && !cur.api?.password) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Enter the API password');
    }
    if (b.enabled && !b.tls && !b.auto && cur.apiTlsSince)
      throw new AppError(
        409,
        'CONFLICT',
        'This router answered encrypted (api-ssl) before, so the panel does not use the unencrypted api for it. Keep api-ssl on.',
      );
    const password = b.password ?? this.crypto.decrypt(cur.api!.password, aad(id));
    const host = b.host ?? cur.ip;
    // A destination the panel may not reach is refused before it is saved (F7).
    if (b.enabled) await this.destination(cur, host);
    const check =
      b.auto && b.enabled
        ? await this.check(cur, b.username, password, { port: b.port, tls: b.tls }, host)
        : null;
    const api: NonNullable<NasDeviceDoc['api']> = {
      enabled: b.enabled,
      ...(b.host ? { host: b.host } : {}),
      port: check?.ok ? check.port! : b.port,
      // Never saved as plain once an encrypted login worked (auto mode only tried TLS then).
      tls: check?.ok ? check.tls! : b.tls || !!cur.apiTlsSince,
      username: b.username,
      password: b.password ? this.crypto.encrypt(b.password, aad(id)) : cur.api!.password,
    };
    const monitorPorts = b.monitorPorts.map((p) => ({
      interface: p.interface,
      ...(p.label ? { label: p.label } : {}),
    }));
    // Not a RADIUS change: no outbox row, FreeRADIUS is untouched. version++ opens a fresh API session.
    const u = await this.nasDevices.raw().findOneAndUpdate(
      { _id: id, tenantId: cur.tenantId, status: { $ne: 'deleted' } },
      {
        $set: { api, monitorPorts, updatedAt: new Date(), updatedBy: ctx.userId.toHexString() },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!u) throw notFound('Router');
    this.pool.forget(id.toHexString());
    if (check)
      void this.noteHealth(
        id,
        check.ok
          ? { ok: true, tls: check.tls!, pinned: check.pinned, port: check.port! }
          : { ok: false, kind: check.kind ?? 'offline', message: check.message },
      );
    noteChange({
      before: { api: cur.api ? { ...cur.api, password: '•' } : null, monitorPorts: cur.monitorPorts },
      after: { api: { ...api, password: '•' }, monitorPorts },
      entityId: id,
    });
    const view = this.apiOf(u);
    return {
      ...view,
      health: check
        ? {
            ok: check.ok,
            at: new Date().toISOString(),
            kind: check.kind,
            step: check.step,
            message: check.ok ? null : check.message,
            tls: check.ok ? check.tls : null,
            pinned: check.ok ? check.pinned : null,
            security: check.ok
              ? connectionSecurity({ tls: check.tls!, pinned: check.pinned }, check.tls!)
              : null,
          }
        : view.health,
      check,
    };
  }

  async info(ctx: AuthContext, id: ObjectId): Promise<z.output<typeof infoView>> {
    const n = await this.nas(ctx, id);
    const [res, ident] = await Promise.all([
      this.run(n, ['/system/resource/print']),
      this.run(n, ['/system/identity/print']),
    ]);
    const r = res.re[0] ?? {};
    const total = num(r['total-memory']);
    const free = num(r['free-memory']);
    return {
      identity: ident.re[0]?.name ?? null,
      version: r.version ?? null,
      board: r['board-name'] ?? null,
      uptime: r.uptime ?? null,
      cpuLoadPct: num(r['cpu-load']),
      memoryUsedPct: total && free !== null ? Math.round(((total - free) / total) * 1000) / 10 : null,
    };
  }

  async interfaces(ctx: AuthContext, id: ObjectId) {
    const n = await this.nas(ctx, id);
    const r = await this.run(n, ['/interface/print', '=.proplist=name,type,running,disabled,comment']);
    return r.re
      .filter((x) => x.name)
      .map((x) => ({
        name: x.name!,
        type: x.type ?? null,
        running: x.running === 'true',
        disabled: x.disabled === 'true',
        comment: x.comment ?? null,
      }));
  }

  private async monitor(n: NasDeviceDoc, names: string[], timeoutMs?: number) {
    const r = await this.run(
      n,
      ['/interface/monitor-traffic', `=interface=${names.join(',')}`, '=once='],
      timeoutMs,
    );
    return r.re.map((x) => ({
      name: x.name ?? names[0]!,
      rxBps: num(x['rx-bits-per-second']) ?? 0,
      txBps: num(x['tx-bits-per-second']) ?? 0,
    }));
  }

  async traffic(ctx: AuthContext, id: ObjectId, names: string[] | undefined) {
    const n = await this.nas(ctx, id);
    const list = names ?? (n.monitorPorts ?? []).map((p) => p.interface);
    if (!list.length)
      throw new AppError(400, 'VALIDATION_FAILED', 'Choose interfaces (or set dashboard ports)');
    return { at: new Date().toISOString(), interfaces: await this.monitor(n, list) };
  }

  /** Per router id: the last poll (`at` = when it settled; null while in flight). Shared by every selection. */
  private readonly routerSpeed = new Map<
    string,
    { at: number | null; v: Promise<{ rxBps: number; txBps: number }> }
  >();
  /** Per scope (ISP or reseller): the picker's router list. */
  private readonly choiceCache = new Map<string, { at: number; v: Promise<SpeedChoice[]> }>();

  /** At most one RouterOS poll per router per 2 s window, whichever dashboards and picks ask; failures too. */
  private routerSpeedOf(n: NasDeviceDoc) {
    const id = n._id.toHexString();
    const hit = this.routerSpeed.get(id);
    if (hit && (hit.at === null || Date.now() - hit.at < SPEED_TTL_MS)) return hit.v;
    const entry: { at: number | null; v: Promise<{ rxBps: number; txBps: number }> } = {
      at: null,
      v: this.monitor(
        n,
        (n.monitorPorts ?? []).map((p) => p.interface),
        4_000,
      ).then((ifs) => ({
        rxBps: ifs.reduce((a, x) => a + x.rxBps, 0),
        txBps: ifs.reduce((a, x) => a + x.txBps, 0),
      })),
    };
    entry.v.then(
      () => (entry.at = Date.now()),
      () => (entry.at = Date.now()),
    );
    if (this.routerSpeed.size > 5000) this.routerSpeed.clear();
    this.routerSpeed.set(id, entry);
    return entry.v;
  }

  private choicesOf(key: string, scope: object): Promise<SpeedChoice[]> {
    const hit = this.choiceCache.get(key);
    if (hit && Date.now() - hit.at < CHOICES_TTL_MS) return hit.v;
    const v = this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .find(
        { ...scope, status: 'active' },
        {
          limit: SPEED_MAX_CHOICES,
          sort: { name: 1, _id: 1 },
          projection: { name: 1, 'api.enabled': 1, 'monitorPorts.interface': 1 },
        },
      )
      .toArray()
      .then((listed) =>
        listed.map((n) => {
          const reason = !n.monitorPorts?.length
            ? ('no monitored port' as const)
            : !n.api?.enabled
              ? ('no router API login' as const)
              : null;
          return { id: n._id.toHexString(), name: n.name, monitored: !reason, reason };
        }),
      );
    if (this.choiceCache.size > 1000) this.choiceCache.clear();
    this.choiceCache.set(key, { at: Date.now(), v });
    v.catch(() => this.choiceCache.delete(key));
    return v;
  }

  /**
   * Live network speed: monitored ports of every active router with API login (resellers: routers they added),
   * summed; or of the routers picked (`nasIds`, each must be in that scope: 404 otherwise). Each router is polled
   * at most once per 2 s however many dashboards and picks are open; `choices` only when asked (cached 60 s).
   */
  async speed(
    ctx: AuthContext,
    nasIds: ObjectId[] = [],
    withChoices = false,
  ): Promise<z.output<typeof speedView>> {
    const { branch, tenantId, scope } = await this.speedScope(ctx);
    const nas = this.mongo.db.collection<NasDeviceDoc>('nas_devices');
    if (nasIds.length) {
      const found = await nas.countDocuments({ ...scope, _id: { $in: nasIds }, status: { $ne: 'deleted' } });
      if (found !== nasIds.length) throw notFound('Router');
    }
    const scopeKey = branch ? `b:${branch.resellerId.toHexString()}` : `t:${tenantId.toHexString()}`;
    const [routers, choices] = await Promise.all([
      nas
        .find(
          {
            ...scope,
            status: 'active',
            'api.enabled': true,
            'monitorPorts.0': { $exists: true },
            ...(nasIds.length ? { _id: { $in: nasIds } } : {}),
          },
          { limit: nasIds.length ? SPEED_MAX_PICK : SPEED_MAX_ROUTERS, sort: { _id: 1 } },
        )
        .toArray(),
      withChoices ? this.choicesOf(scopeKey, scope) : undefined,
    ]);
    const polled = await Promise.allSettled(routers.map((n) => this.routerSpeedOf(n)));
    const rows = routers.map((n, i) => {
      const r = polled[i]!;
      const ok = r.status === 'fulfilled';
      return {
        id: n._id.toHexString(),
        name: n.name,
        rxBps: ok ? r.value.rxBps : 0,
        txBps: ok ? r.value.txBps : 0,
        ok,
      };
    });
    return {
      at: new Date(Math.floor(Date.now() / SPEED_TTL_MS) * SPEED_TTL_MS).toISOString(),
      rxBps: rows.reduce((a, r) => a + r.rxBps, 0),
      txBps: rows.reduce((a, r) => a + r.txBps, 0),
      routers: rows,
      ...(choices ? { choices } : {}),
    };
  }

  /** The routers the live-speed card covers: the ISP's, or a reseller's own (by router IP). */
  private async speedScope(ctx: AuthContext) {
    const branch = await this.sessions.branchNet(ctx);
    const tenantId = branch?.tenantId ?? ctx.tenantId;
    if (!tenantId) throw new AppError(400, 'VALIDATION_FAILED', 'Live speed belongs to an ISP');
    return { branch, tenantId, scope: { tenantId, ...(branch ? { ip: { $in: branch.ownIps } } : {}) } };
  }

  /** Read-only: each active router of the live-speed card, with API login on/off, monitored port count and why. */
  async uplinkPorts(ctx: AuthContext): Promise<z.output<typeof uplinkPortsView>> {
    const { branch, scope } = await this.speedScope(ctx);
    const listed = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .find(
        { ...scope, status: 'active' },
        {
          limit: SPEED_MAX_CHOICES,
          sort: { name: 1, _id: 1 },
          projection: {
            name: 1,
            resellerId: 1,
            ancestors: 1,
            'api.enabled': 1,
            'apiHealth.ok': 1,
            'monitorPorts.interface': 1,
          },
        },
      )
      .toArray();
    const routers = listed.map((n) => {
      const apiEnabled = !!n.api?.enabled;
      const ports = n.monitorPorts?.length ?? 0;
      const reason =
        !ports && !apiEnabled
          ? ('no monitored port, no router API login' as const)
          : !ports
            ? ('no monitored port' as const)
            : !apiEnabled
              ? ('no router API login' as const)
              : null;
      return {
        id: n._id.toHexString(),
        name: n.name,
        apiEnabled,
        apiOk: n.apiHealth ? n.apiHealth.ok : null,
        monitorPorts: ports,
        reason,
        // Same rule as NasService.doc(…, 'manage').
        canManage:
          !branch ||
          !!(
            n.resellerId?.equals(branch.resellerId) || n.ancestors?.some((a) => a.equals(branch.resellerId))
          ),
      };
    });
    return {
      routers,
      noPort: routers.filter((r) => !r.monitorPorts).length,
      noApi: routers.filter((r) => !r.apiEnabled).length,
      detectable: routers.filter((r) => r.canManage && r.apiEnabled && !r.monitorPorts).length,
    };
  }

  /**
   * Detect uplink ports (nas.write, audited): for each picked router with an API login and no monitored port, reads
   * the default route's interface and saves it as the one monitored port. Never overwrites a port (also not one set
   * while this runs), so a repeat call only skips. Every id must be a router the caller manages, else nothing runs.
   */
  async detectUplinks(ctx: AuthContext, ids: ObjectId[]): Promise<z.output<typeof uplinkDetectView>> {
    const quota = await this.limiter.hit(`uplink-detect:${ctx.userId.toHexString()}`, 60);
    if (quota.count > UPLINK_DETECT_PER_MIN) throw tooMany(quota.retryAfterSecs);
    const routers: NasDeviceDoc[] = [];
    for (const id of ids) routers.push(await this.nas(ctx, id));
    const results = await Promise.all(routers.map((n) => this.detectOne(ctx, n)));
    if (results.some((r) => r.outcome === 'set')) this.choiceCache.clear();
    return { results };
  }

  private async detectOne(ctx: AuthContext, n: NasDeviceDoc): Promise<UplinkResult> {
    const row = (outcome: UplinkResult['outcome'], reason: string | null, iface: string | null = null) => ({
      id: n._id.toHexString(),
      name: n.name,
      outcome,
      interface: iface,
      reason,
    });
    if (n.monitorPorts?.length)
      return row('skipped', 'Already has a monitored port', n.monitorPorts[0]!.interface);
    if (n.status !== 'active') return row('skipped', 'Router is not active');
    if (!n.api?.enabled)
      return row('failed', 'No router API login: set it up under Router → Live → API login');
    let iface: string | null;
    try {
      const r = await this.run(n, ['/ip/route/print', '?dst-address=0.0.0.0/0'], 8_000);
      iface = uplinkOf(r.re);
    } catch (e) {
      return row('failed', routerError(e, this.config.radiusTarget.apiSourceIps).message);
    }
    if (!iface) return row('failed', 'The router has no active default route that names an interface');
    if (!IFACE_NAME.test(iface))
      return row(
        'failed',
        `The default route leaves by "${iface.slice(0, 64)}", not a usable interface name`,
      );
    const monitorPorts = [{ interface: iface, label: UPLINK_LABEL }];
    // The filter is the "never overwrite": a port saved meanwhile (or a deleted router) leaves the record alone.
    const u = await this.nasDevices.raw().updateOne(
      { _id: n._id, tenantId: n.tenantId, status: 'active', 'monitorPorts.0': { $exists: false } },
      {
        $set: { monitorPorts, updatedAt: new Date(), updatedBy: ctx.userId.toHexString() },
        $inc: { version: 1 },
      },
    );
    if (u.modifiedCount !== 1) return row('skipped', 'A monitored port was set meanwhile');
    this.pool.forget(n._id.toHexString());
    noteChange({
      before: { monitorPorts: [] },
      after: { monitorPorts },
      entityId: n._id,
      tenantId: n.tenantId,
    });
    return row('set', null, iface);
  }

  async ping(ctx: AuthContext, id: ObjectId, address: string): Promise<z.output<typeof pingView>> {
    const n = await this.nas(ctx, id);
    const r = await this.run(n, ['/ping', `=address=${address}`, '=count=3'], 10_000);
    const last = r.re.at(-1) ?? {};
    const sent = num(last.sent) ?? r.re.length;
    const received = num(last.received) ?? r.re.filter((x) => x.time).length;
    const times = r.re.map((x) => rttMs(x.time)).filter((x): x is number => x !== null);
    return {
      address,
      sent,
      received,
      lossPct:
        num(last['packet-loss']?.replace('%', '')) ??
        (sent ? Math.round(((sent - received) / sent) * 100) : 100),
      minMs: rttMs(last['min-rtt']) ?? (times.length ? Math.min(...times) : null),
      avgMs:
        rttMs(last['avg-rtt']) ?? (times.length ? times.reduce((a, b) => a + b, 0) / times.length : null),
      maxMs: rttMs(last['max-rtt']) ?? (times.length ? Math.max(...times) : null),
      lastMs: times.at(-1) ?? null,
    };
  }

  /** PPPoE sessions the router itself counts (compare with RADIUS "online"). */
  async routerOnline(ctx: AuthContext, id: ObjectId) {
    const n = await this.nas(ctx, id);
    const r = await this.run(n, ['/ppp/active/print', '=count-only=']);
    return { pppActive: Number(r.done.ret ?? r.re.length) };
  }

  /** Live download/upload of a subscriber, read from the router they are connected to now. */
  async liveSpeed(ctx: AuthContext, subscriberId: ObjectId): Promise<z.output<typeof liveSpeedView>> {
    const s = await new ScopedDb(this.mongo.db, ctx.scope)
      .collection<SubscriberDoc>('subscribers')
      .findOne(
        { _id: subscriberId, status: { $ne: 'deleted' } },
        { projection: { tenantId: 1, username: 1 } },
      );
    if (!s?.username) throw notFound('Subscriber');
    const off = (note: string, nasName: string | null = null) => ({
      online: false,
      nasName,
      interface: null,
      downloadBps: null,
      uploadBps: null,
      note,
    });
    const t = await this.sessions.pgTenant(s.tenantId);
    if (!t) return off('Not online');
    const { rows } = await this.sessions.db().query<{ nasip: string; username: string }>(
      `SELECT host(nasipaddress) AS nasip, username FROM radacct
        WHERE tenant_id = $1 AND username = $2 AND acctstoptime IS NULL
          AND acctupdatetime > now() - make_interval(secs => 3 * $3::int)
        ORDER BY acctupdatetime DESC LIMIT 1`,
      [t.id, s.username, t.interim],
    );
    const sess = rows[0];
    if (!sess) return off('Not online');
    const n = await this.mongo.db
      .collection<NasDeviceDoc>('nas_devices')
      .findOne({ tenantId: s.tenantId, ip: sess.nasip, status: { $ne: 'deleted' } });
    if (!n) return off(`Online on ${sess.nasip}, a router not in the panel`);
    if (!n.api?.enabled) return { ...off('Router API login not set up', n.name), online: true };
    const iface = `<pppoe-${sess.username}>`;
    try {
      const [m] = await this.monitor(n, [iface]);
      // On the router's PPPoE interface, tx is what goes to the customer.
      return {
        online: true,
        nasName: n.name,
        interface: iface,
        downloadBps: m?.txBps ?? 0,
        uploadBps: m?.rxBps ?? 0,
        note: null,
      };
    } catch (e) {
      return {
        ...off(routerError(e, this.config.radiusTarget.apiSourceIps).message, n.name),
        online: true,
        interface: iface,
      };
    }
  }
}

type Id = { id: ObjectId };

@Controller()
export class RouterLiveController {
  constructor(@Inject(RouterLiveService) private readonly live: RouterLiveService) {}

  @Get('network/live-speed')
  @Endpoint({
    summary:
      'Live network speed: monitored router ports summed, all routers or the ones picked (poll every 2-3 s)',
    tags: ['nas'],
    permission: 'nas.read',
    query: speedQuery,
    response: speedView,
  })
  speed(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof speedQuery>) {
    return this.live.speed(ctx, q.nasIds, q.choices === '1');
  }

  @Get('nas/uplink-ports')
  @Endpoint({
    summary:
      'Routers of the live speed card: API login on/off, monitored port count, and why one is not in the chart',
    tags: ['nas'],
    permission: 'nas.read',
    response: uplinkPortsView,
  })
  uplinkPorts(@Ctx() ctx: AuthContext) {
    return this.live.uplinkPorts(ctx);
  }

  @Post('nas/uplink-ports/detect')
  @Endpoint({
    summary:
      'Detect uplink ports: save the default route interface as the monitored port of routers that have none (at most 50)',
    tags: ['nas'],
    audit: 'nas.uplink_detect',
    permission: 'nas.write',
    body: uplinkDetectBody,
    response: uplinkDetectView,
  })
  detectUplinks(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof uplinkDetectBody>) {
    return this.live.detectUplinks(ctx, b.nasIds);
  }

  @Get('nas/:id/api')
  @Endpoint({
    summary: 'Router API login (password never returned) and the ports shown with live graphs',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: apiView,
  })
  getApi(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.live.getApi(ctx, p.id);
  }

  @Put('nas/:id/api')
  @Endpoint({
    summary:
      'Save the router API login and monitored ports (auto: find the working port; not a RADIUS change)',
    tags: ['nas'],
    audit: 'nas.api_update',
    permission: 'nas.write',
    params: idParams,
    body: apiBody,
    response: putApiView,
  })
  putApi(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof apiBody>) {
    return this.live.putApi(ctx, p.id, b);
  }

  @Get('nas/:id/live/info')
  @Endpoint({
    summary: 'Router identity, version, uptime, CPU and memory (live from the router)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: infoView,
  })
  info(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.live.info(ctx, p.id);
  }

  @Get('nas/:id/live/interfaces')
  @Endpoint({
    summary: 'Router interfaces (live)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    response: z.array(ifaceView),
  })
  interfaces(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.live.interfaces(ctx, p.id);
  }

  @Get('nas/:id/live/traffic')
  @Endpoint({
    summary: 'RX/TX bits per second now for up to 12 interfaces (poll every 2 s)',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    query: trafficQuery,
    response: trafficView,
  })
  traffic(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof trafficQuery>) {
    return this.live.traffic(ctx, p.id, q.interfaces);
  }

  @Get('nas/:id/live/ping')
  @Endpoint({
    summary: 'Ping from the router (3 packets): loss and min/avg/max latency',
    tags: ['nas'],
    permission: 'nas.read',
    params: idParams,
    query: pingQuery,
    response: pingView,
  })
  ping(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof pingQuery>) {
    return this.live.ping(ctx, p.id, q.address);
  }

  @Get('nas/:id/live/online')
  @Endpoint({
    summary: 'PPPoE sessions the router counts (to compare with RADIUS online)',
    tags: ['nas'],
    permission: 'sessions.read',
    params: idParams,
    response: z.object({ pppActive: z.number() }),
  })
  online(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.live.routerOnline(ctx, p.id);
  }

  @Get('subscribers/:id/live-speed')
  @Endpoint({
    summary: 'Live download/upload of the subscriber from the router they are on',
    tags: ['sessions'],
    permission: 'sessions.read',
    params: idParams,
    response: liveSpeedView,
  })
  liveSpeed(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.live.liveSpeed(ctx, p.id);
  }
}
