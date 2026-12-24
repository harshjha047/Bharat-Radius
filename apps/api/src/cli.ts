import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { ObjectId } from 'mongodb';
import {
  connectMongo,
  migrate,
  pendingMigrations,
  postpaidInvoices,
  postpaidOverdue,
  reconcileWallets,
  staticIpsInPools,
  type SubscriberDoc,
  type AuditLogDoc,
  type RefreshTokenDoc,
  type RoleDoc,
  type TenantDoc,
  type UserDoc,
  type ResellerDoc,
  type WalletDoc,
} from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { PLATFORM_SLUG } from './auth/auth.service.js';
import { hashPassword, passwordSchema } from './auth/passwords.js';
import { formatKycReport, importKycFiles } from './documents/import.js';
import { formatReport, importLegacy, snapshotSchema } from './migration/legacy.js';
import { filesFromEnv } from './storage/storage.js';
import { deleteResellerSubscribers } from './subscribers/remove.js';
import { benchSearch, removeScale, seedScale } from './scale-seed.js';
import { email as emailSchema, phone as phoneSchema } from './http/schemas.js';
import {
  ANY_ADDRESS_WARNING,
  IP_IGNORED_NOTE,
  ipAllowEnforced,
  createIntegrationClient,
  listIntegrationClients,
  parseEventTypes,
  parseExpiry,
  parseMoneyCap,
  parseRateLimit,
  parseIpAllow,
  parseScopes,
  rotateIntegrationKey,
  setIntegrationRateLimit,
  setMoneyCap,
  setIntegrationSetting,
  setIntegrationStatus,
  setIntegrationWebhook,
  setWebhookTypes,
} from './integrations/clients.js';

const USAGE = `usage: node dist/cli.js <command> [options]   (MONGO_URL from the environment)

  migrate                         apply pending MongoDB migrations and sync built-in roles
  status                          list pending migrations
  create-tenant  --slug <s> --name <n> --legal-name <n> --state-code <NN> --city <c> --state <s>
                 --pincode <p> --line1 <addr> [--domain <host>]
  create-user    --tenant <slug|platform> --name <n> (--email <e> | --phone <p>) [--role "ISP Admin"]
                 password: prompted, or piped on stdin
  seed-scale     --tenant <slug> [--count 100000] [--plan "Home 50"]   add scale-test subscribers (synced to RADIUS)
  seed-scale     --tenant <slug> --bench        time the panel's subscriber search
  seed-scale     --tenant <slug> --remove       delete scale-test subscribers (and their RADIUS rows)
  reset-password --tenant <slug|platform> (--email <e> | --phone <p>) [--reset-2fa]
                 new password prompted (or stdin); unlocks the account and signs it out everywhere
  tenant-feature --tenant <slug> --advanced-addressing <on|off>
                 platform owner only: plan address types, router default pools, fixed IPs, static-IP report (audited)
  static-ips     --tenant <slug>
                 read-only report: hand-typed static IPs inside one of the ISP's IP pools (pool, router), tab-separated
  wallet-report  [--tenant <slug>]
                 read-only report: wallets below zero or with a credit limit (ISP, company code, balance and
                 credit limit in paise, frozen), tab-separated; MASTER is the ISP's own wallet
  run-job        <postpaid-invoice|postpaid-overdue|reconcile-wallets> [--at <ISO date>]
                 run a billing job now (all ISPs); --at pretends it is that time (staging tests)
  import-legacy  --tenant <slug> [--sites 2,5] [--apply]
                 old BharatRadius snapshot (legacy-export.sql) on stdin; dry run unless --apply;
                 re-runnable (second run = delta: password, plan, validity, status, owner)
  import-kyc     --tenant <slug> --dir <path> [--apply]
                 old CAF / ID files (JPEG, PNG, WebP, PDF) matched by username, customer no., phone or old id
                 in the folder or file name; stored encrypted; dry run unless --apply; re-runnable
  subscribers-delete --tenant <slug> --reseller <code> [--import-batch <id>] [--expect <n>] [--apply]
                 delete that reseller's own customers (not its sub-resellers'), optionally of one import only; dry run
                 unless --apply, which needs --expect <the dry run's count>; refused if any has billing history
  integration-create  --tenant <slug> --name <n> --scopes <staff|customer|ops|reseller>[,...] [--ip <cidr,...>] [--expires <date>]
                      [--rps <n> --burst <n>] [--webhook <https url>]   --ip applies only with INTEGRATION_IP_ALLOW_ENFORCED=true
                 server key for an ISP app (Samadhan, Drishyam); key and webhook secret printed once
                 (FIELD_ENCRYPTION_KEY needed with --webhook)
  integration-list    [--tenant <slug>]
  integration-rotate  --id <id>          new key; the old one stops working within 30 s
  integration-limits  --id <id> [--rps <n> --burst <n> | --default] [--money-cap-paise <n|default>]
                      the key's own call limit and money per hour, applied within 30 s
  integration-setting --tenant <slug> [--reseller-nas-secret <on|off>] [--reseller-kyc-files <on|off>]
                      reseller app API: router secrets, KYC files (applies at once)
  integration-webhook --id <id> (--webhook <https url> | --remove)   new signing secret printed once
  integration-webhook --id <id> --types <type,...|all>   event types sent to the webhook (default all)
  integration-disable --id <id>   |   integration-enable --id <id>`;

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const chunk of process.stdin) s += chunk;
    return s.replace(/\r?\n$/, '');
  }
  // Prompt on stderr directly; readline echoes into a sink so the password never shows.
  process.stderr.write('password: ');
  const sink = new Writable({ write: (_c, _e, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  return new Promise((resolve) => {
    rl.question('', (pw) => {
      rl.close();
      process.stderr.write('\n');
      resolve(pw);
    });
  });
}

function need(v: Record<string, string | undefined>, ...keys: string[]): void {
  const missing = keys.filter((k) => !v[k]);
  if (missing.length) throw new Error(`missing --${missing.join(', --')}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = new Set(
    rest.filter((a) => ['--reset-2fa', '--remove', '--bench', '--apply', '--default'].includes(a)),
  );
  const resetMfa = flags.has('--reset-2fa');
  const { values: v, positionals } = parseArgs({
    args: rest.filter((a) => !flags.has(a)),
    options: Object.fromEntries(
      [
        'slug',
        'name',
        'legal-name',
        'state-code',
        'city',
        'state',
        'pincode',
        'line1',
        'domain',
        'tenant',
        'email',
        'phone',
        'role',
        'count',
        'plan',
        'at',
        'sites',
        'dir',
        'id',
        'scopes',
        'ip',
        'expires',
        'webhook',
        'rps',
        'burst',
        'reseller-nas-secret',
        'reseller-kyc-files',
        'money-cap-paise',
        'types',
        'advanced-addressing',
        'reseller',
        'import-batch',
        'expect',
      ].map((k) => [k, { type: 'string' as const }]),
    ),
    allowPositionals: true,
  }) as { values: Record<string, string | undefined>; positionals: string[] };
  if (!cmd || !process.env.MONGO_URL) throw new Error(USAGE);

  const { client, db } = await connectMongo(process.env.MONGO_URL, 2);
  try {
    if (cmd === 'migrate') {
      const applied = await migrate(db, (m) => console.log(m));
      console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
      return;
    }
    if (cmd === 'status') {
      const p = await pendingMigrations(db);
      console.log(p.length ? `pending: ${p.join(', ')}` : 'up to date');
      return;
    }
    const pending = await pendingMigrations(db);
    if (pending.length) throw new Error('run "migrate" first');
    const now = new Date();

    if (cmd === 'create-tenant') {
      need(v, 'slug', 'name', 'legal-name', 'state-code', 'city', 'state', 'pincode', 'line1');
      if (v.slug === PLATFORM_SLUG) throw new Error(`"${PLATFORM_SLUG}" is reserved`);
      const doc: TenantDoc = {
        _id: new ObjectId(),
        slug: v.slug!.toLowerCase(),
        name: v.name!,
        legalName: v['legal-name']!,
        status: 'active',
        stateCode: v['state-code']!,
        address: { line1: v.line1!, city: v.city!, state: v.state!, pincode: v.pincode! },
        ...(v.domain ? { branding: { domain: v.domain.toLowerCase() } } : {}),
        radius: {
          expiredRate: '256k/256k',
          expiredAddressList: 'expired',
          expiredSessionSecs: 3600,
          interimInterval: 300,
        },
        version: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: 'cli',
        updatedBy: 'cli',
      };
      await db.collection<TenantDoc>('tenants').insertOne(doc);
      console.log(`tenant ${doc.slug} = ${doc._id.toHexString()}`);
      return;
    }

    if (cmd === 'create-user') {
      need(v, 'tenant', 'name');
      if (!v.email && !v.phone) throw new Error('give --email or --phone');
      const platform = v.tenant === PLATFORM_SLUG;
      const tenant = platform
        ? null
        : await db.collection<TenantDoc>('tenants').findOne({ slug: v.tenant!.toLowerCase() });
      if (!platform && !tenant) throw new Error(`tenant ${v.tenant} not found`);
      const roleIds: ObjectId[] = [];
      if (!platform) {
        const roleName = v.role ?? 'ISP Admin';
        const role = await db
          .collection<RoleDoc>('roles')
          .findOne({ name: roleName, tenantId: { $in: [tenant!._id, null] }, scope: 'tenant' });
        if (!role) throw new Error(`role "${roleName}" not found`);
        roleIds.push(role._id);
      }
      const pw = passwordSchema.safeParse(await readPassword());
      if (!pw.success) throw new Error(`password ${pw.error.issues[0]!.message}`);
      const doc: UserDoc = {
        _id: new ObjectId(),
        tenantId: tenant?._id ?? null,
        type: platform ? 'superadmin' : 'staff',
        name: v.name!,
        ...(v.email ? { email: emailSchema.parse(v.email) } : {}),
        ...(v.phone ? { phone: phoneSchema.parse(v.phone) } : {}),
        passwordHash: await hashPassword(pw.data),
        roleIds,
        status: 'active',
        failedLogins: 0,
        tokenVersion: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: 'cli',
        updatedBy: 'cli',
      };
      await db.collection<UserDoc>('users').insertOne(doc);
      console.log(`user ${doc._id.toHexString()} (${doc.type}); two-factor setup is asked at first sign-in`);
      return;
    }
    if (cmd === 'seed-scale') {
      need(v, 'tenant');
      const out = (m: string) => console.log(m);
      if (flags.has('--remove')) return await removeScale(db, v.tenant!, out);
      if (flags.has('--bench')) return await benchSearch(db, v.tenant!, out);
      const count = Number(v.count ?? 100_000);
      if (!Number.isInteger(count) || count < 1 || count > 500_000)
        throw new Error('--count must be 1..500000');
      await seedScale(db, v.tenant!, count, v.plan ?? 'Home 50', out);
      return;
    }

    if (cmd === 'run-job') {
      const [job] = positionals;
      const at = v.at ? new Date(v.at) : new Date();
      if (Number.isNaN(at.getTime()))
        throw new Error('--at must be an ISO date, e.g. 2026-12-01T10:00:00+05:30');
      const run: Record<string, () => Promise<unknown>> = {
        'postpaid-invoice': () => postpaidInvoices(client, db, at),
        'postpaid-overdue': () => postpaidOverdue(client, db, at),
        'reconcile-wallets': () => reconcileWallets(db),
      };
      if (!job || !run[job]) throw new Error(`run-job needs one of: ${Object.keys(run).join(', ')}`);
      console.log(JSON.stringify(await run[job]()));
      return;
    }

    if (cmd === 'tenant-feature') {
      need(v, 'tenant', 'advanced-addressing');
      const on = v['advanced-addressing'];
      if (on !== 'on' && on !== 'off') throw new Error('--advanced-addressing must be on or off');
      const t = await db.collection<TenantDoc>('tenants').findOne({ slug: v.tenant!.toLowerCase() });
      if (!t || t.slug === PLATFORM_SLUG) throw new Error(`no tenant "${v.tenant}"`);
      const before = t.features?.advancedAddressing === true;
      await db
        .collection<TenantDoc>('tenants')
        .updateOne(
          { _id: t._id },
          { $set: { 'features.advancedAddressing': on === 'on', updatedAt: now, updatedBy: 'cli' } },
        );
      await db.collection<AuditLogDoc>('audit_logs').insertOne({
        _id: new ObjectId(),
        tenantId: t._id,
        actor: { id: 'cli', type: 'system', name: 'server command line' },
        action: 'tenant.feature',
        entity: { type: 'tenant', id: t._id.toHexString() },
        before: { advancedAddressing: before },
        after: { advancedAddressing: on === 'on' },
        createdAt: now,
      });
      console.log(`${t.slug}: advanced addressing ${on}`);
      return;
    }

    if (cmd === 'static-ips') {
      need(v, 'tenant');
      const t = await db.collection<TenantDoc>('tenants').findOne({ slug: v.tenant!.toLowerCase() });
      if (!t) throw new Error(`no tenant "${v.tenant}"`);
      const subs = await db
        .collection<SubscriberDoc>('subscribers')
        .find({ tenantId: t._id, status: { $ne: 'deleted' }, 'network.staticIp': { $type: 'string' } })
        .project<Pick<SubscriberDoc, '_id' | 'customerNo' | 'username' | 'network'>>({
          customerNo: 1,
          username: 1,
          network: 1,
        })
        .toArray();
      const rows = await staticIpsInPools(db, t._id, subs);
      console.log(['customer_no', 'username', 'static_ip', 'pool', 'tag', 'use', 'router'].join('\t'));
      for (const r of rows)
        console.log([r.customerNo, r.username ?? '', r.staticIp, r.pool, r.tag, r.use, r.router].join('\t'));
      console.error(
        `${rows.length} static IP${rows.length === 1 ? '' : 's'} inside a pool (read-only report)`,
      );
      return;
    }

    if (cmd === 'wallet-report') {
      // A slug typed without --tenant must not report every ISP.
      if (positionals.length) throw new Error(`unexpected argument: ${positionals.join(' ')}`);
      const tenants = await db
        .collection<TenantDoc>('tenants')
        .find(v.tenant !== undefined ? { slug: v.tenant.toLowerCase() } : {}, { projection: { slug: 1 } })
        .toArray();
      if (v.tenant !== undefined && !tenants.length) throw new Error(`no tenant "${v.tenant}"`);
      const wallets = await db
        .collection<WalletDoc>('wallets')
        .find({
          tenantId: { $in: tenants.map((t) => t._id) },
          $or: [{ balancePaise: { $lt: 0 } }, { creditLimitPaise: { $gt: 0 } }],
        })
        .toArray();
      const owners = await db
        .collection<ResellerDoc>('resellers')
        .find({ _id: { $in: wallets.map((w) => w.ownerId) } }, { projection: { code: 1 } })
        .toArray();
      const slugs = new Map(tenants.map((t) => [t._id.toHexString(), t.slug]));
      const codes = new Map(owners.map((r) => [r._id.toHexString(), r.code]));
      console.log(['isp', 'company_code', 'balance_paise', 'credit_limit_paise', 'frozen'].join('\t'));
      const rows = wallets.map((w) =>
        [
          slugs.get(w.tenantId.toHexString()),
          w.ownerType === 'tenant' ? 'MASTER' : (codes.get(w.ownerId.toHexString()) ?? '?'),
          w.balancePaise,
          w.creditLimitPaise,
          w.frozen ? 'yes' : 'no',
        ].join('\t'),
      );
      for (const r of rows.sort()) console.log(r);
      console.error(`${rows.length} wallet${rows.length === 1 ? '' : 's'} (read-only report)`);
      return;
    }

    if (cmd === 'subscribers-delete') {
      need(v, 'tenant', 'reseller');
      // A batch id typed without --import-batch must not select every batch.
      if (positionals.length) throw new Error(`unexpected argument: ${positionals.join(' ')}`);
      if (v.expect !== undefined && !/^\d+$/.test(v.expect)) throw new Error('--expect must be a number');
      await deleteResellerSubscribers(
        { client, db },
        {
          tenant: v.tenant!,
          reseller: v.reseller!,
          ...(v['import-batch'] !== undefined ? { importBatch: v['import-batch'] } : {}),
          ...(v.expect !== undefined ? { expect: Number(v.expect) } : {}),
          apply: flags.has('--apply'),
        },
        (m) => console.log(m),
      );
      return;
    }

    if (cmd === 'import-kyc') {
      need(v, 'tenant', 'dir');
      const key = process.env.FIELD_ENCRYPTION_KEY;
      if (!key) throw new Error('FIELD_ENCRYPTION_KEY is required (run inside the api container)');
      const report = await importKycFiles(db, filesFromEnv(process.env, new FieldCrypto(key)), {
        tenant: v.tenant!,
        dir: v.dir!,
        apply: flags.has('--apply'),
        log: (m) => console.log(m),
      });
      console.log(formatKycReport(report));
      if (report.rejected.length) process.exitCode = 2;
      return;
    }

    if (cmd === 'import-legacy') {
      need(v, 'tenant');
      if (process.stdin.isTTY)
        throw new Error('pipe the snapshot in: psql ... -f legacy-export.sql | ... import-legacy');
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      const parsed = snapshotSchema.safeParse(JSON.parse(raw));
      raw = '';
      if (!parsed.success)
        throw new Error(
          `snapshot not recognised: ${parsed.error.issues[0]!.path.join('.')} ${parsed.error.issues[0]!.message}`,
        );
      const sites = (v.sites ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map(Number);
      if (sites.some((n) => !Number.isInteger(n)))
        throw new Error('--sites takes old site numbers, e.g. 2,5');
      const report = await importLegacy(client, db, parsed.data, {
        tenant: v.tenant!,
        apply: flags.has('--apply'),
        sites,
        log: (m) => console.log(m),
      });
      const inScope = parsed.data.subscribers.filter(
        (x) => !sites.length || parsed.data.sites.some((st) => st.id === x.siteId && sites.includes(st.msr)),
      ).length;
      console.log(formatReport(report, { subscribers: inScope }));
      if (!report.dryRun && report.mismatches.length) process.exitCode = 2;
      return;
    }

    if (cmd === 'reset-password') {
      need(v, 'tenant');
      if (!v.email && !v.phone) throw new Error('give --email or --phone');
      const platform = v.tenant === PLATFORM_SLUG;
      const tenant = platform
        ? null
        : await db.collection<TenantDoc>('tenants').findOne({ slug: v.tenant!.toLowerCase() });
      if (!platform && !tenant) throw new Error(`tenant ${v.tenant} not found`);
      const users = db.collection<UserDoc>('users');
      const user = await users.findOne({
        tenantId: tenant?._id ?? null,
        ...(v.email ? { email: emailSchema.parse(v.email) } : { phone: phoneSchema.parse(v.phone) }),
      });
      if (!user) throw new Error(`no account with that ${v.email ? 'email' : 'phone'} in ${v.tenant}`);
      const pw = passwordSchema.safeParse(await readPassword());
      if (!pw.success) throw new Error(`password ${pw.error.issues[0]!.message}`);
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            passwordHash: await hashPassword(pw.data),
            failedLogins: 0,
            updatedAt: now,
            updatedBy: 'cli',
          },
          $inc: { tokenVersion: 1 },
          $unset: { lockedUntil: '', ...(resetMfa ? { totp: '' } : {}) },
        },
      );
      await db
        .collection<RefreshTokenDoc>('refresh_tokens')
        .updateMany(
          { userId: user._id, revokedAt: { $exists: false } },
          { $set: { revokedAt: now, revokedReason: 'admin' } },
        );
      const actor = { id: 'cli', type: 'system', name: 'server command line' };
      const entity = { type: 'user', id: user._id.toHexString() };
      await db.collection<AuditLogDoc>('audit_logs').insertMany([
        {
          _id: new ObjectId(),
          tenantId: user.tenantId,
          actor,
          action: 'user.password_reset',
          entity,
          after: { password: '[redacted]' },
          createdAt: now,
        },
        ...(resetMfa
          ? [
              {
                _id: new ObjectId(),
                tenantId: user.tenantId,
                actor,
                action: 'user.2fa_reset',
                entity,
                createdAt: now,
              },
            ]
          : []),
      ]);
      console.log(
        `password set for ${user.name}; signed out everywhere${resetMfa ? '; two-factor removed (set up again at sign-in)' : ''}`,
      );
      return;
    }
    if (cmd.startsWith('integration-')) {
      const crypto = () => {
        if (!process.env.FIELD_ENCRYPTION_KEY) throw new Error('FIELD_ENCRYPTION_KEY is required');
        return new FieldCrypto(process.env.FIELD_ENCRYPTION_KEY);
      };
      const tenantBySlug = async (slug: string) => {
        const t = await db.collection<TenantDoc>('tenants').findOne({ slug: slug.toLowerCase() });
        if (!t) throw new Error(`no ISP "${slug}"`);
        return t;
      };
      if (cmd === 'integration-create') {
        need(v, 'tenant', 'name', 'scopes');
        const t = await tenantBySlug(v.tenant!);
        const r = await createIntegrationClient(db, crypto(), {
          tenantId: t._id,
          name: v.name!,
          scopes: parseScopes(v.scopes!),
          ipAllow: parseIpAllow(v.ip),
          ...(v.expires ? { expiresAt: parseExpiry(v.expires) } : {}),
          ...(v.rps || v.burst ? { rateLimit: parseRateLimit(v.rps, v.burst)! } : {}),
          ...(v.webhook ? { webhookUrl: v.webhook } : {}),
        });
        console.log(`integration ${r.client._id.toHexString()} for ${t.name}: ${r.client.scopes.join(', ')}`);
        if (r.client.ipAllow.length && !ipAllowEnforced()) console.log(IP_IGNORED_NOTE);
        console.log(ANY_ADDRESS_WARNING);
        console.log(`key (shown once, store it in the app's secret store): ${r.key}`);
        if (r.webhookSecret) console.log(`webhook signing secret (shown once): ${r.webhookSecret}`);
        return;
      }
      if (cmd === 'integration-setting') {
        need(v, 'tenant');
        const pairs = [
          ['reseller-nas-secret', 'resellerNasSecret', 'router secrets'],
          ['reseller-kyc-files', 'resellerKycFiles', 'KYC files'],
        ] as const;
        const given = pairs.filter(([flag]) => v[flag] !== undefined);
        if (!given.length) throw new Error('give --reseller-nas-secret and/or --reseller-kyc-files <on|off>');
        const t = await tenantBySlug(v.tenant!);
        for (const [flag, name, what] of given) {
          const on = v[flag];
          if (on !== 'on' && on !== 'off') throw new Error(`--${flag} must be on or off`);
          await setIntegrationSetting(db, t._id, name, on === 'on');
          console.log(`${what} in the reseller app API: ${on} for ${t.name}`);
        }
        return;
      }
      if (cmd === 'integration-list') {
        const t = v.tenant ? await tenantBySlug(v.tenant) : null;
        for (const c of await listIntegrationClients(db, t?._id))
          console.log(
            [
              c._id.toHexString(),
              c.tenantId.toHexString(),
              c.name,
              c.status,
              c.scopes.join('+'),
              c.ipAllow.length
                ? `${c.ipAllow.join(',')}${ipAllowEnforced() ? '' : ' (ignored)'}`
                : 'any address',
              c.expiresAt ? `expires ${c.expiresAt.toISOString()}` : 'no expiry',
              c.rateLimit ? `${c.rateLimit.perSecond}/s burst ${c.rateLimit.burst}` : 'default limit',
              c.moneyCapPaisePerHour ? `money ${c.moneyCapPaisePerHour} paise/h` : 'default money cap',
              c.webhook?.url ?? '-',
              c.lastUsedAt?.toISOString() ?? 'never used',
            ].join('\t'),
          );
        return;
      }
      need(v, 'id');
      if (cmd === 'integration-rotate') {
        console.log(`new key (shown once): ${await rotateIntegrationKey(db, v.id!)}`);
        return;
      }
      if (cmd === 'integration-limits') {
        const cap = v['money-cap-paise'];
        const rate = flags.has('--default') ? null : parseRateLimit(v.rps, v.burst);
        if (rate === undefined && cap === undefined)
          throw new Error('give --rps <n> --burst <n>, --default, and/or --money-cap-paise <n|default>');
        if (rate !== undefined) {
          await setIntegrationRateLimit(db, v.id!, rate);
          console.log(
            rate
              ? `limit ${rate.perSecond}/s, burst ${rate.burst} (within 30 s)`
              : 'default limit (within 30 s)',
          );
        }
        if (cap !== undefined) {
          const paise = parseMoneyCap(cap);
          await setMoneyCap(db, v.id!, paise);
          console.log(
            paise ? `money cap ${paise} paise an hour (within 30 s)` : 'default money cap (within 30 s)',
          );
        }
        return;
      }
      if (cmd === 'integration-webhook') {
        if (v.types !== undefined && !v.webhook && !flags.has('--remove')) {
          const types = parseEventTypes(v.types);
          await setWebhookTypes(db, v.id!, types);
          console.log(`webhook events: ${types ? types.join(', ') : 'all'}`);
          return;
        }
        if (!v.webhook && !flags.has('--remove')) throw new Error('give --webhook <url> or --remove');
        const secret = await setIntegrationWebhook(db, crypto(), v.id!, v.webhook ?? null);
        console.log(secret ? `webhook signing secret (shown once): ${secret}` : 'webhook removed');
        return;
      }
      if (cmd === 'integration-disable' || cmd === 'integration-enable') {
        await setIntegrationStatus(db, v.id!, cmd === 'integration-enable' ? 'active' : 'disabled');
        console.log(cmd === 'integration-enable' ? 'enabled' : 'disabled (within 30 s)');
        return;
      }
    }
    throw new Error(USAGE);
  } finally {
    await client.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
