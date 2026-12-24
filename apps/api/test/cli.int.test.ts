import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  PASSWORD,
  roleId,
  seedTenant,
  seedUser,
  startHarness,
  type Harness,
  type SeededUser,
} from './harness.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const NEW_PASSWORD = 'Brand-New-Fibre-77';

let h: Harness;
let admin: SeededUser;

beforeAll(async () => {
  h = await startHarness();
  const t = await seedTenant(h.db, 'clitest', 'new.example.test');
  admin = await seedUser(h, {
    tenantId: t,
    email: 'a@cli.in',
    roles: [await roleId(h.db, 'ISP Admin')],
    totp: true,
  });
});
afterAll(() => h?.close());

const login = (password: string) =>
  new Client(h).req('POST', '/api/v1/auth/login', { login: 'a@cli.in', password });

describe('cli reset-password', () => {
  it('sets a new password, removes 2FA on request, unlocks, and records it', async () => {
    await h.db
      .collection('users')
      .updateOne({ _id: admin._id }, { $set: { lockedUntil: new Date(Date.now() + 9e5) } });
    const out = execFileSync(
      process.execPath,
      [CLI, 'reset-password', '--tenant', 'clitest', '--email', 'A@cli.in', '--reset-2fa'],
      {
        input: `${NEW_PASSWORD}\n`,
        env: { ...process.env, MONGO_URL: h.config.MONGO_URL },
        encoding: 'utf8',
      },
    );
    expect(out).toContain('two-factor removed');

    expect((await login(PASSWORD)).status).toBe(401);
    const ok = await login(NEW_PASSWORD);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('mfa_enroll_required');

    const audit = await h.db
      .collection('audit_logs')
      .find({ 'entity.id': admin._id.toHexString(), 'actor.id': 'cli' })
      .toArray();
    expect(audit.map((a) => a.action).sort()).toEqual(['user.2fa_reset', 'user.password_reset']);
    expect(JSON.stringify(audit)).not.toContain(NEW_PASSWORD);
  });

  it('refuses unknown accounts and short passwords', () => {
    const run = (args: string[], input: string) =>
      execFileSync(process.execPath, [CLI, 'reset-password', ...args], {
        input,
        env: { ...process.env, MONGO_URL: h.config.MONGO_URL },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    expect(() => run(['--tenant', 'clitest', '--email', 'nobody@cli.in'], `${NEW_PASSWORD}\n`)).toThrow(
      /no account/,
    );
    expect(() => run(['--tenant', 'clitest', '--email', 'a@cli.in'], 'short\n')).toThrow(/password/);
  });
});

describe('cli tenant-feature', () => {
  it('turns advanced addressing on and off for one ISP, audited; refuses bad values and unknown ISPs', async () => {
    const run = (args: string[]) =>
      execFileSync(process.execPath, [CLI, 'tenant-feature', ...args], {
        env: { ...process.env, MONGO_URL: h.config.MONGO_URL },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    const flag = async () =>
      (await h.db.collection('tenants').findOne({ slug: 'clitest' }))?.features?.advancedAddressing;
    expect(run(['--tenant', 'clitest', '--advanced-addressing', 'on'])).toContain('advanced addressing on');
    expect(await flag()).toBe(true);
    run(['--tenant', 'clitest', '--advanced-addressing', 'off']);
    expect(await flag()).toBe(false);
    const audit = await h.db
      .collection('audit_logs')
      .find({ action: 'tenant.feature', 'actor.id': 'cli' })
      // Two CLI processes in the same second: ObjectIds from different processes do not sort by time.
      .sort({ createdAt: 1 })
      .toArray();
    expect(audit.map((a) => a.after)).toEqual([{ advancedAddressing: true }, { advancedAddressing: false }]);
    expect(() => run(['--tenant', 'clitest', '--advanced-addressing', 'yes'])).toThrow(/on or off/);
    expect(() => run(['--tenant', 'nobody', '--advanced-addressing', 'on'])).toThrow(/no tenant/);
  });
});

describe('cli wallet-report', () => {
  it('lists wallets below zero or with a credit limit, not normal ones, and changes nothing', async () => {
    const tenantId = await seedTenant(h.db, 'walletisp', 'wallets.example.test');
    // Only the fields the report reads; the collection validators ask for much more.
    const partial = { bypassDocumentValidation: true };
    const wallet = async (code: string, balancePaise: number, creditLimitPaise: number, frozen = false) => {
      const ownerId = new ObjectId();
      await h.db.collection('resellers').insertOne({ _id: ownerId, tenantId, code }, partial);
      await h.db
        .collection('wallets')
        .insertOne(
          { tenantId, ownerType: 'reseller', ownerId, balancePaise, creditLimitPaise, frozen },
          partial,
        );
    };
    await wallet('NEG', -500, 0, true);
    await wallet('CREDIT', 2000, 10000);
    await wallet('NORMAL', 1000, 0);
    await wallet('ZERO', 0, 0);

    const snapshot = async () => {
      const names = (await h.db.listCollections().toArray()).map((c) => c.name).sort();
      return Promise.all(
        names.map(async (n) => [n, await h.db.collection(n).find().sort({ _id: 1 }).toArray()]),
      );
    };
    const run = (args: string[]) =>
      execFileSync(process.execPath, [CLI, 'wallet-report', ...args], {
        env: { ...process.env, MONGO_URL: h.config.MONGO_URL },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    const before = await snapshot();
    const rows = (out: string) => out.trim().split('\n').slice(1);
    const expected = ['walletisp\tCREDIT\t2000\t10000\tno', 'walletisp\tNEG\t-500\t0\tyes'];
    expect(rows(run(['--tenant', 'walletisp']))).toEqual(expected);
    expect(rows(run([]))).toEqual(expect.arrayContaining(expected));
    expect(run([])).not.toMatch(/NORMAL|ZERO/);
    expect(() => run(['--tenant', 'nobody'])).toThrow(/no tenant/);
    expect(() => run(['walletisp'])).toThrow(/unexpected argument/);
    expect(await snapshot()).toEqual(before);
  });
});
