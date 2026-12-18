import { describe, expect, it } from 'vitest';
import { TokenBuckets, type Cooldown } from './token-bucket.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
}

const R = { perSecond: 10, burst: 20 };
const COOL: Cooldown = { afterMs: 5000, forMs: 30_000, gapMs: 1000 };

describe('token buckets', () => {
  it('allows the burst at once, then refuses with the wait for one token', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 20; i++) expect(b.take('k', R).ok).toBe(true);
    const r = b.take('k', R);
    expect(r).toEqual({ ok: false, retryAfterSecs: 1, remaining: 0, cooldown: false });
  });

  it('refills at the rate, never above the burst', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 20; i++) b.take('k', R);
    c.tick(500); // 5 tokens
    for (let i = 0; i < 5; i++) expect(b.take('k', R).ok).toBe(true);
    expect(b.take('k', R).ok).toBe(false);
    c.tick(3600_000);
    expect(b.take('k', R).remaining).toBe(19);
  });

  it('a slow rate reports Retry-After in whole seconds', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 600_000, now: c.now });
    const perMin = { perSecond: 30 / 60, burst: 30 };
    for (let i = 0; i < 30; i++) expect(b.take('s', perMin).ok).toBe(true);
    expect(b.take('s', perMin).retryAfterSecs).toBe(2);
  });

  it('keys are independent', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 20; i++) b.take('GET /a', R);
    expect(b.take('GET /a', R).ok).toBe(false);
    expect(b.take('GET /b', R).ok).toBe(true);
  });

  it('a single spike gets a 429, no cooldown', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 25; i++) b.take('k', R, COOL);
    c.tick(1000);
    expect(b.take('k', R, COOL)).toMatchObject({ ok: true, cooldown: false });
  });

  it('over the limit 5 s in a row: refused for 30 s, then allowed again', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 20; i++) b.take('k', R, COOL);
    // 20/s against 10/s: refused every 100 ms (admitted calls in between do not end the streak).
    let last = b.take('k', R, COOL);
    let ms = 0;
    for (; ms < 6000 && !last.cooldown; ms += 50) {
      c.tick(50);
      last = b.take('k', R, COOL);
    }
    expect(ms).toBeGreaterThanOrEqual(4950);
    expect(last).toMatchObject({ ok: false, cooldown: true, retryAfterSecs: 30 });
    c.tick(29_000);
    expect(b.take('k', R, COOL)).toMatchObject({ ok: false, cooldown: true, retryAfterSecs: 1 });
    c.tick(1000);
    expect(b.take('k', R, COOL)).toMatchObject({ ok: true, cooldown: false, remaining: 19 });
  });

  it('a gap of more than a second without a refusal restarts the 5 s streak', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 100, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 21; i++) b.take('k', R, COOL); // refused once
    for (let s = 0; s < 6; s++) {
      c.tick(1500); // quiet 1.5 s, then drain and get refused again
      for (let i = 0; i < 16; i++) b.take('k', R, COOL);
      expect(b.take('k', R, COOL).cooldown).toBe(false);
    }
  });

  it('memory: at most maxEntries; the least recently used goes first', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 3, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 20; i++) b.take('a', R);
    b.take('b', R);
    b.take('c', R);
    b.take('a', R); // a is now the most recent
    b.take('d', R); // evicts b
    expect(b.size).toBe(3);
    expect(b.take('a', R).ok).toBe(false); // a kept its (empty) bucket
    for (let i = 0; i < 10_000; i++) b.take(`x${i}`, R);
    expect(b.size).toBe(3);
  });

  it('memory: idle entries are dropped as calls come in', () => {
    const c = clock();
    const b = new TokenBuckets({ maxEntries: 1000, idleMs: 60_000, now: c.now });
    for (let i = 0; i < 8; i++) b.take(`old${i}`, R);
    expect(b.size).toBe(8);
    c.tick(60_000);
    b.take('new', R);
    expect(b.size).toBe(1);
  });
});
