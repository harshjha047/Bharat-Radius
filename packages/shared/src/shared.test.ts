import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FieldCrypto } from './field-crypto.js';
import { base32Decode, base32Encode, hotp, totpStep, verifyTotp } from './totp.js';
import {
  BUILT_IN_ROLES,
  L1_ONLY_PERMISSIONS,
  PERMISSIONS,
  RESELLER_PERMISSIONS,
  effectiveResellerPermissions,
  grantableToChild,
} from './permissions.js';

const key = () => randomBytes(32).toString('base64');

describe('FieldCrypto', () => {
  it('round-trips and binds to aad', () => {
    const fc = new FieldCrypto(key());
    const e = fc.encrypt('s3cret', 'nas:1');
    expect(e.keyId).toBe('k1');
    expect(fc.decrypt(e, 'nas:1')).toBe('s3cret');
    expect(() => fc.decrypt(e, 'nas:2')).toThrow();
    expect(() => fc.decrypt({ ...e, data: Buffer.from('x').toString('base64') }, 'nas:1')).toThrow();
  });

  it('rotates: new key encrypts, old key still decrypts', () => {
    const oldK = key();
    const old = new FieldCrypto(`a:${oldK}`);
    const e = old.encrypt('v', 'x');
    const rotated = new FieldCrypto(`b:${key()},a:${oldK}`);
    expect(rotated.decrypt(e, 'x')).toBe('v');
    expect(rotated.needsRotation(e)).toBe(true);
    expect(rotated.encrypt('v', 'x').keyId).toBe('b');
  });

  it('rejects short keys', () => {
    expect(() => new FieldCrypto(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('TOTP', () => {
  it('matches RFC 6238 SHA-1 vectors (6-digit truncation)', () => {
    const secret = Buffer.from('12345678901234567890');
    expect(hotp(secret, totpStep(59_000))).toBe('287082');
    expect(hotp(secret, totpStep(1_111_111_109_000))).toBe('081804');
    expect(hotp(secret, totpStep(20_000_000_000_000))).toBe('353130');
  });

  it('base32 round-trips', () => {
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
  });

  it('accepts ±1 step and refuses replays', () => {
    const s = base32Encode(Buffer.from('12345678901234567890'));
    const t = 1_111_111_109_000;
    const step = totpStep(t);
    expect(verifyTotp(s, '081804', t)).toBe(step);
    expect(verifyTotp(s, '081804', t + 30_000)).toBe(step);
    expect(verifyTotp(s, '081804', t + 61_000)).toBeNull();
    expect(verifyTotp(s, '081804', t, step)).toBeNull();
    expect(verifyTotp(s, '08180', t)).toBeNull();
  });
});

describe('roles', () => {
  it('built-in roles use only known permissions; reseller roles stay within the reseller set', () => {
    for (const r of BUILT_IN_ROLES) {
      for (const p of r.permissions) expect(PERMISSIONS).toContain(p);
      if (r.scope === 'reseller') for (const p of r.permissions) expect(RESELLER_PERMISSIONS).toContain(p);
    }
  });
});

describe('Cancel plan', () => {
  it('of the built-in roles only ISP Admin and Reseller Owner have it', () => {
    const having = BUILT_IN_ROLES.filter((r) => r.permissions.includes('subscribers.cancel_plan'));
    expect(having.map((r) => r.name)).toEqual(['ISP Admin', 'Reseller Owner']);
  });
});

describe('reseller permissions', () => {
  const ordinary = RESELLER_PERMISSIONS.filter(
    (p) => !L1_ONLY_PERMISSIONS.includes(p) && p !== 'wallets.refund' && p !== 'subscribers.cancel_plan',
  );
  it('absent lists inherit; each level can only narrow what is above it', () => {
    expect(effectiveResellerPermissions([{}])).toEqual(ordinary);
    expect(effectiveResellerPermissions([{}, {}])).toEqual(ordinary);
    expect(
      effectiveResellerPermissions([
        { permissions: ['subscribers.read', 'subscribers.write', 'billing.read'] },
        {},
        { permissions: ['subscribers.read', 'billing.read', 'wallets.transfer'] },
      ]),
    ).toEqual(['subscribers.read', 'billing.read']);
    expect(effectiveResellerPermissions([{ permissions: ['tenant.settings', 'subscribers.read'] }])).toEqual([
      'subscribers.read',
    ]);
    expect(
      effectiveResellerPermissions([{ permissions: [] }, { permissions: ['subscribers.read'] }]),
    ).toEqual([]);
  });

  it('level-1-only permissions: ticked on level 1 only, never inherited, never below level 1', () => {
    const l1 = { permissions: ['subscribers.read', 'subscribers.delete'] };
    expect(effectiveResellerPermissions([l1])).toEqual(['subscribers.read', 'subscribers.delete']);
    expect(effectiveResellerPermissions([l1, {}])).toEqual(['subscribers.read']);
    expect(effectiveResellerPermissions([l1, { permissions: ['subscribers.delete'] }])).toEqual([]);
    expect(effectiveResellerPermissions([{}]).some((p) => L1_ONLY_PERMISSIONS.includes(p))).toBe(false);
    expect(grantableToChild([])).toEqual(RESELLER_PERMISSIONS);
    expect(grantableToChild([l1])).toEqual(['subscribers.read']);
    expect(effectiveResellerPermissions([{}, {}, {}])).toContain('subscribers.password.reveal');
    const plans = { permissions: [...ordinary, 'plans.write'] };
    expect(effectiveResellerPermissions([plans])).toContain('plans.write');
    expect(effectiveResellerPermissions([plans, {}])).not.toContain('plans.write');
    expect(grantableToChild([plans])).not.toContain('plans.write');
  });

  it.each([
    ['Reverse & refund', 'wallets.refund'],
    ['Cancel plan', 'subscribers.cancel_plan'],
  ] as const)('%s: any level, only through a parent that has it, never inherited', (_, perm) => {
    const yes = { permissions: ['subscribers.read', perm] };
    const no = { permissions: ['subscribers.read'] };
    const has = (...chain: { permissions?: string[] }[]) =>
      effectiveResellerPermissions(chain).includes(perm);
    expect([has(yes), has(yes, yes), has(yes, yes, yes)]).toEqual([true, true, true]);
    expect([has({}), has(yes, {}), has(yes, {}, yes), has(yes, yes, {})]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect([has(no, yes), has(yes, no, yes)]).toEqual([false, false]);
    expect(grantableToChild([yes])).toContain(perm);
    expect(grantableToChild([yes, yes])).toContain(perm);
    expect(grantableToChild([yes, {}])).not.toContain(perm);
    expect(grantableToChild([no])).not.toContain(perm);
  });
});

describe('MikroTik rate', async () => {
  const { formatKbps, mikrotikRateLimit, burstProblem } = await import('./rate.js');
  it('formats upload/download with decimal units', () => {
    expect(formatKbps(50_000)).toBe('50M');
    expect(formatKbps(512)).toBe('512k');
    expect(mikrotikRateLimit({ downloadKbps: 100_000, uploadKbps: 50_000 })).toBe('50M/100M');
  });
  it('adds burst fields in RouterOS order', () => {
    const s = { downloadKbps: 50_000, uploadKbps: 20_000 };
    const b = {
      downloadKbps: 80_000,
      uploadKbps: 30_000,
      thresholdDownloadKbps: 40_000,
      thresholdUploadKbps: 15_000,
      timeSecs: 16,
    };
    expect(mikrotikRateLimit(s, b)).toBe('20M/50M 30M/80M 15M/40M 16/16');
    expect(burstProblem(s, b)).toBeNull();
    expect(burstProblem(s, { ...b, downloadKbps: 10_000 })).toMatch(/exceed/);
  });
});
