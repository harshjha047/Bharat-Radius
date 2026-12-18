import { describe, expect, it } from 'vitest';
import { MAX_ROUTER_PICK, loadRouterPick, saveRouterPick, togglePick } from './live-speed';

const memory = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

describe('live speed router pick', () => {
  it('remembers the pick per user; empty = all routers (removed)', () => {
    const s = memory();
    saveRouterPick('u1', [A, B], s);
    expect(loadRouterPick('u1', s)).toEqual([A, B]);
    expect(loadRouterPick('u2', s)).toEqual([]);
    saveRouterPick('u1', [], s);
    expect(s.m.size).toBe(0);
  });

  it('bad or blocked storage means all routers, never an error', () => {
    const s = memory();
    s.m.set('isp.live-speed.routers:u1', '{not json');
    expect(loadRouterPick('u1', s)).toEqual([]);
    s.m.set('isp.live-speed.routers:u1', JSON.stringify([A, 'nope', A, 7]));
    expect(loadRouterPick('u1', s)).toEqual([A]);
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadRouterPick('u1', broken)).toEqual([]);
    expect(() => saveRouterPick('u1', [A], broken)).not.toThrow();
    expect(loadRouterPick('u1', undefined)).toEqual([]);
  });

  it('toggles and caps at the API limit', () => {
    expect(togglePick([], A)).toEqual([A]);
    expect(togglePick([A, B], A)).toEqual([B]);
    const full = Array.from({ length: MAX_ROUTER_PICK }, (_, i) => i.toString(16).padStart(24, '0'));
    expect(togglePick(full, A)).toHaveLength(MAX_ROUTER_PICK);
  });
});
