import { describe, expect, it } from 'vitest';
import { hashIntegrationSecret, parseIntegrationKey } from '@isp/db-mongo';
import {
  checkWebhookUrl,
  ipAllowEnforced,
  parseExpiry,
  parseIpAllow,
  parseRateLimit,
  parseScopes,
} from './clients.js';
import { addressKey, allowList, hasScope } from './integration-auth.js';
import { hideTopology } from './integrations.js';
import { KycLinks } from './kyc-links.js';

const claims = {
  d: '0123456789abcdef01234567',
  t: '0123456789abcdef01234568',
  c: '0123456789abcdef01234569',
  a: 'agent-7',
  n: 'Ravi (support)',
  e: 2_000_000_000,
};

describe('integration keys', () => {
  it('parses brk_<keyId>_<secret> and refuses anything else', () => {
    const secret = 'A'.repeat(43);
    expect(parseIntegrationKey(`brk_0123456789abcdef_${secret}`)).toEqual({
      keyId: '0123456789abcdef',
      secret,
    });
    expect(parseIntegrationKey(`brk_0123456789abcdeg_${secret}`)).toBeNull();
    expect(parseIntegrationKey(`brk_0123456789abcdef_${secret}x`)).toBeNull();
    expect(parseIntegrationKey('Bearer x')).toBeNull();
    expect(hashIntegrationSecret(secret)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('staff keys include customer access, not the other way round', () => {
    expect(hasScope(new Set(['staff']), 'customer')).toBe(true);
    expect(hasScope(new Set(['customer']), 'staff')).toBe(false);
    expect(hasScope(new Set(['customer']), 'customer')).toBe(true);
  });

  it('ops is separate: it implies no read scope, and no read scope implies it', () => {
    expect(hasScope(new Set(['ops']), 'ops')).toBe(true);
    expect(hasScope(new Set(['ops']), 'customer')).toBe(false);
    expect(hasScope(new Set(['ops']), 'staff')).toBe(false);
    expect(hasScope(new Set(['staff']), 'ops')).toBe(false);
    expect(hasScope(new Set(['customer']), 'ops')).toBe(false);
    expect(hasScope(new Set(['staff', 'ops']), 'ops')).toBe(true);
    expect(hasScope(new Set(['staff', 'ops']), 'customer')).toBe(true);
  });

  it('reseller: reached by reseller and staff keys; a reseller key reaches nothing else; separate from ops', () => {
    expect(hasScope(new Set(['reseller']), 'reseller')).toBe(true);
    expect(hasScope(new Set(['staff']), 'reseller')).toBe(true);
    for (const need of ['customer', 'staff', 'ops'] as const)
      expect(hasScope(new Set(['reseller']), need)).toBe(false);
    expect(hasScope(new Set(['customer']), 'reseller')).toBe(false);
    expect(hasScope(new Set(['ops']), 'reseller')).toBe(false);
  });

  it('IP allow-lists take CIDRs and bare addresses (v4, v6) and refuse junk', () => {
    const b = allowList(['203.0.113.0/24', '198.51.100.7', '2001:db8::/48']);
    expect(b.check('203.0.113.200', 'ipv4')).toBe(true);
    expect(b.check('198.51.100.7', 'ipv4')).toBe(true);
    expect(b.check('198.51.100.8', 'ipv4')).toBe(false);
    expect(b.check('2001:db8::1', 'ipv6')).toBe(true);
    expect(() => allowList(['10.0.0.0/33'])).toThrow();
    expect(() => allowList(['example.com'])).toThrow();
    expect(() => parseIpAllow('example.com')).toThrow();
  });

  it('the IP lock is optional: no --ip means any address', () => {
    expect(parseIpAllow(undefined)).toEqual([]);
    expect(parseIpAllow(' , ')).toEqual([]);
    expect(parseIpAllow('203.0.113.7, 2001:db8::/48')).toEqual(['203.0.113.7', '2001:db8::/48']);
  });

  it('remembers IPv4 addresses as is and IPv6 by /64', () => {
    expect(addressKey('203.0.113.5')).toBe('203.0.113.5');
    expect(addressKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:9')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('64:ff9b::198.51.100.1')).toBe('64:ff9b:0:0::/64');
    expect(addressKey('1:2:3:4:5:6:198.51.100.1')).toBe('1:2:3:4::/64');
  });

  it('expiry must be a real date in the future', () => {
    const now = new Date('2026-12-17T00:00:00Z');
    expect(parseExpiry('2027-06-30', now)).toEqual(new Date('2027-06-30T00:00:00Z'));
    expect(() => parseExpiry('2026-01-01', now)).toThrow('future');
    expect(() => parseExpiry('soon', now)).toThrow();
  });

  it('--rps and --burst: both or neither, whole numbers from 1', () => {
    expect(parseRateLimit(undefined, undefined)).toBeUndefined();
    expect(parseRateLimit('5000', '10000')).toEqual({ perSecond: 5000, burst: 10000 });
    for (const [r, b] of [
      ['5000', undefined],
      [undefined, '1'],
      ['0', '1'],
      ['1.5', '2'],
      ['-1', '2'],
      ['1', 'x'],
    ])
      expect(() => parseRateLimit(r, b)).toThrow('--rps and --burst');
  });

  it('checks scopes and webhook URLs given on the command line', () => {
    expect(parseScopes('staff,customer,staff')).toEqual(['staff', 'customer']);
    expect(parseScopes('staff,ops')).toEqual(['staff', 'ops']);
    expect(() => parseScopes('admin')).toThrow();
    expect(checkWebhookUrl('https://samadhan.example.in/hooks/br')).toBe(
      'https://samadhan.example.in/hooks/br',
    );
    expect(checkWebhookUrl('http://127.0.0.1:9000/h')).toBe('http://127.0.0.1:9000/h');
    expect(() => checkWebhookUrl('http://samadhan.example.in/h')).toThrow();
    expect(() => checkWebhookUrl('https://u:p@samadhan.example.in/h')).toThrow();
  });
});

describe('KYC file links', () => {
  const links = new KycLinks('x'.repeat(64));

  it('round-trips and expires', () => {
    const t = links.sign(claims);
    expect(links.verify(t, 1_000)).toEqual(claims);
    expect(links.verify(t, claims.e + 1)).toBeNull();
  });

  it('refuses tampering and tokens signed with another key', () => {
    const t = links.sign(claims);
    const [p, s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, d: '0123456789abcdef0123456a' })).toString(
      'base64url',
    );
    expect(links.verify(`${forged}.${s}`, 1_000)).toBeNull();
    expect(links.verify(`${p}.${s}x`, 1_000)).toBeNull();
    expect(links.verify(`${p}.${s}.x`, 1_000)).toBeNull();
    expect(new KycLinks('y'.repeat(64)).verify(t, 1_000)).toBeNull();
  });
});

describe('ipAllowEnforced (CLI view of INTEGRATION_IP_ALLOW_ENFORCED)', () => {
  it('is off unless "true" or "1", like the API config', () => {
    expect(ipAllowEnforced(undefined)).toBe(false);
    expect(ipAllowEnforced('false')).toBe(false);
    expect(ipAllowEnforced('0')).toBe(false);
    expect(ipAllowEnforced('true')).toBe(true);
    expect(ipAllowEnforced('1')).toBe(true);
  });
});

describe('hideTopology', () => {
  const ctx = (scopes: ('customer' | 'staff' | 'reseller')[]) =>
    ({ integration: { scopes: new Set(scopes) } }) as unknown as Parameters<typeof hideTopology>[0];
  const item = { id: '1', nasIp: '198.18.0.1', nasName: 'POP-A', mac: null };

  it('drops nasIp and nasName for a customer-scope key, keeps them for staff', () => {
    expect(hideTopology(ctx(['customer']), item)).toEqual({ id: '1', mac: null });
    expect(hideTopology(ctx(['staff']), item)).toBe(item);
    expect(hideTopology(ctx(['customer', 'staff']), item)).toBe(item);
    expect(hideTopology(ctx(['reseller']), item)).toBe(item);
    expect(item).toHaveProperty('nasIp');
  });

  it('strips nested topology for customer keys: lastSession.nasIp, nas.ip, items[].nas.ip, a router view', () => {
    const snap = {
      lastSession: { nasIp: '198.18.0.1', mac: null },
      nas: { id: 'n', name: 'POP-A', ip: '198.18.0.1', popName: null },
      incident: { id: 'i', nas: { id: 'n', name: 'POP-A', ip: '198.18.0.1' } },
      rejects: [{ at: 't', nasIp: '198.18.0.1' }],
    };
    expect(hideTopology(ctx(['customer']), snap)).toEqual({
      lastSession: { mac: null },
      nas: { id: 'n', name: 'POP-A', popName: null },
      incident: { id: 'i', nas: { id: 'n', name: 'POP-A' } },
      rejects: [{ at: 't' }],
    });
    expect(hideTopology(ctx(['customer']), { items: [snap.incident], nextCursor: null })).toEqual({
      items: [{ id: 'i', nas: { id: 'n', name: 'POP-A' } }],
      nextCursor: null,
    });
    expect(hideTopology(ctx(['customer']), { id: 'n', ip: '198.18.0.1', name: 'POP-A' }, true)).toEqual({
      id: 'n',
      name: 'POP-A',
    });
    // ip outside a router object (e.g. a customer's framed address field names) is left alone.
    expect(hideTopology(ctx(['customer']), { ip: 'x' })).toEqual({ ip: 'x' });
    expect(hideTopology(ctx(['staff']), snap)).toBe(snap);
  });
});
