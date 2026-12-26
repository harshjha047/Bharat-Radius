import { describe, expect, it } from 'vitest';
import { MemRouter } from '../../../test/mem-routeros.js';
import { connectServices, readServices } from './services.js';

// Synthetic values only.
const RADIUS = '198.51.100.7';
const USER = 'isp-radius-api';

function router(o: { version?: string; policy?: string } = {}) {
  const r = new MemRouter({ version: o.version });
  r.add('/user/group', { name: USER, policy: o.policy ?? 'api,read,write,test' });
  r.user(USER, 'fake', USER);
  r.add('/radius', { address: RADIUS, service: 'ppp', secret: 's', comment: 'isp-radius primary a=a1' });
  r.add('/ip/hotspot/profile', { name: 'hsp', 'use-radius': 'false' });
  r.add('/ip/hotspot/profile', { name: 'other', 'use-radius': 'false' });
  r.add('/ip/hotspot/profile', { name: 'unused', 'use-radius': 'false' });
  r.add('/ip/hotspot', { name: 'hs1', interface: 'ether3', profile: 'hsp' });
  r.add('/ip/hotspot', { name: 'hs2', interface: 'vlan20', profile: 'hsp' });
  r.add('/ip/hotspot', { name: 'hs3', interface: 'ether4', profile: 'other' });
  r.add('/ip/dhcp-server', { name: 'dhcp1', interface: 'ether3', 'use-radius': 'no' });
  r.add('/ip/dhcp-server', { name: 'dhcp2', interface: 'ether4', 'use-radius': 'no' });
  return r;
}
const run = (r: MemRouter) => (w: string[]) => r.as(USER).run(w);
const writes = (r: MemRouter) => r.calls.filter((c) => !c.words[0]!.endsWith('/print')).map((c) => c.words);

describe('Hotspots and DHCP servers of a router', () => {
  it('lists them read-only: one entry per profile in use, with every Hotspot on it; not connected yet', async () => {
    const r = router();
    expect(await readServices(run(r), RADIUS, USER)).toEqual({
      hotspots: [
        {
          profile: 'hsp',
          servers: [
            { name: 'hs1', interface: 'ether3' },
            { name: 'hs2', interface: 'vlan20' },
          ],
          radius: false,
        },
        { profile: 'other', servers: [{ name: 'hs3', interface: 'ether4' }], radius: false },
      ],
      dhcpServers: [
        { name: 'dhcp1', interface: 'ether3', radius: false },
        { name: 'dhcp2', interface: 'ether4', radius: false },
      ],
      canWrite: true,
    });
    expect(writes(r)).toEqual([]);
    // never asks for the RADIUS secret
    expect(r.calls.find((c) => c.words[0] === '/radius/print')!.words.join()).not.toMatch(/secret/);
    expect(await readServices(run(router({ policy: 'api,read,test' })), RADIUS, USER)).toMatchObject({
      canWrite: false,
    });
  });

  it.each(['6.49.23 (long-term)', '7.24.7 (stable)'])(
    'RouterOS %s: a tick connects that one; the others stay as they are',
    async (version) => {
      const r = router({ version });
      await connectServices(run(r), RADIUS, { hotspotProfiles: ['hsp'], dhcpServers: ['dhcp1'] });
      expect(r.t('/radius')[0]!.service).toBe('ppp,hotspot,dhcp');
      expect(r.t('/ip/hotspot/profile').map((p) => p['use-radius'])).toEqual(['true', 'false', 'false']);
      expect(r.t('/ip/hotspot/profile')[0]).toMatchObject({
        'radius-accounting': 'true',
        'radius-interim-update': '5m',
      });
      expect(r.t('/ip/dhcp-server').map((d) => d['use-radius'])).toEqual(['true', 'no']);
      const s = await readServices(run(r), RADIUS, USER);
      expect(s.hotspots.map((h) => h.radius)).toEqual([true, false]);
      expect(s.dhcpServers.map((d) => d.radius)).toEqual([true, false]);
      // Again: the RADIUS entry already serves both and is left alone.
      r.calls.length = 0;
      await connectServices(run(r), RADIUS, { hotspotProfiles: ['hsp'], dhcpServers: [] });
      expect(writes(r).map((w) => w[0])).toEqual(['/ip/hotspot/profile/set']);
    },
  );

  it('nothing ticked, an unknown name, or no usable RADIUS entry: no write at all', async () => {
    const r = router();
    await connectServices(run(r), RADIUS, { hotspotProfiles: [], dhcpServers: [] });
    await expect(
      connectServices(run(r), RADIUS, { hotspotProfiles: ['hsp', 'gone'], dhcpServers: [] }),
    ).rejects.toThrow(/gone/);
    // An operator's own entry for this server is never changed.
    Object.assign(r.t('/radius')[0]!, { comment: 'noc' });
    await expect(
      connectServices(run(r), RADIUS, { hotspotProfiles: ['hsp'], dhcpServers: [] }),
    ).rejects.toThrow(/add hotspot to its service/i);
    r.t('/radius').length = 0;
    await expect(
      connectServices(run(r), RADIUS, { hotspotProfiles: [], dhcpServers: ['dhcp1'] }),
    ).rejects.toThrow(/set up/i);
    expect(writes(r)).toEqual([]);
  });

  it('a v7 DHCP server set to accounting only is not connected', async () => {
    const r = router({ version: '7.24.7 (stable)' });
    r.t('/radius')[0]!.service = 'ppp,dhcp';
    r.t('/ip/dhcp-server')[0]!['use-radius'] = 'accounting';
    expect((await readServices(run(r), RADIUS, USER)).dhcpServers[0]!.radius).toBe(false);
  });

  it('the operator’s own entry that already serves Hotspot is enough', async () => {
    const r = router();
    Object.assign(r.t('/radius')[0]!, { comment: 'noc', service: 'ppp,hotspot' });
    await connectServices(run(r), RADIUS, { hotspotProfiles: ['hsp'], dhcpServers: [] });
    expect(writes(r).map((w) => w[0])).toEqual(['/ip/hotspot/profile/set']);
  });

  it('a value the router did not keep is an error, never "connected"', async () => {
    const r = router();
    const conn = (w: string[]) =>
      w[0] === '/ip/hotspot/profile/set' ? Promise.resolve({ re: [], done: {} }) : run(r)(w);
    await expect(
      connectServices(conn, RADIUS, { hotspotProfiles: ['hsp'], dhcpServers: [] }),
    ).rejects.toThrow(/did not keep.*hsp/i);
  });
});
