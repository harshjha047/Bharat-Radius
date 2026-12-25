import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .optional();

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
    APP_VERSION: z.string().default('dev'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    MONGO_URL: z.string().startsWith('mongodb'),
    MONGO_POOL_MAX: z.coerce.number().int().min(2).max(500).default(20),
    RADIUS_DB_URL: z.string().startsWith('postgres').optional(),
    RADIUS_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    /** Which RADIUS instance RADIUS_DB_URL feeds (default: from its database name); shown to staff. */
    RADIUS_INSTANCE: z.enum(['production', 'staging']).optional(),
    /** Public IP or name routers send RADIUS to (Routers page, setup instructions). */
    RADIUS_PUBLIC_HOST: z.string().trim().min(1).optional(),
    RADIUS_AUTH_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    RADIUS_ACCT_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    /** IPs routers see this server connect from (outbound NAT); routers must allow them on the API port. Comma separated. */
    ROUTER_API_SOURCE_IPS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.ipv4())),
    /** App server address routers send expired users to (pay page; default: RADIUS_PUBLIC_HOST if an IP). */
    ROUTER_APP_IP: z.ipv4().optional(),
    /**
     * Address CoA / Disconnect leave this deployment from (the workers' outbound UDP). Only RADIUS_PUBLIC_HOST is
     * supported: RouterOS answers CoA only from a RADIUS server it has an entry for (CHR-018). Optional; when set it
     * must equal RADIUS_PUBLIC_HOST, else the panel refuses setup links.
     */
    ROUTER_COA_SOURCE_IPS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.ipv4())),
    /** Extra networks (CIDR) the panel never connects router APIs to, e.g. the host's own LAN. Comma separated. */
    ROUTER_API_BLOCKED_CIDRS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    /** Tests only: allow router API connections to loopback (the fake router). */
    ROUTER_API_ALLOW_LOOPBACK: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
    /** One-click onboarding: pushes per ISP per hour, and failed router logins per router IP per 15 minutes (D7). */
    ROUTER_PUSH_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(20),
    ROUTER_PUSH_LOGIN_FAILS: z.coerce.number().int().min(1).max(100).default(5),
    /** Walled-garden pay page port on the app server (router dst-nat target). */
    ROUTER_PAY_PORT: z.coerce.number().int().min(1).max(65535).default(8089),
    /** Returns this server's outbound IPv4 as plain text (e.g. https://api.ipify.org); unset = no check. */
    EGRESS_CHECK_URL: z.string().optional(),

    JWT_SIGNING_KEY: z.string().min(32, 'JWT_SIGNING_KEY must be at least 32 characters'),
    REFRESH_TOKEN_PEPPER: z.string().min(32, 'REFRESH_TOKEN_PEPPER must be at least 32 characters'),
    FIELD_ENCRYPTION_KEY: z.string().min(40),

    PUBLIC_BASE_URL: z.url(),
    /** Extra origins allowed to make state-changing requests (comma separated); PUBLIC_BASE_URL is always allowed. */
    ALLOWED_ORIGINS: z.string().optional(),
    /** Fastify trustProxy: CIDRs of the reverse proxy (Caddy) whose X-Forwarded-For is believed. */
    TRUST_PROXY: z.string().default('127.0.0.1/8,::1/128'),
    COOKIE_SECURE: bool,
    OPENAPI_PUBLIC: bool,
    MFA_ISSUER: z.string().default('Bharat Radius'),

    LOGIN_WINDOW_SECS: z.coerce.number().int().min(60).default(900),
    LOGIN_MAX_FAILURES_ACCOUNT: z.coerce.number().int().min(3).default(5),
    /** Per source IP, failures only. Higher than the per-account limit: staff often share one office/CGNAT IP. */
    LOGIN_MAX_FAILURES_IP: z.coerce.number().int().min(5).default(20),
    SESSION_CACHE_TTL_MS: z.coerce.number().int().min(0).max(60_000).default(30_000),
    /** Read-only NAT log archive (/var/log/isp-archive/nat mounted into the container); unset = NAT lookup off. */
    NAT_ARCHIVE_DIR: z.string().optional(),
    /** Private files (KYC, CAF, logos), encrypted before storage. Bucket when FILES_S3_* is set, else this dir. */
    FILES_DIR: z.string().default('/var/lib/isp-files'),
    FILES_S3_ENDPOINT: z.url().optional(),
    FILES_S3_REGION: z.string().trim().min(1).optional(),
    FILES_S3_BUCKET: z.string().trim().min(3).optional(),
    FILES_S3_KEY_ID: z.string().trim().min(1).optional(),
    FILES_S3_SECRET: z.string().trim().min(1).optional(),
    FILES_S3_PREFIX: z.string().trim().default('isp-files'),
    /** How long a KYC file link handed to an integration (Samadhan) stays valid. */
    INTEGRATION_KYC_LINK_SECS: z.coerce.number().int().min(30).max(3600).default(300),
    /** Calls per second per integration key, all routes (in memory, per API replica); a key's rateLimit overrides. */
    INTEGRATION_KEY_RPS: z.coerce.number().int().min(1).default(100),
    /** Calls a key may make at once above its per-second rate (token bucket size). */
    INTEGRATION_KEY_BURST: z.coerce.number().int().min(1).default(200),
    /** Calls per second per customer per route (customer id in the path), all keys of the ISP together. */
    INTEGRATION_CUSTOMER_RPS: z.coerce.number().int().min(1).default(10),
    INTEGRATION_CUSTOMER_BURST: z.coerce.number().int().min(1).default(20),
    /** Most buckets each in-memory limiter layer keeps (least recently used dropped first). */
    INTEGRATION_LIMITER_MAX_ENTRIES: z.coerce.number().int().min(1000).default(100_000),
    /** Reseller app API: calls per second per reseller (X-Reseller-Id) per route (burst = rate), in memory. */
    INTEGRATION_RESELLER_RPS: z.coerce.number().int().min(1).default(20),
    /** High-impact app calls (money, users, resellers, router setup, secrets) per key in 10 minutes before an alert. */
    INTEGRATION_HIGH_IMPACT_MAX: z.coerce.number().int().min(1).default(30),
    /** Subscribers one bulk renewal may take (POST /recharges/bulk). */
    BULK_RENEW_MAX: z.coerce.number().int().min(1).max(500).default(100),
    /** Money an app key may move per hour (transfers, recharges, cash, refunds, credit notes), in paise. */
    INTEGRATION_MONEY_CAP_PAISE_PER_HOUR: z.coerce.number().int().min(1).default(50_000_000),
    /** Password reveals and KYC views/opens per minute per integration key. */
    INTEGRATION_SENSITIVE_PER_MIN: z.coerce.number().int().min(1).default(30),
    /** The same calls per hour per integration key. */
    INTEGRATION_SENSITIVE_PER_HOUR: z.coerce.number().int().min(1).default(300),
    /** Off (default): every key's ipAllow is ignored on every route. On: a key with an ipAllow is held to it. */
    INTEGRATION_IP_ALLOW_ENFORCED: bool.transform((v) => v ?? false),
    /** Person / service tokens on the app API. `off` (default): not used; `optional`; `required`. */
    INTEGRATION_TOKEN_MODE: z.enum(['off', 'optional', 'required']).default('off'),
  })
  .refine(
    (c) =>
      [c.FILES_S3_ENDPOINT, c.FILES_S3_REGION, c.FILES_S3_BUCKET, c.FILES_S3_KEY_ID, c.FILES_S3_SECRET].every(
        (v) => v === undefined,
      ) ||
      [c.FILES_S3_ENDPOINT, c.FILES_S3_REGION, c.FILES_S3_BUCKET, c.FILES_S3_KEY_ID, c.FILES_S3_SECRET].every(
        (v) => v !== undefined,
      ),
    {
      message: 'set all of FILES_S3_ENDPOINT, _REGION, _BUCKET, _KEY_ID, _SECRET or none',
      path: ['FILES_S3_BUCKET'],
    },
  )
  .transform((c) => {
    const prod = c.NODE_ENV === 'production';
    const origins = new Set([new URL(c.PUBLIC_BASE_URL).origin]);
    for (const o of (c.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean))
      origins.add(new URL(o).origin);
    const instance =
      c.RADIUS_INSTANCE ?? (/\/radius_staging(\?|$)/.test(c.RADIUS_DB_URL ?? '') ? 'staging' : 'production');
    const staging = instance === 'staging';
    return {
      ...c,
      radiusTarget: {
        instance,
        host: c.RADIUS_PUBLIC_HOST ?? null,
        authPort: c.RADIUS_AUTH_PORT ?? (staging ? 11812 : 1812),
        acctPort: c.RADIUS_ACCT_PORT ?? (staging ? 11813 : 1813),
        apiSourceIps: c.ROUTER_API_SOURCE_IPS,
      },
      routerSetup: {
        appIp:
          c.ROUTER_APP_IP ??
          (c.RADIUS_PUBLIC_HOST && /^\d{1,3}(\.\d{1,3}){3}$/.test(c.RADIUS_PUBLIC_HOST)
            ? c.RADIUS_PUBLIC_HOST
            : null),
        payPort: c.ROUTER_PAY_PORT,
        coaSourceIps: c.ROUTER_COA_SOURCE_IPS,
        apiBlockedCidrs: c.ROUTER_API_BLOCKED_CIDRS,
        apiAllowLoopback: c.ROUTER_API_ALLOW_LOOPBACK,
        pushPerHour: c.ROUTER_PUSH_PER_HOUR,
        pushLoginFails: c.ROUTER_PUSH_LOGIN_FAILS,
        /** Off unless configured: no third-party call by default. */
        egressCheckUrl: c.EGRESS_CHECK_URL?.trim() || null,
      },
      COOKIE_SECURE: c.COOKIE_SECURE ?? prod,
      OPENAPI_PUBLIC: c.OPENAPI_PUBLIC ?? !prod,
      allowedOrigins: origins as ReadonlySet<string>,
      trustProxy: c.TRUST_PROXY.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    };
  });

export type Config = z.output<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`invalid configuration:\n${lines.join('\n')}`);
  }
  return r.data;
}

export const CONFIG = Symbol('CONFIG');
