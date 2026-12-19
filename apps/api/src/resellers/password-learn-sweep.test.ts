import { describe, expect, it } from 'vitest';
import { CONFIRM_WINDOW_MS, decideLearn, type LearnCandidate } from './password-learn-sweep.js';

const c = (
  id: string,
  ageMs: number,
  digest = 'd1',
  calling: string | null = 'AA-BB-CC-00-00-01',
): LearnCandidate => ({
  id,
  ageMs,
  digest,
  calling,
});

describe('decideLearn (confirm mode)', () => {
  it('confirms when the router has a session from the candidate device (MAC in any notation)', () => {
    expect(decideLearn([c('1', 4000)], [{ callerId: 'aa:bb:cc:00:00:01' }])).toEqual({
      action: 'confirm',
      id: '1',
      discard: [],
    });
  });

  it('two attempts with the same password: the newest is confirmed, the older superseded', () => {
    expect(decideLearn([c('1', 9000), c('2', 4000)], [{ callerId: 'AA:BB:CC:00:00:01' }])).toEqual({
      action: 'confirm',
      id: '2',
      discard: ['1'],
    });
  });

  it('two attempts with different passwords are ambiguous: all discarded, even with a session', () => {
    expect(
      decideLearn([c('1', 4000, 'd1'), c('2', 3000, 'd2')], [{ callerId: 'AA:BB:CC:00:00:01' }]),
    ).toEqual({
      action: 'discard',
      ids: ['1', '2'],
      reason: 'ambiguous',
    });
  });

  it('no session yet: wait; past the window: discard as expired', () => {
    expect(decideLearn([c('1', 4000)], [])).toEqual({ action: 'wait', ids: ['1'] });
    expect(decideLearn([c('1', CONFIRM_WINDOW_MS)], [])).toEqual({
      action: 'discard',
      ids: ['1'],
      reason: 'expired',
    });
  });

  it('a session from another device never confirms (mac_mismatch once late)', () => {
    expect(decideLearn([c('1', 4000)], [{ callerId: 'AA:BB:CC:99:99:99' }])).toEqual({
      action: 'wait',
      ids: ['1'],
    });
    expect(decideLearn([c('1', 31_000)], [{ callerId: 'AA:BB:CC:99:99:99' }])).toMatchObject({
      action: 'discard',
      reason: 'mac_mismatch',
    });
    // No Calling-Station-Id on the candidate: the device cannot be matched, so nothing is confirmed.
    expect(decideLearn([c('1', 31_000, 'd1', null)], [{ callerId: 'AA:BB:CC:00:00:01' }])).toMatchObject({
      action: 'discard',
      reason: 'mac_mismatch',
    });
  });

  it('router API down: wait, then discard as router_api past the window', () => {
    expect(decideLearn([c('1', 4000)], null)).toEqual({ action: 'wait', ids: ['1'] });
    expect(decideLearn([c('1', 30_500)], null)).toEqual({
      action: 'discard',
      ids: ['1'],
      reason: 'router_api',
    });
  });
});
