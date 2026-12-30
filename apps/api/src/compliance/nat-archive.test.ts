import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { NatArchive, parseNatLine, type NatRangeQuery } from './nat-archive.js';

const v7 =
  '2026-11-16T12:03:27.852267+05:30 203.0.113.9 firewall,info ISPNAT srcnat: in:<pppoe-ravi.p> out:ether1, ' +
  'connection-state:new src-mac 0c:aa:bb:cc:dd:ee, proto TCP (SYN), 100.64.50.10:51515->142.250.1.1:443, ' +
  'NAT (100.64.50.10:51515->203.0.113.9:40001)->142.250.1.1:443, len 60';
const v6udp =
  '2026-11-16T12:03:30+05:30 203.0.113.9 firewall,info ISPNAT srcnat: in:vlan20 out:ether1, src-mac 0c:aa:bb:cc:dd:01, ' +
  'proto UDP, 192.168.20.7:5353->8.8.8.8:53, NAT (192.168.20.7:5353->203.0.113.9:5353)->8.8.8.8:53, len 72';
const icmp =
  '2026-11-16T12:03:31+05:30 203.0.113.9 firewall,info ISPNAT srcnat: in:<pppoe-sita> out:ether1, src-mac 0c:aa:bb:cc:dd:02, ' +
  'proto ICMP (type 8, code 0), 100.64.50.11->1.1.1.1, NAT (100.64.50.11->203.0.113.9)->1.1.1.1, len 84';

/** 23:00 to 00:40 IST, so written on the 31st. */
const FLOW =
  '2026-12-30T23:00:00.123+05:30 203.0.113.9 ISPFLOW TCP NAT (100.64.0.5:51515->203.0.113.9:40001)->192.0.2.1:443 ' +
  'end 2026-12-31T00:40:00.456+05:30 bytes 12345';

describe('parseNatLine', () => {
  it('RouterOS 7 TCP via PPPoE: user, private and public ip:port, destination', () => {
    expect(parseNatLine(v7)).toMatchObject({
      router: '203.0.113.9',
      pppoeUser: 'ravi.p',
      proto: 'TCP',
      privateIp: '100.64.50.10',
      privatePort: 51515,
      publicIp: '203.0.113.9',
      publicPort: 40001,
      destIp: '142.250.1.1',
      destPort: 443,
    });
    expect(parseNatLine(v7)!.at.toISOString()).toBe('2026-11-16T06:33:27.852Z');
  });
  it('RouterOS 6 UDP on a VLAN (no PPPoE user) and ICMP without ports', () => {
    expect(parseNatLine(v6udp)).toMatchObject({
      pppoeUser: null,
      inInterface: 'vlan20',
      privateIp: '192.168.20.7',
      publicPort: 5353,
    });
    expect(parseNatLine(icmp)).toMatchObject({
      pppoeUser: 'sita',
      proto: 'ICMP',
      privatePort: null,
      publicIp: '203.0.113.9',
      publicPort: null,
    });
  });
  it('a connection record from Traffic Flow: start, end, bytes; ICMP without ports; one still in memory', () => {
    expect(parseNatLine(FLOW)).toEqual({
      at: new Date('2026-12-30T17:30:00.123Z'),
      end: new Date('2026-12-30T19:10:00.456Z'),
      open: false,
      bytes: 12345,
      router: '203.0.113.9',
      inInterface: '',
      pppoeUser: null,
      proto: 'TCP',
      privateIp: '100.64.0.5',
      privatePort: 51515,
      publicIp: '203.0.113.9',
      publicPort: 40001,
      destIp: '192.0.2.1',
      destPort: 443,
    });
    expect(
      parseNatLine(
        '2026-12-30T23:00:00.000+05:30 203.0.113.9 ISPFLOW ICMP NAT (100.64.0.5->203.0.113.9)->192.0.2.1 end 2026-12-30T23:00:01.000+05:30 bytes 84',
      ),
    ).toMatchObject({ proto: 'ICMP', privatePort: null, publicPort: null, destPort: null });
    expect(parseNatLine(`${FLOW} waiting`)).toMatchObject({ open: false, end: expect.any(Date) });
    expect(parseNatLine(`${FLOW} running`)).toMatchObject({ open: true, end: null });
  });
  it('an old line has no end and no bytes', () => {
    expect(parseNatLine(v7)).toMatchObject({ end: null, bytes: null, open: false });
  });
  it('ignores other lines', () => {
    expect(
      parseNatLine('2026-11-16T12:03:31+05:30 203.0.113.9 pppoe,info <pppoe-sita>: authenticated'),
    ).toBeNull();
  });
});

describe('NatArchive.lastReceived', () => {
  const root = mkdtempSync(join(tmpdir(), 'nat-last-'));
  const nat = new NatArchive(root);
  const file = (router: string, name: string, at: string) => {
    mkdirSync(join(root, router), { recursive: true });
    writeFileSync(join(root, router, name), 'x');
    utimesSync(join(root, router, name), new Date(at), new Date(at));
  };

  it('is the newest of the open file and the marker; sealed and fetched files do not count', async () => {
    file('203.0.113.9', '.last', '2026-11-15T10:00:00Z');
    file('203.0.113.9', '2026-11-15.log.gz', '2026-11-20T00:20:00Z');
    expect((await nat.lastReceived('203.0.113.9'))?.toISOString()).toBe('2026-11-15T10:00:00.000Z');
    file('203.0.113.9', '2026-11-21.log', '2026-11-21T08:00:00Z');
    expect((await nat.lastReceived('203.0.113.9'))?.toISOString()).toBe('2026-11-21T08:00:00.000Z');
  });
  it('is null for a router that never sent one, and for one marked as taken out', async () => {
    expect(await nat.lastReceived('198.51.100.4')).toBeNull();
    file('198.51.100.5', '.last', '1970-01-01T00:00:00Z');
    expect(await nat.lastReceived('198.51.100.5')).toBeNull();
  });
});

describe('NatArchive.search', () => {
  const root = mkdtempSync(join(tmpdir(), 'nat-'));
  mkdirSync(join(root, '203.0.113.9'));
  mkdirSync(join(root, '198.51.100.4'));
  writeFileSync(join(root, '203.0.113.9', '2026-11-16.log.gz'), gzipSync(`${v7}\n${v6udp}\n${icmp}\n`));
  writeFileSync(
    join(root, '198.51.100.4', '2026-11-16.log'),
    v7.replace(/203\.0\.113\.9/g, '198.51.100.4') + '\n',
  );
  const nat = new NatArchive(root);
  const at = new Date('2026-11-16T06:33:28Z');

  it('finds the connection by public IP and port within the window (gzip and live files)', async () => {
    const r = await nat.search({
      publicIp: '203.0.113.9',
      port: 40001,
      at,
      windowSecs: 60,
      routers: ['203.0.113.9'],
      limit: 50,
    });
    expect(r.hits.map((h) => h.pppoeUser)).toEqual(['ravi.p']);
    expect(r.filesScanned).toBe(1);
  });
  it('without a port returns every translation to that IP, nearest first; outside the window nothing', async () => {
    const r = await nat.search({
      publicIp: '203.0.113.9',
      at,
      windowSecs: 60,
      routers: ['203.0.113.9'],
      limit: 50,
    });
    expect(r.hits.map((h) => h.privateIp)).toEqual(['100.64.50.10', '192.168.20.7', '100.64.50.11']);
    const late = await nat.search({
      publicIp: '203.0.113.9',
      at: new Date('2026-11-16T08:00:00Z'),
      windowSecs: 60,
      routers: ['203.0.113.9'],
      limit: 50,
    });
    expect(late.hits).toEqual([]);
  });
  it("only scans the caller's routers", async () => {
    const r = await nat.search({
      publicIp: '198.51.100.4',
      port: 40001,
      at,
      windowSecs: 60,
      routers: ['203.0.113.9'],
      limit: 50,
    });
    expect(r.hits).toEqual([]);
    expect(r.filesScanned).toBe(1);
  });
});

describe('NatArchive.range with connection records', () => {
  const root = mkdtempSync(join(tmpdir(), 'flow-'));
  const R = '203.0.113.9';
  mkdirSync(join(root, R));
  const later = FLOW.replaceAll('2026-12-31T00:40', '2026-12-31T23:20'); // 24 h 20 min, written on the 1st
  writeFileSync(
    join(root, R, '2027-01-01.flow.log.gz'),
    gzipSync(`${later.replaceAll(':40001', ':40009')}\n`),
  );
  writeFileSync(join(root, R, '2026-12-31.flow.log'), `${FLOW}\n`);
  writeFileSync(join(root, R, '2026-12-30.log'), `${v7.replace('2026-11-16T12:03', '2026-12-30T23:10')}\n`);
  writeFileSync(
    join(root, R, '.open'),
    `# {"lost": 0}\n${FLOW} waiting\n${FLOW.replaceAll(':40001', ':40002')} running\n`,
  );
  const nat = new NatArchive(root);
  const ports = async (from: string, to: string, q: Partial<NatRangeQuery> = {}) =>
    (
      await nat.range({
        from: new Date(from),
        to: new Date(to),
        routers: [R],
        pick: (e) => e,
        limit: 50,
        ...q,
      })
    ).events
      .map((e) => e.publicPort)
      .sort();

  it('finds every connection that was running at that moment, whichever day it was written; none twice', async () => {
    expect(await ports('2026-12-30T23:30:00+05:30', '2026-12-30T23:30:00+05:30')).toEqual([
      40001, 40002, 40009,
    ]);
    // Ended 00:40: gone at 00:41. The open one runs on.
    expect(await ports('2026-12-31T00:41:00+05:30', '2026-12-31T00:41:00+05:30')).toEqual([40002, 40009]);
    expect(await ports('2026-12-30T22:59:59+05:30', '2026-12-30T23:00:00+05:30')).toEqual([]);
  });
  it('stops at the limit while reading the connections still in memory', async () => {
    const at = new Date('2026-12-30T23:30:00+05:30');
    const r = await nat.range({ from: at, to: at, routers: [R], pick: (e) => e, limit: 1 });
    expect(r).toMatchObject({ truncated: true, filesScanned: 0 });
    expect(r.events).toHaveLength(1);
  });
  it('an old line counts at its own time only', async () => {
    expect(await ports('2026-12-30T23:10:27+05:30', '2026-12-30T23:10:28+05:30')).toEqual([
      40001, 40001, 40002, 40009,
    ]);
  });
});
