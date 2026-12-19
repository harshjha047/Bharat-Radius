import { describe, expect, it } from 'vitest';
import { learnMac } from './password-learn.js';

describe('learnMac', () => {
  it('normalises a Calling-Station-Id MAC; anything else is no MAC', () => {
    expect(learnMac('aa-bb-cc-00-00-01')).toBe('AA:BB:CC:00:00:01');
    expect(learnMac('AABB.CC00.0001')).toBe('AA:BB:CC:00:00:01');
    expect(learnMac('10.0.0.1')).toBeUndefined();
    expect(learnMac(null)).toBeUndefined();
  });
});
