import { describe, expect, it } from 'vitest';
import { subnet } from '../ipv4.js';
import { natCovers, poolConflict, rangesWithout, sameRanges } from './pools.js';

const block = (cidr: string, allIps = false) => subnet(cidr, undefined, allIps)!;

describe('ranges of a pool, without the router’s own addresses', () => {
  it('leaves out an address at the start, in the middle, at the end, twice, or outside the block', () => {
    const s = block('100.64.0.0/24');
    expect(rangesWithout(s, [])).toBe('100.64.0.1-100.64.0.254');
    expect(rangesWithout(s, ['100.64.0.1'])).toBe('100.64.0.2-100.64.0.254');
    expect(rangesWithout(s, ['100.64.0.254'])).toBe('100.64.0.1-100.64.0.253');
    expect(rangesWithout(s, ['100.64.0.10', '100.64.0.10', '100.64.0.12', '10.0.0.1'])).toBe(
      '100.64.0.1-100.64.0.9,100.64.0.11,100.64.0.13-100.64.0.254',
    );
    expect(rangesWithout(block('203.0.113.4/32'), ['203.0.113.4'])).toBe('');
  });

  it('reads the router’s way of writing the same ranges; another range is another pool', () => {
    expect(sameRanges('100.64.0.1-100.64.0.9,100.64.0.10-100.64.0.20', '100.64.0.1-100.64.0.20')).toBe(true);
    expect(sameRanges('100.64.0.11, 100.64.0.1-100.64.0.9', '100.64.0.1-100.64.0.9,100.64.0.11')).toBe(true);
    expect(sameRanges('100.64.0.1-100.64.0.254', '100.64.0.2-100.64.0.254')).toBe(false);
    expect(sameRanges('', '100.64.0.2-100.64.0.254')).toBe(false);
  });
});

describe('pools already on the router', () => {
  const rows = [
    { '.id': '*1', name: 'office', ranges: '192.168.88.10-192.168.88.254' },
    { '.id': '*2', name: 'old', ranges: '10.9.0.0/24' },
    { '.id': '*3', name: 'mine', ranges: '100.64.0.2-100.64.0.254', comment: 'isp-radius pool' },
  ];
  it('refuses the same name (any case) and any shared address, never our own copy', () => {
    expect(poolConflict(rows, ['Office'], block('10.0.0.0/24'))).toMatchObject({ path: 'name' });
    expect(poolConflict(rows, ['a'], block('192.168.88.0/28'))).toMatchObject({ path: 'cidr' });
    expect(poolConflict(rows, ['a'], block('10.9.0.128/25'))).toMatchObject({ path: 'cidr' });
    expect(poolConflict(rows, ['a'], block('192.168.88.0/29'))).toBeNull(); // .1-.6: the office pool starts at .10
    expect(poolConflict(rows, ['mine'], block('100.64.0.0/23'))).toBeNull();
    // Renamed in the panel, not yet on the router: still our own copy.
    expect(poolConflict(rows, ['new', 'mine'], block('100.64.0.0/24'))).toBeNull();
    // Another pool of ours still holds the addresses on the router.
    expect(poolConflict(rows, ['b'], block('100.64.0.0/24'))).toMatchObject({ path: 'cidr' });
  });
});

describe('NAT for a private pool', () => {
  const masq = { chain: 'srcnat', action: 'masquerade' };
  const covers = (rule: Record<string, string>, lists: Record<string, string>[] = []) =>
    natCovers([rule], lists, '100.64.0.0/24');
  it('counts an enabled srcnat rule whose source takes in the whole pool', () => {
    expect(natCovers([], [], '100.64.0.0/24')).toBe(false);
    expect(covers({ ...masq, 'out-interface': 'ether1' })).toBe(true);
    expect(covers({ ...masq, 'src-address': '100.64.0.0/10' })).toBe(true);
    expect(covers({ ...masq, 'src-address': '100.64.0.0-100.64.0.255' })).toBe(true);
    expect(covers({ ...masq, action: 'src-nat', 'to-addresses': '203.0.113.1' })).toBe(true);
    expect(covers({ ...masq, 'dst-address': '!10.0.0.0/8' })).toBe(true);
    expect(covers({ ...masq, 'src-address': '!192.168.0.0/16' })).toBe(true);
    const list = [{ list: 'lan', address: '100.64.0.0/22' }];
    expect(covers({ ...masq, 'src-address-list': 'lan' }, list)).toBe(true);
  });
  it('does not count other blocks, rules that are off, other chains, or NAT for some traffic only', () => {
    expect(covers({ ...masq, 'src-address': '192.168.0.0/16' })).toBe(false);
    expect(covers({ ...masq, 'src-address': '100.64.0.0/25' })).toBe(false);
    expect(covers({ ...masq, 'src-address': '!100.64.0.0/16' })).toBe(false);
    expect(covers({ ...masq, disabled: 'true' })).toBe(false);
    expect(covers({ chain: 'srcnat', action: 'accept' })).toBe(false);
    expect(covers({ chain: 'dstnat', action: 'dst-nat' })).toBe(false);
    expect(covers({ ...masq, protocol: 'tcp', 'dst-port': '80' })).toBe(false);
    expect(covers({ ...masq, 'dst-address': '10.0.0.0/8' })).toBe(false);
    expect(covers({ ...masq, 'src-address-list': 'lan' })).toBe(false);
    expect(covers({ ...masq, 'src-address-list': 'lan' }, [{ list: 'x', address: '100.64.0.0/22' }])).toBe(
      false,
    );
  });
});
