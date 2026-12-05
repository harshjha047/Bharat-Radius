import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RouterOsConnection, RouterOsError, type RouterOsTarget } from './client.js';
import { candidates, diagnose, probe, stepOf, type Attempt } from './probe.js';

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
