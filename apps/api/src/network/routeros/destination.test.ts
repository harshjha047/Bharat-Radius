import { describe, expect, it } from 'vitest';
import { DestinationError, DestinationPolicy, parseCidr } from './destination.js';

const own: [string, number, 'ipv4'][] = [['172.18.0.0', 16, 'ipv4']];
const policy = new DestinationPolicy(['192.0.2.0/24'], { own });
const staff = { networks: [], allowAllPrivate: true };
const reseller = { networks: [], allowAllPrivate: false };
const approved = { networks: ['10.20.0.0/16'], allowAllPrivate: false };

describe('router API destinations (F7)', () => {
  it('never reaches loopback, link-local, metadata, multicast, own subnets or configured blocks', async () => {
    for (const ip of [
      '127.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      '172.18.0.5',
      '192.0.2.10',
    ])
      await expect(policy.resolve(ip, staff), ip).rejects.toBeInstanceOf(DestinationError);
  });

  it('public addresses are fine; private ones need approval for resellers (legacy staff routers keep working)', async () => {
    await expect(policy.resolve('203.0.113.9', reseller)).resolves.toBe('203.0.113.9');
    await expect(policy.resolve('10.20.1.1', staff)).resolves.toBe('10.20.1.1');
    await expect(policy.resolve('10.20.1.1', reseller)).rejects.toThrow(/approved router networks/);
    await expect(policy.resolve('10.20.1.1', approved)).resolves.toBe('10.20.1.1');
    await expect(policy.resolve('10.30.1.1', approved)).rejects.toThrow(/approved router networks/);
    await expect(policy.resolve('100.64.3.3', reseller)).rejects.toThrow();
  });

  it('a name must resolve only to allowed addresses, and the IP is what gets connected', async () => {
    await expect(policy.resolve('localhost', staff)).rejects.toBeInstanceOf(DestinationError);
    await expect(policy.resolve('no-such-host.invalid', staff)).rejects.toThrow(/does not resolve/);
  });

  it('loopback only when the test switch is on', async () => {
    const t = new DestinationPolicy([], { allowLoopback: true, own: [] });
    await expect(t.resolve('127.0.0.1', reseller)).resolves.toBe('127.0.0.1');
    await expect(t.resolve('169.254.169.254', staff)).rejects.toBeInstanceOf(DestinationError);
  });

  it('parses CIDRs strictly', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual(['10.0.0.0', 8, 'ipv4']);
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('nonsense')).toBeNull();
    expect(() => new DestinationPolicy(['bad'])).toThrow(/not a CIDR/);
  });
});

describe('IPv4-mapped and IPv4-embedding IPv6 spellings (round 3 recheck)', () => {
  it('every spelling of a blocked IPv4 address is blocked', async () => {
    for (const ip of [
      '::ffff:7f00:1',
      '::FFFF:127.0.0.1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '0:0:0:0:0:ffff:7f00:0001',
      '::ffff:a9fe:a9fe',
      '::ffff:ac12:5',
      '::127.0.0.1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b:1::a14:101',
    ])
      await expect(policy.resolve(ip, staff), ip).rejects.toBeInstanceOf(DestinationError);
  });

  it('mapped private addresses follow the same approval as IPv4, and connect to the IPv4 address', async () => {
    await expect(policy.resolve('::ffff:a14:101', reseller)).rejects.toThrow(/approved router networks/);
    await expect(policy.resolve('::ffff:a14:101', approved)).resolves.toBe('10.20.1.1');
    await expect(policy.resolve('::ffff:10.30.1.1', approved)).rejects.toThrow(/approved router networks/);
    await expect(policy.resolve('::ffff:cb00:7109', reseller)).resolves.toBe('203.0.113.9');
    // ordinary IPv6 is unchanged
    await expect(policy.resolve('2001:db8::1', reseller)).resolves.toBe('2001:db8::1');
  });
});
