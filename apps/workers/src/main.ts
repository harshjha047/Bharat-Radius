import { guardFlag } from './guard.js';
import { createServer } from 'node:http';
import pg from 'pg';
import { pino } from 'pino';
import { z } from 'zod';
import {
  connectMongo,
  expiryReminders,
  integrationClients,
  notifications,
  pendingMigrations,
  postpaidInvoices,
  postpaidOverdue,
  reconcileWallets,
  wallets,
  type OutboxDoc,
} from '@isp/db-mongo';
import { SmsSender, gatewayReconcile } from './billing.js';
import { FieldCrypto } from '@isp/shared';
import { RadiusCoaClient } from '@isp/radius-client';
import { CoaSender } from './coa.js';
import { Scheduler, type JobDoc } from './jobs.js';
import { OutboxWorker } from './outbox-worker.js';
import { UsageJob } from './usage.js';
import { PasswordLearnCopy } from './password-learn.js';
import { ImportJob } from './imports.js';
import { RadiusSync } from './radius-sync.js';
import { IntegrationJobs } from './integrations.js';

const config = z
  .object({
    MONGO_URL: z.string().startsWith('mongodb'),
    RADIUS_DB_URL: z.string().startsWith('postgres'),
    RADIUS_DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(4),
    FIELD_ENCRYPTION_KEY: z.string().min(40),
    RADIUS_PW_KEY: z.string().min(16),
    /** Source address for CoA (router firewalls accept UDP 3799 only from it); default: any. */
    COA_SOURCE_IP: z.string().optional(),
    WORKERS_HOST: z.string().default('127.0.0.1'),
    WORKERS_PORT: z.coerce.number().int().default(4101),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    /** Integrations (Samadhan/Drishyam): router silent this long with customers online = likely down. */
    INTEGRATION_NAS_SILENCE_SECS: z.coerce.number().int().min(300).max(3600).default(720),
    /** auth.reject_burst: this many refused logins of one customer within the window. */
    INTEGRATION_REJECT_BURST: z.coerce.number().int().min(2).max(100).default(5),
    INTEGRATION_REJECT_WINDOW_SECS: z.coerce.number().int().min(60).max(3600).default(600),
    /** customer.expiring thresholds in days, comma-separated. */
    INTEGRATION_EXPIRING_DAYS: z
      .string()
      .default('7,3,1')
      .transform((s) => [...new Set(s.split(',').map((x) => Number(x.trim())))])
      .pipe(z.array(z.number().int().min(1).max(60)).min(1)),
    APP_VERSION: z.string().default('dev'),
  })
  .parse(process.env);

const log = pino({ level: config.LOG_LEVEL, base: { svc: 'isp-workers', ver: config.APP_VERSION } });

const { client, db } = await connectMongo(config.MONGO_URL, 5);
const pending = await pendingMigrations(db);
if (pending.length) {
  log.fatal({ pending }, 'MongoDB has pending migrations');
  process.exit(1);
}
const pool = new pg.Pool({
  connectionString: config.RADIUS_DB_URL,
  max: config.RADIUS_DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 3000,
  application_name: 'isp-workers',
});
pool.on('error', (err) => log.warn({ err }, 'idle PostgreSQL connection failed'));

const coaClient = new RadiusCoaClient(
  config.COA_SOURCE_IP && config.COA_SOURCE_IP !== '0.0.0.0' ? { sourceIp: config.COA_SOURCE_IP } : {},
);
const fieldCrypto = new FieldCrypto(config.FIELD_ENCRYPTION_KEY);
const coa = new CoaSender(pool, db, coaClient, log);
const worker = new OutboxWorker(db, new RadiusSync(pool, db, fieldCrypto, config.RADIUS_PW_KEY), log, coa);

const usage = new UsageJob(pool, client, db, log);
const sms = new SmsSender(db, fieldCrypto, log);
const imports = new ImportJob(client, db, fieldCrypto, log);
const passwordLearn = new PasswordLearnCopy(pool, client, db, fieldCrypto, config.RADIUS_PW_KEY);
const integrations = new IntegrationJobs(pool, db, fieldCrypto, log, {
  silenceSecs: config.INTEGRATION_NAS_SILENCE_SECS,
  rejectBurst: config.INTEGRATION_REJECT_BURST,
  rejectWindowSecs: config.INTEGRATION_REJECT_WINDOW_SECS,
  expiringDays: config.INTEGRATION_EXPIRING_DAYS,
});
const scheduler = new Scheduler(
  db,
  [
    { name: 'usage', periodMs: 15 * 60_000, run: () => usage.run() },
    {
      name: 'expired-sweep',
      periodMs: 5 * 60_000,
      run: async () => ({ disconnected: await coa.expiredSweep() }),
    },
    {
      name: 'replaced-sessions',
      periodMs: 5_000,
      run: async () => ({ asked: await coa.replacedSweep() }),
    },
    // Disk guard drill (disk >= 70 %): Excel imports wait; queued rows stay queued.
    {
      name: 'imports',
      periodMs: 5_000,
      run: () => (guardFlag('pause-heavy') ? Promise.resolve({ paused: 1 }) : imports.run()),
    },
    { name: 'notifications', periodMs: 10_000, run: () => sms.run() },
    // Password learning: copy confirmed / learned passwords into MongoDB, wipe candidates (no-op when unused).
    { name: 'password-learn', periodMs: 5_000, run: () => passwordLearn.run() },
    { name: 'postpaid-invoice', periodMs: 30 * 60_000, run: () => postpaidInvoices(client, db) },
    { name: 'postpaid-overdue', periodMs: 60 * 60_000, run: () => postpaidOverdue(client, db) },
    { name: 'expiry-reminders', periodMs: 60 * 60_000, run: () => expiryReminders(db) },
    { name: 'reconcile-wallets', periodMs: 24 * 3600_000, run: () => reconcileWallets(db) },
    // Integrations: each is a no-op until an ISP has an app key (integration-create).
    { name: 'integration-subscribers', periodMs: 10_000, run: () => integrations.subscribers() },
    { name: 'integration-money', periodMs: 10_000, run: () => integrations.money() },
    { name: 'integration-nas', periodMs: 60_000, run: () => integrations.nas() },
    { name: 'integration-expiring', periodMs: 600_000, run: () => integrations.expiring() },
    { name: 'integration-branch', periodMs: 30_000, run: () => integrations.branch() },
    { name: 'integration-rejects', periodMs: 60_000, run: () => integrations.rejects() },
    { name: 'integration-webhooks', periodMs: 10_000, run: () => integrations.webhooks() },
    {
      name: 'gateway-reconcile',
      periodMs: 60 * 60_000,
      run: () => gatewayReconcile(client, db, fieldCrypto, log),
    },
  ],
  log,
);

const rupees = (paise: number) => `Rs ${Math.round(paise / 100).toLocaleString('en-IN')}`;
/** What an alert counted, as labels for its text: calls and window, or money and cap. Never a customer. */
function alertLabels(d: Record<string, number> | undefined): string {
  if (!d) return '';
  const l: string[] = [];
  if (d.calls !== undefined) l.push(`calls="${d.calls}"`);
  if (d.windowSecs !== undefined) l.push(`window="${Math.round(d.windowSecs / 60)}m"`);
  if (d.totalPaise !== undefined) l.push(`total="${rupees(d.totalPaise)}"`);
  if (d.capPaise !== undefined) l.push(`cap="${rupees(d.capPaise)}"`);
  return l.length ? `,${l.join(',')}` : '';
}

async function metrics(): Promise<string> {
  const outbox = db.collection<OutboxDoc>('outbox');
  const [pendingCount, oldest] = await Promise.all([
    outbox.countDocuments({ status: { $ne: 'done' } }),
    outbox.findOne({ status: { $ne: 'done' } }, { sort: { createdAt: 1 }, projection: { createdAt: 1 } }),
  ]);
  const s = worker.stats;
  const lines = [
    '# HELP isp_outbox_pending Outbox rows not yet synced to RADIUS.',
    '# TYPE isp_outbox_pending gauge',
    `isp_outbox_pending ${pendingCount}`,
    '# HELP isp_outbox_oldest_pending_seconds Age of the oldest unsynced outbox row.',
    '# TYPE isp_outbox_oldest_pending_seconds gauge',
    `isp_outbox_oldest_pending_seconds ${oldest ? (Date.now() - oldest.createdAt.getTime()) / 1000 : 0}`,
    '# HELP isp_outbox_leader 1 when this process holds the outbox lease.',
    '# TYPE isp_outbox_leader gauge',
    `isp_outbox_leader ${s.leader ? 1 : 0}`,
    '# HELP isp_outbox_synced_total Entities written to RADIUS.',
    '# TYPE isp_outbox_synced_total counter',
    ...Object.entries(s.synced).map(([e, n]) => `isp_outbox_synced_total{entity="${e}"} ${n}`),
    '# HELP isp_outbox_errors_total Failed sync attempts (retried with backoff).',
    '# TYPE isp_outbox_errors_total counter',
    ...Object.entries(s.errors).map(([e, n]) => `isp_outbox_errors_total{entity="${e}"} ${n}`),
  ];
  const [frozen, smsQueued, smsFailed] = await Promise.all([
    wallets(db).countDocuments({ frozen: true }),
    notifications(db).countDocuments({ status: 'queued' }),
    notifications(db).countDocuments({
      status: 'failed',
      createdAt: { $gte: new Date(Date.now() - 86_400_000) },
    }),
  ]);
  lines.push(
    '# HELP isp_wallets_frozen Wallets frozen by reconciliation (balance ≠ ledger).',
    '# TYPE isp_wallets_frozen gauge',
    `isp_wallets_frozen ${frozen}`,
    '# HELP isp_sms_queued SMS waiting to be sent.',
    '# TYPE isp_sms_queued gauge',
    `isp_sms_queued ${smsQueued}`,
    '# HELP isp_sms_failed_24h SMS that failed after all retries in the last 24 hours.',
    '# TYPE isp_sms_failed_24h gauge',
    `isp_sms_failed_24h ${smsFailed}`,
  );
  const keys = await integrationClients(db)
    .find({ alerts: { $exists: true } }, { projection: { name: 1, scopes: 1, alerts: 1, alertDetail: 1 } })
    .toArray();
  const label = (v: string) => v.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n');
  lines.push(
    '# HELP isp_integration_alert_timestamp_seconds Last alert per app key (at most hourly): new_address, bulk_sensitive, bulk_search, high_impact, money_cap.',
    '# TYPE isp_integration_alert_timestamp_seconds gauge',
    ...keys.flatMap((k) =>
      Object.entries(k.alerts ?? {}).map(
        ([kind, at]) =>
          `isp_integration_alert_timestamp_seconds{client_id="${k._id.toHexString()}",client="${label(k.name)}",scope="${k.scopes.join('+')}",kind="${kind}"${alertLabels(k.alertDetail?.[kind as keyof typeof k.alertDetail])}} ${at.getTime() / 1000}`,
      ),
    ),
  );
  const jobs = await db.collection<JobDoc>('_jobs').find({}).toArray();
  lines.push(
    '# HELP isp_job_last_success_timestamp_seconds Last successful run of a periodic job.',
    '# TYPE isp_job_last_success_timestamp_seconds gauge',
    ...jobs.map(
      (j) => `isp_job_last_success_timestamp_seconds{job="${j._id}"} ${(j.lastOkAt?.getTime() ?? 0) / 1000}`,
    ),
    '# HELP isp_job_duration_seconds Duration of the last run.',
    '# TYPE isp_job_duration_seconds gauge',
    ...jobs.map((j) => `isp_job_duration_seconds{job="${j._id}"} ${(j.durationMs ?? 0) / 1000}`),
    '# HELP isp_job_failing 1 when the last run of a job failed.',
    '# TYPE isp_job_failing gauge',
    ...jobs.map((j) => `isp_job_failing{job="${j._id}"} ${j.lastError ? 1 : 0}`),
  );
  return `${lines.join('\n')}\n`;
}

const server = createServer((req, res) => {
  const path = req.url?.split('?')[0];
  if (req.method !== 'GET') return void res.writeHead(405).end();
  if (path === '/metrics') {
    metrics().then(
      (body) => res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(body),
      () => res.writeHead(503).end(),
    );
  } else if (path === '/healthz') {
    const stale = Date.now() - worker.stats.lastPassAt > 30_000;
    Promise.all([db.command({ ping: 1 }), pool.query('SELECT 1')]).then(
      () =>
        res
          .writeHead(stale ? 503 : 200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ leader: worker.stats.leader, stale })),
      (e: Error) =>
        res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message })),
    );
  } else res.writeHead(404).end();
});
server.listen(config.WORKERS_PORT, config.WORKERS_HOST);

async function shutdown() {
  log.info('stopping');
  server.close();
  scheduler.stop();
  await worker.stop();
  await Promise.allSettled([client.close(), pool.end()]);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

log.info({ port: config.WORKERS_PORT }, 'workers started');
scheduler.start();
await worker.start();
