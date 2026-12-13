import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RouterOsConnection, RouterOsError, type RouterOsTarget } from './client.js';
import { candidates, diagnose, loginHelp, probe, stepOf, type Attempt } from './probe.js';

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

const fail = (port: number, tls: boolean, kind: Attempt['kind']): Attempt => ({
  port,
  tls,
  kind,
  message: kind,
});

describe('API transport probe', () => {
  it('encrypted first; a TLS preference never gets plain candidates (F4)', () => {
    expect(candidates()).toEqual([{ port: 8729, tls: true }]);
    expect(candidates({ port: 8729, tls: true })).toEqual([{ port: 8729, tls: true }]);
    expect(candidates({ port: 2726, tls: true })).toEqual([
      { port: 2726, tls: true },
      { port: 8729, tls: true },
    ]);
    // Plain only when the admin allowed it, and still after TLS.
    expect(candidates({ port: 8728, tls: false })).toEqual([
      { port: 8729, tls: true },
      { port: 8728, tls: false },
    ]);
    expect(candidates({ port: 2726, tls: false })).toEqual([
      { port: 2726, tls: true },
      { port: 8729, tls: true },
      { port: 2726, tls: false },
      { port: 8728, tls: false },
    ]);
  });

  it('picks the first transport (in priority order) that logs in and closes the rest', async () => {
    const closed: number[] = [];
    const open = async (t: RouterOsTarget) => {
      if (t.port === 8728) throw new RouterOsError('portClosed', 'closed');
      return { close: () => closed.push(t.port) } as unknown as RouterOsConnection;
    };
    const r = await probe(
      '10.0.0.1',
      'u',
      'p',
      [
        { port: 8728, tls: false },
        { port: 8729, tls: true },
        { port: 2726, tls: false },
      ],
      open,
    );
    expect(r.ok).toMatchObject({ port: 8729, tls: true });
    expect(closed).toEqual([2726]);
    expect(r.attempts.map((a) => a.kind)).toEqual(['portClosed', 'ok', 'ok']);
  });

  it('names the checklist step: login beats allow-list beats service beats firewall', () => {
    const ips = ['43.227.186.101'];
    expect(diagnose([fail(8728, false, 'login'), fail(8729, true, 'offline')], ips)).toMatchObject({
      step: 'login',
      kind: 'login',
    });
    const a = diagnose([fail(8728, false, 'refused'), fail(8729, true, 'portClosed')], ips);
    expect(a.step).toBe('allowList');
    expect(a.message).toContain('43.227.186.101/32');
    expect(a.message).toContain('IP → Services → api');
    expect(diagnose([fail(8728, false, 'portClosed'), fail(8729, true, 'tls')]).message).toContain(
      'no usable certificate',
    );
    expect(diagnose([fail(8728, false, 'portClosed'), fail(8729, true, 'portClosed')]).step).toBe('service');
    const f = diagnose([fail(8728, false, 'offline'), fail(8729, true, 'offline')], ips);
    expect(f.step).toBe('firewall');
    expect(f.message).toContain('input chain');
    expect(stepOf('trap')).toBeNull();
  });

  it('F4: a refused login lists every cause RouterOS hides behind one answer, with the panel’s IPs, claiming none', () => {
    const d = diagnose([fail(2726, false, 'login')], ['43.227.186.101', '151.158.118.179'], 'noc-api');
    expect(d.step).toBe('login');
    for (const s of [
      'user "noc-api"',
      'user name and password',
      'api and read policies',
      'Allowed Address',
      '43.227.186.101/32, 151.158.118.179/32',
      'same answer',
    ])
      expect(d.message).toContain(s);
    expect(d.message).not.toMatch(/because|the cause is/i);
  });

  it('R1: TCP accepted but the TLS handshake never finishes → timeout on the service, not "firewall drops"', async () => {
    const socks: net.Socket[] = [];
    const server = net.createServer((s) => socks.push(s)); // accepts, never answers the ClientHello
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => {
      socks.forEach((s) => s.destroy());
      server.close();
    });
    const port = (server.address() as net.AddressInfo).port;
    const r = await probe('127.0.0.1', 'u', 'p', [{ port, tls: true }]);
    expect(r.attempts[0]).toMatchObject({ kind: 'timeout' });
    expect(r.attempts[0]!.message).toContain('TLS handshake');
    const d = diagnose(r.attempts, ['203.0.113.9']);
    expect(d).toMatchObject({ step: 'service', kind: 'timeout' });
    expect(d.message).not.toContain('firewall drops');
  }, 15_000);

  it('a timeout (router reached, too slow) is named before closed ports and never blamed on the firewall', () => {
    const d = diagnose([fail(8729, true, 'timeout'), fail(8728, false, 'portClosed')]);
    expect(d).toMatchObject({ step: 'service', kind: 'timeout' });
    expect(d.message).toContain('port 8729');
    expect(d.message).not.toContain('firewall drops');
    // A lone offline attempt still points at the firewall / address.
    expect(diagnose([fail(8729, true, 'offline')]).step).toBe('firewall');
  });

  it('real sockets: closed port → portClosed; plain port spoken to with TLS → not ok', async () => {
    const server = net.createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => server.close());
    const open = (server.address() as net.AddressInfo).port;
    const probeServer = net.createServer();
    await new Promise<void>((r) => probeServer.listen(0, '127.0.0.1', r));
    const free = (probeServer.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probeServer.close(() => r()));
    const r = await probe('127.0.0.1', 'u', 'p', [
      { port: free, tls: false },
      { port: open, tls: true },
    ]);
    expect(r.ok).toBeNull();
    expect(r.attempts[0]!.kind).toBe('portClosed');
    expect(['refused', 'tls']).toContain(r.attempts[1]!.kind);
  });
});

describe('login refused', () => {
  it('also names the login throttle (RouterOS 7 refuses a right password after too many recent logins)', () => {
    expect(loginHelp(['192.0.2.10'])).toContain(
      'The router also refuses a right password after too many recent logins: if all of this is right, wait a minute and try again.',
    );
    expect(
      diagnose([{ port: 8729, tls: true, kind: 'login', message: 'x' }], ['192.0.2.10'], 'eng').message,
    ).toMatch(/too many recent logins: if all of this is right, wait a minute/);
  });
});
