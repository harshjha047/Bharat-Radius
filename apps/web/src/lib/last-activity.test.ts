import { describe, expect, it } from 'vitest';
import { connectionState, isOnline, lastEvent, type SessionEntry } from './last-activity';

const session = (o: Partial<SessionEntry> = {}): SessionEntry => ({
  stoppedAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  stale: false,
  terminateCause: 'User-Request',
  ...o,
});

describe('last activity', () => {
  it('is online while any session is open and reporting', () => {
    expect(isOnline([session(), session({ stoppedAt: null })])).toBe(true);
    expect(isOnline([session(), session({ stoppedAt: null, stale: true })])).toBe(false);
    expect(isOnline([])).toBe(false);
  });

  it('states a connection only when the data establishes it', () => {
    const open = [session({ stoppedAt: null })];
    expect(connectionState(true, undefined)).toBe('online');
    expect(connectionState(false, open)).toBe('online');
    expect(connectionState(undefined, open)).toBe('online');
    expect(connectionState(false, [session()])).toBe('offline');
    expect(connectionState(false, [])).toBe('offline');
    expect(connectionState(false, undefined)).toBeNull();
    expect(connectionState(undefined, [session()])).toBeNull();
  });

  it('is null with no history', () => {
    expect(lastEvent([], [])).toBeNull();
  });

  it('takes the latest session end, not the latest started', () => {
    const e = lastEvent([session(), session({ stoppedAt: '2026-12-03T10:00:00.000Z' })], []);
    expect(e).toMatchObject({ label: 'Last session ended', at: '2026-12-03T10:00:00.000Z' });
  });

  it('shows a rejection only when it is newer than the last session', () => {
    const reject = (at: string) => [{ at, accepted: false, reason: 'Wrong password' }];
    expect(lastEvent([session()], reject('2026-12-02T00:00:00.000Z'))).toEqual({
      label: 'Last login rejected',
      at: '2026-12-02T00:00:00.000Z',
      detail: 'Reason recorded then: Wrong password',
    });
    expect(lastEvent([session()], reject('2026-11-30T00:00:00.000Z'))?.label).toBe('Last session ended');
  });

  it('reports an accepted login and a session that went quiet', () => {
    const at = '2026-12-02T00:00:00.000Z';
    expect(lastEvent([], [{ at, accepted: true, reason: null }])?.label).toBe('Last login accepted');
    expect(lastEvent([session({ stoppedAt: null, stale: true })], [])?.label).toBe(
      'Last session update received',
    );
  });
});
