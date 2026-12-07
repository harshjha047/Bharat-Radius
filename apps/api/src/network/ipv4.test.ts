import { describe, expect, it } from 'vitest';
import { isPrivate, overlaps, prefixOf, subnet } from './ipv4.js';

describe('subnet', () => {
  it('works out a /24 the way H8 shows it', () => {
    expect(subnet('10.10.1.0/24')).toEqual({
      cidr: '10.10.1.0/24',
      prefix: 24,
      netmask: '255.255.255.0',
      network: '10.10.1.0',
      broadcast: '10.10.1.255',
      first: '10.10.1.1',
      last: '10.10.1.254',
      total: 254,
      ranges: '10.10.1.1-10.10.1.254',
    });
  });

  it('clears host bits, takes a dotted netmask, and All IPs uses network and broadcast', () => {
    expect(subnet('100.64.3.77/22')?.cidr).toBe('100.64.0.0/22');
    expect(subnet('100.64.3.77', '255.255.252.0')?.cidr).toBe('100.64.0.0/22');
    const all = subnet('103.109.223.32/29', undefined, true)!;
    expect([all.first, all.last, all.total, all.ranges]).toEqual([
      '103.109.223.32',
      '103.109.223.39',
      8,
      '103.109.223.32-103.109.223.39',
    ]);
  });

  it('handles /31 and /32 (every address usable) and rejects bad input', () => {
    expect(subnet('1.2.3.4/32')).toMatchObject({ total: 1, ranges: '1.2.3.4' });
    expect(subnet('1.2.3.4/31')).toMatchObject({ total: 2, ranges: '1.2.3.4-1.2.3.5' });
    expect(subnet('1.2.3.4')).toMatchObject({ prefix: 32 });
    for (const bad of [
      '10.0.0.0/15',
      '10.0.0.0/33',
      '10.0.0/24',
      '10.0.0.256/24',
      '010.0.0.0/24',
      '10.0.0.0/24/1',
    ])
      expect(subnet(bad), bad).toBeNull();
    expect(subnet('10.0.0.0', '255.0.255.0')).toBeNull();
  });
});

describe('helpers', () => {
  it('prefixOf, overlaps, isPrivate', () => {
    expect(prefixOf('255.255.255.128')).toBe(25);
    expect(prefixOf('255.255.255.255')).toBe(32);
    expect(prefixOf('0.0.0.0')).toBe(0);
    expect(overlaps('10.0.0.0/24', '10.0.0.128/25')).toBe(true);
    expect(overlaps('10.0.0.0/25', '10.0.0.128/25')).toBe(false);
    expect(isPrivate('100.64.0.0/22')).toBe(true);
    expect(isPrivate('172.31.0.0/24')).toBe(true);
    expect(isPrivate('103.109.223.32/29')).toBe(false);
  });
});
