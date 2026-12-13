import type { NasApiPush, NasManualConfig, NasSetup } from '@isp/db-mongo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attemptState,
  connectionSecurity,
  completedAt,
  configCheck,
  criticalErrors,
  durationSeconds,
  manualProbeId,
  PUSH_CONFIRM_CAP_MS,
  pushOutcome,
  setupState,
} from './setup-state.js';

const t0 = new Date('2026-12-01T10:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const base = (o: Partial<NasSetup> = {}): NasSetup => ({
  issuedAt: t0,
  issuedBy: 'u',
  expiresAt: at(15),
  attemptId: 'a1',
  tokenHash: 'h',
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
const now = at(20).getTime();
const omit = (s: NasSetup, ...keys: (keyof NasSetup)[]): NasSetup =>
  Object.fromEntries(Object.entries(s).filter(([k]) => !keys.includes(k as keyof NasSetup))) as NasSetup;

describe('setup state by evidence (CHR-005 / CHR-012)', () => {
  it('a report alone is not completion; confirmation for this attempt is', () => {
    const reported = omit(
      base({ reportedAt: at(5), ranAttemptId: 'a1', ranEvidence: 'report' }),
      'tokenHash',
    );
    expect(attemptState(reported, now)).toBe('reported');
    expect(completedAt(reported)).toBeNull();
    expect(setupState(reported, now)).toBe('expired');
    const ok = { ...reported, completedAt: at(6) };
    expect(attemptState(ok, now)).toBe('confirmed');
    expect(setupState(ok, now)).toBe('done');
  });

  it('a previous success never confirms a new attempt', () => {
    // completedAt kept from an earlier attempt (before this issuedAt)
    const s = base({ completedAt: at(-60), reportedAt: at(5), ranAttemptId: 'a1', ranEvidence: 'report' });
    expect(attemptState(s, now)).toBe('reported');
    expect(attemptState({ ...s, errors: ['ppp-aaa-mismatch'] }, now)).toBe('failed');
    // the router's history still says it was set up once
    expect(setupState(omit(s, 'tokenHash'), now)).toBe('done');
  });

  it('critical sections fail the attempt even when confirmed earlier; others do not', () => {
    const s = base({ reportedAt: at(5), ranAttemptId: 'a1', completedAt: at(6) });
    expect(attemptState({ ...s, errors: ['final-radius'] }, now)).toBe('failed');
    expect(attemptState({ ...s, errors: ['walled-garden', 'api-allow'] }, now)).toBe('confirmed');
    expect(criticalErrors(['radius', 'hotspot', 'coa', 'final-check'])).toEqual([
      'radius',
      'coa',
      'final-check',
    ]);
  });

  it('a readback mismatch fails only its own attempt', () => {
    const s = base({
      reportedAt: at(5),
      ranAttemptId: 'a1',
      configCheck: { attemptId: 'a1', at: at(6), ok: false, mismatches: ['ppp-use-radius=false'] },
    });
    expect(attemptState(s, now)).toBe('failed');
    expect(attemptState({ ...omit(s, 'ranAttemptId', 'reportedAt'), attemptId: 'a2' }, now)).toBe('issued');
  });

  it('mark + readback (no report) confirms; mark alone is "ran"', () => {
    const s = base({ ranAttemptId: 'a1', ranEvidence: 'router-mark', fetchedAt: at(1) });
    expect(attemptState(s, now)).toBe('ran');
    expect(attemptState({ ...s, completedAt: at(7) }, now)).toBe('confirmed');
  });

  it('records from before attempts: a report still counts as completion', () => {
    const legacy = omit(base({ reportedAt: at(5) }), 'tokenHash', 'attemptId');
    expect(completedAt(legacy)).toEqual(at(5));
  });
});

describe('RouterOS readback (CHR-012)', () => {
  const radius = [{ address: '198.51.100.7', comment: 'isp-radius primary a=a1', disabled: 'false' }];
  const good = {
    radius,
    pppAaa: [{ 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' }],
    incoming: [{ accept: 'true', port: '3799' }],
  };
  const want = { radiusIp: '198.51.100.7' };

  it('durations in every RouterOS spelling', () => {
    expect(durationSeconds('5m')).toBe(300);
    expect(durationSeconds('00:05:00')).toBe(300);
    expect(durationSeconds('0s')).toBe(0);
    expect(durationSeconds('1h30s')).toBe(3630);
    expect(durationSeconds('1d 00:00:01')).toBe(86_401);
    expect(durationSeconds('')).toBeNull();
    expect(durationSeconds('soon')).toBeNull();
  });

  it('matches what the setup sets', () => {
    expect(configCheck(good, want)).toEqual({ mismatches: [], unreadable: [] });
    expect(
      configCheck({ ...good, pppAaa: [{ ...good.pppAaa[0]!, 'interim-update': '00:05:00' }] }, want),
    ).toEqual({
      mismatches: [],
      unreadable: [],
    });
  });

  it('the CHR-012 state (use-radius=no, interim 0s) is a mismatch', () => {
    const r = configCheck(
      { ...good, pppAaa: [{ 'use-radius': 'false', accounting: 'true', 'interim-update': '0s' }] },
      want,
    );
    expect(r.mismatches).toEqual(['ppp-use-radius=false', 'ppp-interim-update=0s']);
  });

  it('RADIUS entry: ours, this address, enabled (the attempt mark is evidence, checked apart)', () => {
    expect(configCheck({ ...good, radius: [{ ...radius[0]!, comment: 'manual' }] }, want).mismatches).toEqual(
      ['radius-entry'],
    );
    expect(configCheck({ ...good, radius: [{ ...radius[0]!, disabled: 'true' }] }, want).mismatches).toEqual([
      'radius-entry',
    ]);
    expect(
      configCheck({ ...good, radius: [{ ...radius[0]!, address: '198.51.100.8' }] }, want).mismatches,
    ).toEqual(['radius-entry']);
    expect(configCheck({ ...good, incoming: [{ accept: 'false' }] }, want).mismatches).toEqual([
      'radius-incoming-accept=false',
    ]);
  });

  it('an unreadable menu is never a match', () => {
    expect(configCheck({ radius: null, pppAaa: [], incoming: null }, want)).toEqual({
      mismatches: [],
      unreadable: ['radius', 'ppp-aaa', 'radius-incoming'],
    });
  });
});

describe('connection security text (CHR-017)', () => {
  it('describes what the connection verified, never what is configured', () => {
    expect(connectionSecurity({ tls: true, pinned: true }, true)).toMatch(
      /certificate matched the one its setup created/,
    );
    expect(connectionSecurity({ tls: true, pinned: false }, true)).toMatch(/router identity not verified/);
    expect(connectionSecurity({ tls: false, pinned: false }, true)).toBe('api, unencrypted');
    // older records: nothing recorded, so no claim either way
    expect(connectionSecurity({}, true)).toMatch(/certificate check not recorded/);
    expect(connectionSecurity(null, false)).toBe('api, unencrypted');
  });
});

describe('CoA only from the RADIUS server (CHR-018)', () => {
  const reads = (rows: Record<string, string>[]) => ({
    radius: rows,
    pppAaa: [{ 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' }],
    incoming: [{ accept: 'true' }],
  });
  const primary = {
    address: '192.168.1.44',
    comment: 'isp-radius primary a=a1',
    service: 'ppp',
    disabled: 'false',
  };
  const want = { radiusIp: '192.168.1.44' };

  it('the primary entry alone is the supported configuration', () => {
    expect(configCheck(reads([primary]), want).mismatches).toEqual([]);
  });

  it('a CoA-only entry left by an earlier version fails the readback (it also gets authentication in an outage)', () => {
    const old = { address: '192.168.77.1', comment: 'isp-radius coa a=old', service: '', disabled: 'false' };
    expect(configCheck(reads([primary, old]), want).mismatches).toEqual(['coa-only-entry=192.168.77.1']);
  });

  it('operator entries are not ours to judge', () => {
    const op = { address: '192.168.77.1', comment: 'office', service: 'login', disabled: 'false' };
    expect(configCheck(reads([primary, op]), want).mismatches).toEqual([]);
  });

  it('a leftover found by the script is critical', () => {
    expect(criticalErrors(['final-coa-leftover', 'coa-operator'])).toEqual(['final-coa-leftover']);
  });
});

describe('one-click setup outcome', () => {
  const at = new Date('2026-12-01T10:00:00Z');
  const push = (p: Partial<NasApiPush> = {}): NasApiPush => ({
    id: 'p1',
    requestedAt: at,
    requestedBy: 'u',
    state: 'configured',
    username: 'eng',
    attempts: [],
    steps: [],
    message: '',
    warnings: [],
    confirm: { state: 'scheduled', tries: 0 },
    ...p,
  });
  const manual = (state: NasManualConfig['state'], o: Partial<NasManualConfig> = {}): NasManualConfig => ({
    id: 'm1',
    requestedAt: new Date(at.getTime() + 1000),
    requestedBy: 'u',
    state,
    checks: [],
    source: 'api-push',
    ...o,
  });
  const ok = { state: 'ok' as const, tries: 1 };

  // A faked clock: 3 s after the push unless a test moves it.
  beforeEach(() => {
    vi.useFakeTimers({ now: at.getTime() + 3000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('operational only when configured, a Verify after it passed and the second readback confirmed', () => {
    expect(pushOutcome(undefined, undefined, undefined)).toBe('none');
    expect(pushOutcome(push(), manual('verified'), undefined)).toBe('confirming');
    const sent = new Date(at.getTime() + 2000);
    const checking = manual('checking', { probeRequestedAt: sent });
    const probe = { requestedAt: sent, attemptId: manualProbeId(checking) };
    expect(pushOutcome(push({ confirm: ok }), checking, probe)).toBe('confirming');
    expect(pushOutcome(push({ confirm: ok }), manual('verified'), undefined)).toBe('operational');
  });

  it('a Verify after the push counts whoever ran it (Retry verify); one from before the push does not', () => {
    const byAdmin = manual('verified');
    delete byAdmin.source;
    expect(pushOutcome(push({ confirm: ok }), byAdmin, undefined)).toBe('operational');
    expect(
      pushOutcome(
        push({ confirm: ok }),
        manual('verified', { requestedAt: new Date(at.getTime() - 1) }),
        undefined,
      ),
    ).toBe('confirming');
  });

  it('C-1: still open 5 minutes after the push → unconfirmed; a Retry verify restarts the 5 minutes', () => {
    vi.setSystemTime(at.getTime() + PUSH_CONFIRM_CAP_MS);
    expect(pushOutcome(push(), undefined, undefined)).toBe('confirming');
    vi.setSystemTime(at.getTime() + PUSH_CONFIRM_CAP_MS + 1);
    expect(pushOutcome(push(), undefined, undefined)).toBe('unconfirmed');
    // Verified (Verify at +1 s), but the second readback never ran: 5 minutes after that Verify.
    vi.setSystemTime(at.getTime() + 1000 + PUSH_CONFIRM_CAP_MS + 1);
    expect(pushOutcome(push(), manual('verified'), undefined)).toBe('unconfirmed');
    // Retry verify at +4 min: its test CoA is waiting, and the 5 minutes start again.
    const retry = new Date(at.getTime() + 4 * 60_000);
    const again = manual('checking', { requestedAt: retry, probeRequestedAt: retry });
    const probe = { requestedAt: retry, attemptId: manualProbeId(again) };
    vi.setSystemTime(retry.getTime() + 60_000);
    expect(pushOutcome(push(), again, probe)).toBe('confirming');
    // A finished outcome is never overridden by the cap.
    vi.setSystemTime(at.getTime() + 60 * 60_000);
    expect(pushOutcome(push({ confirm: ok }), manual('verified'), undefined)).toBe('operational');
    expect(pushOutcome(push({ state: 'failed' }), undefined, undefined)).toBe('failed');
  });

  it('a failed push, Verify or second readback fails it', () => {
    expect(pushOutcome(push({ state: 'failed' }), undefined, undefined)).toBe('failed');
    expect(pushOutcome(push({ confirm: { state: 'failed', tries: 1 } }), manual('verified'), undefined)).toBe(
      'failed',
    );
    expect(pushOutcome(push({ confirm: ok }), manual('failed'), undefined)).toBe('failed');
  });
});
