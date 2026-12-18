/**
 * In-memory token buckets for the integration hot path (no database write per call). State is per API replica,
 * so with N replicas behind the proxy a client can get up to N times a limit (docs/runbooks/integrations.md).
 * Memory is bounded: an entry idle for `idleMs` is dropped (a dropped bucket is a full one, so idleMs must cover
 * the slowest refill), and past `maxEntries` the least recently used entry goes.
 */
export type Clock = () => number;

export interface Rate {
  perSecond: number;
  burst: number;
}

/** Rejected for `afterMs` in a row (no gap longer than `gapMs` between rejections): refuse everything for `forMs`. */
export interface Cooldown {
  afterMs: number;
  forMs: number;
  gapMs: number;
}

export interface Take {
  ok: boolean;
  /** Whole seconds until a call can pass (0 when ok). */
  retryAfterSecs: number;
  /** Calls left right now (after this one). */
  remaining: number;
  /** Refused because of (or by starting) a cooldown. */
  cooldown: boolean;
}

interface Bucket {
  tokens: number;
  /** Last refill. */
  at: number;
  /** Last use (LRU and idle eviction). */
  seen: number;
  overSince?: number | undefined;
  lastOver?: number | undefined;
  coolUntil?: number | undefined;
}

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
/** Idle entries dropped per call, so the sweep's cost stays constant. */
const SWEEP_PER_CALL = 8;

export class TokenBuckets {
  // A Map iterates in insertion order; every use re-inserts, so the first entry is the least recently used.
  private readonly m = new Map<string, Bucket>();

  constructor(private readonly o: { maxEntries: number; idleMs: number; now?: Clock }) {}

  get size(): number {
    return this.m.size;
  }

  private sweep(now: number) {
    let n = 0;
    for (const [k, b] of this.m) {
      if (n++ >= SWEEP_PER_CALL || now - b.seen < this.o.idleMs) return;
      this.m.delete(k);
    }
  }

  take(key: string, r: Rate, cooldown?: Cooldown): Take {
    const now = (this.o.now ?? Date.now)();
    this.sweep(now);
    let b = this.m.get(key);
    if (b) this.m.delete(key);
    else {
      b = { tokens: r.burst, at: now, seen: now };
      if (this.m.size >= this.o.maxEntries) this.m.delete(this.m.keys().next().value!);
    }
    this.m.set(key, b);
    b.seen = now;

    if (b.coolUntil !== undefined) {
      if (now < b.coolUntil)
        return { ok: false, retryAfterSecs: secs(b.coolUntil - now), remaining: 0, cooldown: true };
      b.coolUntil = b.overSince = b.lastOver = undefined;
    }
    b.tokens = Math.min(r.burst, b.tokens + ((now - b.at) / 1000) * r.perSecond);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true, retryAfterSecs: 0, remaining: Math.floor(b.tokens), cooldown: false };
    }
    if (cooldown) {
      if (b.overSince === undefined || now - b.lastOver! > cooldown.gapMs) b.overSince = now;
      b.lastOver = now;
      if (now - b.overSince >= cooldown.afterMs) {
        b.coolUntil = now + cooldown.forMs;
        return { ok: false, retryAfterSecs: secs(cooldown.forMs), remaining: 0, cooldown: true };
      }
    }
    return {
      ok: false,
      retryAfterSecs: secs(((1 - b.tokens) / r.perSecond) * 1000),
      remaining: 0,
      cooldown: false,
    };
  }
}
