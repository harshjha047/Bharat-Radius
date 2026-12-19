import net from 'node:net';
import { SentenceReader, encodeSentence } from '../src/network/routeros/client.js';

/** RouterOS API stand-in for integration tests (password "secret" unless given; /radius comments for setup marks). */
export function fakeRouterOs(
  opts: {
    password?: string;
    radiusComments?: string[];
    host?: string;
    /** /ppp aaa as the router prints it (default: what the setup sets). */
    pppAaa?: Record<string, string>;
    /** /radius incoming accept (default true). */
    coaAccept?: boolean;
    /** Other /radius rows (default: none). */
    radiusRows?: Record<string, string>[];
    /** /ip firewall filter comments (default: none). */
    firewallComments?: string[];
    /** /ip route rows for 0.0.0.0/0 (default: one active RouterOS 7 route out of sfp-sfpplus1). */
    routes?: Record<string, string>[];
    /** /ppp active sessions (name, caller-id); `?name=` filters them. Default: none (count-only answers 7). */
    pppActive?: Record<string, string>[];
  } = {},
) {
  const password = opts.password ?? 'secret';
  let rows = opts.radiusRows ?? [];
  let active = opts.pppActive ?? [];
  let ppp = opts.pppAaa ?? { 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' };
  const calls: string[][] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    const reader = new SentenceReader();
    const send = (w: string[]) => sock.write(encodeSentence(w));
    sock.on('data', (d) => {
      for (const s of reader.push(d)) {
        const tag = s.find((w) => w.startsWith('.tag='));
        // Not API words (e.g. a TLS ClientHello from the api-ssl probe): drop the connection like RouterOS does.
        if (!tag) {
          sock.destroy();
          return;
        }
        calls.push(s);
        const arg = (k: string) => s.find((w) => w.startsWith(`=${k}=`))?.slice(k.length + 2);
        switch (s[0]) {
          case '/login':
            send(
              arg('password') === password
                ? ['!done', tag]
                : ['!trap', '=message=invalid user name or password', tag],
            );
            break;
          case '/system/resource/print':
            send([
              '!re',
              '=version=6.49.20 (long-term)',
              '=board-name=RB4011iGS+',
              '=uptime=3d4h',
              '=cpu-load=7',
              '=free-memory=256',
              '=total-memory=1024',
              tag,
            ]);
            send(['!done', tag]);
            break;
          case '/system/identity/print':
            send(['!re', '=name=POP-Live', tag]);
            send(['!done', tag]);
            break;
          case '/interface/print':
            for (const n of ['ether1', 'sfp-sfpplus1', '<pppoe-live1>'])
              send(['!re', `=name=${n}`, '=type=ether', '=running=true', '=disabled=false', tag]);
            send(['!done', tag]);
            break;
          case '/interface/monitor-traffic':
            for (const n of arg('interface')!.split(','))
              send(['!re', `=name=${n}`, '=rx-bits-per-second=5000000', '=tx-bits-per-second=20000000', tag]);
            send(['!done', tag]);
            break;
          case '/ping':
            send(['!re', '=seq=0', '=time=10ms', '=sent=1', '=received=1', tag]);
            send(['!re', '=seq=1', '=time=12ms500us', '=sent=2', '=received=2', tag]);
            send([
              '!re',
              '=seq=2',
              '=sent=3',
              '=received=2',
              '=packet-loss=33',
              '=min-rtt=10ms',
              '=avg-rtt=11ms250us',
              '=max-rtt=12ms500us',
              tag,
            ]);
            send(['!done', tag]);
            break;
          case '/radius/print':
            for (const c of opts.radiusComments ?? [])
              send(['!re', '=address=198.51.100.5', `=comment=${c}`, '=service=ppp', '=disabled=false', tag]);
            for (const r of rows) send(['!re', ...Object.entries(r).map(([k, v]) => `=${k}=${v}`), tag]);
            send(['!done', tag]);
            break;
          case '/ppp/aaa/print':
            send(['!re', ...Object.entries(ppp).map(([k, v]) => `=${k}=${v}`), tag]);
            send(['!done', tag]);
            break;
          case '/radius/incoming/print':
            send(['!re', `=accept=${opts.coaAccept === false ? 'false' : 'true'}`, '=port=3799', tag]);
            send(['!done', tag]);
            break;
          case '/ip/firewall/filter/print':
            for (const c of opts.firewallComments ?? []) send(['!re', `=comment=${c}`, tag]);
            send(['!done', tag]);
            break;
          case '/ip/route/print':
            for (const r of opts.routes ?? [
              {
                'dst-address': '0.0.0.0/0',
                gateway: '203.0.113.1',
                'immediate-gw': '203.0.113.1%sfp-sfpplus1',
                active: 'true',
                distance: '1',
              },
            ])
              send(['!re', ...Object.entries(r).map(([k, v]) => `=${k}=${v}`), tag]);
            send(['!done', tag]);
            break;
          case '/ppp/active/print': {
            if (s.includes('=count-only=')) {
              send(['!done', '=ret=7', tag]);
              break;
            }
            const name = s.find((w) => w.startsWith('?name='))?.slice(6);
            for (const r of active.filter((x) => name === undefined || x.name === name))
              send(['!re', ...Object.entries(r).map(([k, v]) => `=${k}=${v}`), tag]);
            send(['!done', tag]);
            break;
          }
          default:
            send(['!trap', '=message=no such command', tag]);
        }
      }
    });
  });
  return new Promise<{
    port: number;
    calls: string[][];
    setPppAaa: (v: Record<string, string>) => void;
    setRadiusRows: (v: Record<string, string>[]) => void;
    setPppActive: (v: Record<string, string>[]) => void;
    close: () => Promise<void>;
  }>((resolve) =>
    server.listen(0, opts.host ?? '127.0.0.1', () =>
      resolve({
        port: (server.address() as net.AddressInfo).port,
        calls,
        setPppAaa: (v) => {
          ppp = v;
        },
        setRadiusRows: (v) => {
          rows = v;
        },
        setPppActive: (v) => {
          active = v;
        },
        // The panel keeps API sessions open (pooled): drop them, else close() waits for them.
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      }),
    ),
  );
}
