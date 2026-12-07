import type { NasCoaProbe, NasManualConfig, NasSetup } from '@isp/db-mongo';
import { describe, expect, it } from 'vitest';
import {
  attemptState,
  COA_PROBE_STALE_MS,
  configMethod,
  manualConfigCheck,
  manualOutcome,
  manualProbeId,
  setupState,
  supersededAttempt,
} from './setup-state.js';

const want = { radiusIp: '198.51.100.5', authPort: 1812, acctPort: 1813, coaPort: 3799, interimMax: 300 };
// A hand-configured RouterOS 6.49 router: no isp-radius comments, custom fields as the API prints them.
const radius = [
  {
    address: '198.51.100.5',
    service: 'ppp',
    'authentication-port': '1812',
    'accounting-port': '1813',
    disabled: 'false',
  },
];
const pppAaa = [{ 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' }];
const incoming = [{ accept: 'true', port: '3799' }];
const states = (r: ReturnType<typeof manualConfigCheck>) =>
  Object.fromEntries(r.checks.map((c) => [c.key, c.state]));

describe('manualConfigCheck', () => {
  it('passes a correct manual configuration without isp-radius comments (v6 and v7 spellings)', () => {
    expect(states(manualConfigCheck({ radius, pppAaa, incoming }, want))).toEqual({
      radius: 'ok',
      services: 'ok',
      'ppp-aaa': 'ok',
      'coa-config': 'ok',
    });
    const v7 = manualConfigCheck(
      {
        radius: [{ address: '198.51.100.5', service: 'ppp,hotspot', disabled: 'no' }],
        pppAaa: [{ 'use-radius': 'yes', accounting: 'yes', 'interim-update': '00:05:00' }],
        incoming: [{ accept: 'yes' }],
      },
      want,
    );
    expect(v7.ok).toBe(true);
  });

  it('rejects incorrect configurations', () => {
    const bad = (r: Partial<Parameters<typeof manualConfigCheck>[0]>) =>
      manualConfigCheck({ radius, pppAaa, incoming, ...r }, want);
    expect(bad({ radius: [{ ...radius[0]!, address: '203.0.113.9' }] }).ok).toBe(false);
    expect(bad({ radius: [{ ...radius[0]!, disabled: 'true' }] }).checks[0]!.detail).toMatch(/disabled/);
    expect(bad({ radius: [{ ...radius[0]!, 'authentication-port': '1645' }] }).ok).toBe(false);
    expect(states(bad({ radius: [{ ...radius[0]!, service: 'login' }] })).services).toBe('fail');
    expect(states(bad({ pppAaa: [{ ...pppAaa[0]!, accounting: 'false' }] }))['ppp-aaa']).toBe('fail');
    expect(states(bad({ pppAaa: [{ ...pppAaa[0]!, 'use-radius': 'false' }] }))['ppp-aaa']).toBe('fail');
    expect(states(bad({ pppAaa: [{ ...pppAaa[0]!, 'interim-update': '0s' }] }))['ppp-aaa']).toBe('fail');
    expect(states(bad({ pppAaa: [{ ...pppAaa[0]!, 'interim-update': '10m' }] }))['ppp-aaa']).toBe('fail');
    expect(states(bad({ incoming: [{ accept: 'false', port: '3799' }] }))['coa-config']).toBe('fail');
    expect(states(bad({ incoming: [{ accept: 'true', port: '1700' }] }))['coa-config']).toBe('fail');
    // Unreadable menus are never counted as matching.
    expect(bad({ radius: null }).ok).toBe(false);
    expect(bad({ pppAaa: null }).ok).toBe(false);
    expect(bad({ incoming: null }).ok).toBe(false);
  });

  it('skips PPP AAA where RADIUS does not serve PPP', () => {
    const r = manualConfigCheck(
      { radius: [{ ...radius[0]!, service: 'hotspot' }], pppAaa: null, incoming },
      want,
    );
    expect(states(r)['ppp-aaa']).toBe('skip');
    expect(r.ok).toBe(true);
  });
});

const t0 = new Date('2026-12-07T10:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const run = (o: Partial<NasManualConfig> = {}): NasManualConfig => ({
  id: 'r1',
  requestedAt: t0,
  requestedBy: 'u',
  state: 'checking',
  checks: [],
  probeRequestedAt: t0,
  ...o,
});
const probe = (o: Partial<NasCoaProbe> = {}): NasCoaProbe => ({
  requestedAt: t0,
  attemptId: manualProbeId({ id: 'r1' }),
  ...o,
});

describe('manualOutcome', () => {
  it('verifies only on an authenticated reply to this run’s test CoA', () => {
    expect(manualOutcome(run(), probe(), t0.getTime()).state).toBe('checking');
    expect(manualOutcome(run(), probe({ at: at(0.1), result: 'nak' })).state).toBe('verified');
    expect(manualOutcome(run(), probe({ at: at(0.1), result: 'ack' })).state).toBe('verified');
    expect(manualOutcome(run(), probe({ at: at(0.1), result: 'timeout' })).state).toBe('failed');
    expect(manualOutcome(run(), probe({ at: at(0.1), result: 'error' })).state).toBe('failed');
    // Not answered in time.
    expect(manualOutcome(run(), probe(), t0.getTime() + COA_PROBE_STALE_MS + 1).state).toBe('failed');
    // Replaced by another test (automatic attempt, Re-test): never counted for this run.
    expect(manualOutcome(run(), probe({ attemptId: 'a1', at: at(0.1), result: 'nak' })).message).toMatch(
      /replaced/,
    );
    expect(manualOutcome(run(), probe({ requestedAt: at(1), at: at(1.1), result: 'nak' })).state).toBe(
      'failed',
    );
    // Stored results stand.
    expect(manualOutcome(run({ state: 'failed' }), probe({ at: at(0.1), result: 'nak' })).state).toBe(
      'failed',
    );
    expect(manualOutcome(undefined, undefined).state).toBe('none');
  });
});

const setup = (o: Partial<NasSetup> = {}): NasSetup => ({
  issuedAt: at(-60),
  issuedBy: 'u',
  expiresAt: at(-45),
  attemptId: 'a1',
  options: {
    hotspotProfiles: [],
    dhcpServers: [],
    strictExpired: false,
    createApiUser: true,
    apiTls: true,
    allowPlainApi: false,
  },
  ...o,
});

describe('configuration method, attempt and verification are separate', () => {
  it('a failed / expired automatic attempt does not stop manual from being the method', () => {
    const s = setup();
    expect(attemptState(s, t0.getTime())).toBe('expired');
    expect(configMethod(s, run({ state: 'verified' }), 'verified')).toBe('manual');
    expect(configMethod(s, run({ state: 'failed' }), 'failed')).toBe('none');
    // A later failing run keeps the method; its verification status is failed.
    expect(configMethod(s, run({ state: 'failed', lastVerifiedAt: at(-5) }), 'failed')).toBe('manual');
    expect(configMethod(undefined, undefined, 'none')).toBe('none');
  });

  it('an automatic attempt confirmed after a manual verification wins; an older one does not', () => {
    const m = run({ state: 'verified' });
    const older = setup({ completedAt: at(-30) });
    expect(configMethod(older, m, 'verified')).toBe('manual');
    const newer = setup({ issuedAt: at(5), expiresAt: at(20), completedAt: at(10) });
    expect(configMethod(newer, m, 'verified')).toBe('automatic');
    expect(configMethod(newer, undefined, 'none')).toBe('automatic');
  });

  it('cancelled and older-than-manual attempts are superseded; cancellation keeps the record', () => {
    const c = setup({ cancelledAt: at(-1), fetchedAt: at(-59) });
    expect(attemptState(c, t0.getTime())).toBe('cancelled');
    expect(supersededAttempt(c, undefined)).toBe(true);
    expect(c.fetchedAt).toEqual(at(-59));
    expect(setupState(c, t0.getTime())).toBe('expired');
    expect(supersededAttempt(setup(), run())).toBe(true);
    expect(supersededAttempt(setup({ issuedAt: at(1) }), run())).toBe(false);
    expect(supersededAttempt(setup(), undefined)).toBe(false);
  });
});
