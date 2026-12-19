import { describe, expect, it } from 'vitest';
import {
  MAX_ROUTER_PICK,
  loadRouterPick,
  pickerState,
  saveRouterPick,
  speedKey,
  speedParams,
  togglePick,
} from './live-speed';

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

  it('a new selection is a new query (fetched at once, old request aborted); same set in any order is the same', () => {
    expect(speedKey([A, B])).toEqual(speedKey([B, A]));
    expect(speedKey([A])).not.toEqual(speedKey([A, B]));
    expect(speedKey([])).not.toEqual(speedKey([A]));
  });

  it('polls send the pick; choices only when asked', () => {
    expect(speedParams([], false)).toEqual({});
    expect(speedParams([B, A], false)).toEqual({ nasIds: `${A},${B}` });
    expect(speedParams([], true)).toEqual({ choices: '1' });
  });

  it('the picker is always shown; with one monitored router it is disabled with a reason', () => {
    const one = [{ monitored: true }, { monitored: false }];
    expect(pickerState(undefined, [])).toMatchObject({ disabled: true });
    expect(pickerState(one, [])).toEqual({
      disabled: true,
      title: 'Only one router has a monitored port',
      detect: false,
    });
    expect(pickerState([{ monitored: false }], [])).toMatchObject({ disabled: true });
    expect(pickerState([...one, { monitored: true }], [])).toEqual({
      disabled: false,
      title: undefined,
      detect: false,
    });
    // A router without a port: "Detect uplink ports" can help; one without only an API login cannot.
    expect(pickerState([...one, { monitored: false, reason: 'no monitored port' }], []).detect).toBe(true);
    expect(pickerState([...one, { monitored: false, reason: 'no router API login' }], []).detect).toBe(false);
    // A saved pick can always be changed back.
    expect(pickerState(one, [A])).toMatchObject({ disabled: false });
  });

  it('toggles and caps at the API limit', () => {
    expect(togglePick([], A)).toEqual([A]);
    expect(togglePick([A, B], A)).toEqual([B]);
    const full = Array.from({ length: MAX_ROUTER_PICK }, (_, i) => i.toString(16).padStart(24, '0'));
    expect(togglePick(full, A)).toHaveLength(MAX_ROUTER_PICK);
  });
});
