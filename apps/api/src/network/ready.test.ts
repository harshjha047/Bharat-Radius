import { describe, expect, it } from 'vitest';
import { readyCheck, type ReadyReads } from './ready.js';

const OURS = '198.51.100.5';
const OTHER = '203.0.113.9';
const want = { radiusIp: OURS, authPort: 1812, acctPort: 1813, coaPort: 3799, interimMax: 300 };
const entry = (address: string, service: string, more: Record<string, string> = {}) => ({
  address,
  service,
  'authentication-port': '1812',
  'accounting-port': '1813',
  disabled: 'false',
  ...more,
});
/** A ready router as the API prints it: PPPoE, a Hotspot on profile hsp and dhcp1 through us; hs2 and dhcp2 are not. */
const good = (o: Partial<ReadyReads> = {}): ReadyReads => ({
  radius: [entry(OURS, 'ppp,hotspot,dhcp')],
  pppAaa: [{ 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' }],
  incoming: [{ accept: 'true', port: '3799' }],
  pppoe: [{ 'service-name': 'home', interface: 'ether2', 'default-profile': 'pppoe', disabled: 'false' }],
  pppProfiles: [{ name: 'default' }, { name: 'pppoe', 'local-address': '10.0.0.1' }],
  hotspots: [
    { name: 'hs1', profile: 'hsp', disabled: 'false' },
    { name: 'hs2', profile: 'other', disabled: 'false' },
  ],
  hotspotProfiles: [
    { name: 'hsp', 'use-radius': 'true', 'radius-accounting': 'true' },
    { name: 'other', 'use-radius': 'false' },
  ],
  addresses: [],
  dhcp: [
    { name: 'dhcp1', 'use-radius': 'yes', disabled: 'false' },
    { name: 'dhcp2', 'use-radius': 'no', disabled: 'false' },
  ],
  ...o,
});
const none = { ppp: false, hotspotProfiles: [], dhcpServers: [] };
const before = { ppp: true, hotspotProfiles: ['hsp'], dhcpServers: ['dhcp1'] };
const check = (o: Partial<ReadyReads> = {}, expected = before) => readyCheck(good(o), want, expected);

describe('ready: what Operational needs on the router', () => {
  it('ready when our server is first, every connected service reads back and PPPoE can serve', () => {
    expect(check()).toEqual({ ok: true, reason: '', otherFirst: false, services: before });
    // Not connected to us and never was: not a problem.
    expect(check({}, none)).toMatchObject({ ok: true, services: before });
  });

  it.each([
    ['ppp', 'PPPoE'],
    ['hotspot', 'Hotspot'],
    ['ppp,dhcp', 'PPPoE and DHCP'],
  ])('another server first for %s: said, with its address', (service, label) => {
    const r = check({ radius: [entry(OTHER, service), entry(OURS, 'ppp,hotspot,dhcp')] });
    expect(r).toMatchObject({ ok: false, otherFirst: true });
    expect(r.reason).toBe(`Another RADIUS server (${OTHER}) is before ours for ${label}.`);
  });

  it('another server counts only when enabled, before ours and for a connected service', () => {
    const ours = entry(OURS, 'ppp,hotspot,dhcp');
    expect(check({ radius: [ours, entry(OTHER, 'ppp')] }).ok).toBe(true);
    expect(check({ radius: [entry(OTHER, 'ppp', { disabled: 'true' }), ours] }).ok).toBe(true);
    expect(check({ radius: [entry(OTHER, 'login,wireless'), ours] }).ok).toBe(true);
    // No Hotspot uses us: another server may serve it.
    const r = check(
      { radius: [entry(OTHER, 'hotspot'), entry(OURS, 'ppp')], hotspotProfiles: [{ name: 'hsp' }] },
      none,
    );
    expect(r).toMatchObject({ ok: true, services: { hotspotProfiles: [] } });
  });

  it.each<[string, Partial<ReadyReads>, RegExp]>([
    ['the RADIUS entry', { radius: [] }, /No RADIUS entry/],
    [
      'PPP AAA',
      { pppAaa: [{ 'use-radius': 'false', accounting: 'true', 'interim-update': '5m' }] },
      /PPP AAA/,
    ],
    [
      'the Hotspot switch',
      { hotspotProfiles: [{ name: 'hsp', 'use-radius': 'false' }] },
      /Hotspot profile hsp/,
    ],
    [
      'Hotspot accounting',
      { hotspotProfiles: [{ name: 'hsp', 'use-radius': 'true', 'radius-accounting': 'false' }] },
      /Hotspot profile hsp/,
    ],
    ['the Hotspot itself', { hotspots: [] }, /Hotspot profile hsp/],
    ['a disabled Hotspot', { hotspots: [{ name: 'hs1', profile: 'hsp', disabled: 'true' }] }, /profile hsp/],
    ['the entry’s Hotspot service', { radius: [entry(OURS, 'ppp,dhcp')] }, /Hotspot profile hsp/],
    ['the entry’s PPP service', { radius: [entry(OURS, 'hotspot,dhcp')] }, /does not serve PPPoE/],
    ['the DHCP switch', { dhcp: [{ name: 'dhcp1', 'use-radius': 'no' }] }, /DHCP server dhcp1/],
    // v7's use-radius=accounting gives no addresses from RADIUS.
    ['DHCP accounting only', { dhcp: [{ name: 'dhcp1', 'use-radius': 'accounting' }] }, /DHCP server dhcp1/],
    ['the PPPoE server', { pppoe: [] }, /no PPPoE server/],
    [
      'an enabled PPPoE server',
      { pppoe: [{ 'default-profile': 'pppoe', disabled: 'true' }] },
      /no PPPoE server/,
    ],
    ['the local address', { pppProfiles: [{ name: 'pppoe' }] }, /home.*profile pppoe.*no local address/],
    // Unreadable is never counted as fine.
    ['reading Hotspots', { hotspotProfiles: null }, /could not read/i],
    ['reading PPPoE', { pppoe: null }, /could not read/i],
  ])('lost %s: not ready, and the reason names it', (_, reads, reason) => {
    const r = check(reads);
    expect(r).toMatchObject({ ok: false, otherFirst: false });
    expect(r.reason).toMatch(reason);
    // Still expected at the next check, so it stays "not ready" until it is back.
    expect(r.services).toEqual(before);
  });

  const hotspotOnly = { ppp: false, hotspotProfiles: ['hsp'], dhcpServers: [] };
  it('PPPoE is needed when a server is on or was on before, or when nothing else is connected', () => {
    // Our entry always serves ppp after "Add router"; the router has no PPPoE server.
    const now = { pppoe: [], dhcp: [] };
    expect(check(now, hotspotOnly)).toMatchObject({ ok: true, services: hotspotOnly });
    // Another server for PPPoE does not matter there either.
    const radius = [entry(OTHER, 'ppp'), entry(OURS, 'ppp,hotspot')];
    expect(check({ ...now, radius }, hotspotOnly).ok).toBe(true);
    expect(check(now, { ...hotspotOnly, ppp: true }).reason).toMatch(/no PPPoE server/);
    // Nothing connected: needed, but not remembered as a service the router had.
    const bare = check({ ...now, hotspots: [] }, none);
    expect(bare).toMatchObject({ ok: false, services: none });
    expect(bare.reason).toMatch(/no PPPoE server/);
    // One that is on is checked, and expected from then on.
    expect(check({ pppProfiles: [{ name: 'pppoe' }] }, hotspotOnly).reason).toMatch(/no local address/);
    expect(check({ dhcp: [] }, hotspotOnly).services.ppp).toBe(true);
    // Unreadable is never counted as fine.
    expect(check({ ...now, pppoe: null }, hotspotOnly).reason).toMatch(/could not read/);
  });

  it('a Hotspot-only router (our entry does not serve PPP) needs no PPPoE server', () => {
    const r = check(
      { radius: [entry(OURS, 'hotspot')], pppAaa: null, pppoe: [], pppProfiles: null, dhcp: null },
      { ppp: false, hotspotProfiles: ['hsp'], dhcpServers: [] },
    );
    expect(r).toMatchObject({ ok: true });
  });
});
