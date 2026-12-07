import { describe, expect, it } from 'vitest';
import { bindMac } from './mac-bind.js';

describe('bindMac', () => {
  it('normalises Calling-Station-Id spellings and rejects non-MACs', () => {
    expect(bindMac('aa-bb-cc-dd-ee-ff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(bindMac('AABB.CCDD.EEFF')).toBe('AA:BB:CC:DD:EE:FF');
    expect(bindMac(' aabbccddeeff ')).toBe('AA:BB:CC:DD:EE:FF');
    expect(bindMac('10.0.0.1')).toBeNull();
    expect(bindMac('')).toBeNull();
    expect(bindMac(null)).toBeNull();
  });
});
