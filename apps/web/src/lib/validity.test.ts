import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VALIDITY_DAYS, VALIDITY_UNITS, fromDays, toDays } from './validity';

describe('plan validity units', () => {
  it('converts each unit to days', () => {
    expect(toDays(3, 'days')).toBe(3);
    expect(toDays(2, 'weeks')).toBe(14);
    expect(toDays(3, 'months')).toBe(90);
    expect(toDays(2, 'years')).toBe(730);
    expect(VALIDITY_UNITS.map((u) => u.label)).toEqual(['Days', 'Weeks', 'Months', 'Years']);
  });

  it('shows stored days in the largest unit that divides them exactly', () => {
    expect(fromDays(365)).toEqual({ value: 1, unit: 'years' });
    expect(fromDays(730)).toEqual({ value: 2, unit: 'years' });
    expect(fromDays(90)).toEqual({ value: 3, unit: 'months' });
    expect(fromDays(30)).toEqual({ value: 1, unit: 'months' });
    expect(fromDays(14)).toEqual({ value: 2, unit: 'weeks' });
    expect(fromDays(7)).toEqual({ value: 1, unit: 'weeks' });
    expect(fromDays(45)).toEqual({ value: 45, unit: 'days' });
    expect(fromDays(1)).toEqual({ value: 1, unit: 'days' });
  });

  it('round trips', () => {
    for (const d of [1, 7, 30, 90, 365, 730, 45, 14]) {
      const { value, unit } = fromDays(d);
      expect(toDays(value, unit), String(d)).toBe(d);
    }
  });

  it('edges at the API limits', () => {
    expect(fromDays(VALIDITY_DAYS.min)).toEqual({ value: 1, unit: 'days' });
    const max = fromDays(VALIDITY_DAYS.max);
    expect(toDays(max.value, max.unit)).toBe(VALIDITY_DAYS.max);
    expect(toDays(10, 'years')).toBe(3650); // inside
    expect(toDays(11, 'years')).toBeGreaterThan(VALIDITY_DAYS.max); // outside
    expect(toDays(122, 'months')).toBe(3660); // exactly the max
    expect(toDays(123, 'months')).toBeGreaterThan(VALIDITY_DAYS.max);
  });

  it('matches the limits the API publishes for validityDays (generated openapi.json)', () => {
    const doc: unknown = JSON.parse(readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'));
    const found = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== 'object') return;
      const o = v as Record<string, unknown>;
      const p = (o.properties as Record<string, { minimum?: number; maximum?: number }> | undefined)
        ?.validityDays;
      if (p && (p.minimum !== undefined || p.maximum !== undefined)) found.add(`${p.minimum}-${p.maximum}`);
      Object.values(o).forEach(walk);
    };
    walk(doc);
    expect([...found]).toEqual([`${VALIDITY_DAYS.min}-${VALIDITY_DAYS.max}`]);
  });
});
