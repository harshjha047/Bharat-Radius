import { describe, expect, it } from 'vitest';
import { probeOf } from './coa.js';
import { backoffMs } from './outbox-worker.js';

describe('retry backoff', () => {
  it('doubles from 5 s and caps at 5 min', () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([5000, 10_000, 20_000, 40_000]);
    expect(backoffMs(20)).toBe(300_000);
  });
});

describe('test CoA of settled rows (CHR-005)', () => {
  it('none asked → none; the newest request wins; rows from before the guard carry no time', () => {
    const t1 = new Date('2026-12-01T10:00:00Z');
    const t2 = new Date('2026-12-01T10:05:00Z');
    expect(probeOf([{}, {}])).toBeNull();
    expect(
      probeOf([{ coaProbe: true, coaProbeRequestedAt: t1 }, { coaProbe: true, coaProbeRequestedAt: t2 }, {}]),
    ).toEqual({
      requestedAt: t2,
    });
    expect(probeOf([{ coaProbe: true }])).toEqual({ requestedAt: null });
  });
});
