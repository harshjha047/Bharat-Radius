import net from 'node:net';
import tls from 'node:tls';
import {
  RouterOsError,
  SentenceReader,
  encodeSentence,
  type RouterOsReply,
} from '../src/network/routeros/client.js';

type Row = Record<string, string>;

/** Menus with one settings row (print/set without .id). */
const SINGLE = new Set(['/ppp/aaa', '/radius/incoming', '/system/resource', '/system/identity', '/ip/dns']);
/** Writes here also need the policy right (users and groups). */
const POLICY = new Set(['/user', '/user/group']);

/**
 * Stateful RouterOS stand-in for the API-push tests: menus as tables with .id, ?k=v queries, .proplist, add/set/
 * remove/move, per-user group policies ("not enough permissions" like RouterOS). Only what the panel uses.
 */
export class MemRouter {
  readonly tables = new Map<string, Row[]>();
  /** Every command sent, by user (login words are not recorded: they carry the password). */
  readonly calls: { user: string; words: string[] }[] = [];
  /** Every API login attempt on a served socket, by user name (RouterOS 7 throttles rapid logins). */
  readonly logins: string[] = [];
  /** Tests: refuse a command with this trap text (null = run it). */
  trapOn: ((words: string[], user: string) => string | null) | null = null;
  /** Names this router's DNS knows: an address-list entry by name brings its address as a dynamic entry. */
  readonly dns: Record<string, string> = {};
  private next = 1;

  constructor(opts: { version?: string | undefined; identity?: string | undefined } = {}) {
    this.tables.set('/system/resource', [{ version: opts.version ?? '6.49.20 (long-term)' }]);
    this.tables.set('/system/identity', [{ name: opts.identity ?? 'lab-chr' }]);
    this.tables.set('/ppp/aaa', [{ 'use-radius': 'false', accounting: 'false', 'interim-update': '0s' }]);
    this.tables.set('/radius/incoming', [{ accept: 'false', port: '3799' }]);
    this.tables.set('/user/group', []);
    this.tables.set('/user', []);
    this.tables.set('/radius', []);
    this.tables.set('/ip/firewall/filter', []);
    this.tables.set('/ip/address', []);
    this.tables.set('/ip/hotspot', []);
    this.tables.set('/ip/hotspot/profile', []);
    this.tables.set('/ip/hotspot/user/profile', []);
    this.tables.set('/ip/dhcp-server', []);
    this.tables.set('/ip/pool', []);
    this.tables.set('/ip/firewall/nat', []);
    this.tables.set('/ip/firewall/address-list', []);
    for (const m of ['/interface', '/interface/bridge/port', '/interface/vlan', '/interface/pppoe-client'])
      this.tables.set(m, []);
    this.tables.set('/ip/route', []);
    this.tables.set('/ip/dhcp-client', []);
    this.tables.set('/ip/dhcp-server/network', []);
    this.tables.set('/ip/dns', [{ servers: '192.0.2.53', 'allow-remote-requests': 'false' }]);
    // PPPoE as an operator has it before "Add router".
    this.tables.set('/interface/pppoe-server/server', []);
    this.add('/interface/pppoe-server/server', {
      'service-name': 'home',
      interface: 'ether2',
      'default-profile': 'default',
      disabled: 'false',
    });
    this.tables.set('/ppp/profile', []);
    this.add('/ppp/profile', { name: 'default', 'local-address': '100.64.0.1' });
    this.add('/user/group', {
      name: 'full',
      policy: 'local,telnet,ssh,read,write,policy,test,api,sensitive',
    });
    this.add('/user/group', { name: 'read', policy: 'local,read,test,api,!write,!policy' });
  }

  t(menu: string): Row[] {
    return this.tables.get(menu)!;
  }

  add(menu: string, row: Row): string {
    const id = `*${(this.next++).toString(16).toUpperCase()}`;
    this.t(menu).push({ '.id': id, ...row });
    return id;
  }

  /** A login user (stored like RouterOS: name, group, password, address, comment). */
  user(name: string, password: string, group = 'full', extra: Row = {}): void {
    this.add('/user', { name, group, password, ...extra });
  }

  login(name: string, password: string): void {
    const u = this.t('/user').find((r) => r.name === name);
    if (!u || u.password !== password)
      throw new RouterOsError('login', `The router refused the API login for user "${name}"`);
  }

  /** The connection a logged-in user gets. */
  as(name: string) {
    return {
      run: (words: string[]) => this.exec(name, words),
      close: () => {},
    };
  }

  private rights(name: string): Set<string> {
    const u = this.t('/user').find((r) => r.name === name);
    const g = this.t('/user/group').find((r) => r.name === u?.group);
    return new Set((g?.policy ?? '').split(',').filter((x) => x && !x.startsWith('!')));
  }

  exec(name: string, words: string[]): Promise<RouterOsReply> {
    this.calls.push({ user: name, words });
    try {
      return Promise.resolve(this.apply(name, words));
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }

  private apply(name: string, words: string[]): RouterOsReply {
    const trap = (m: string) => new RouterOsError('trap', m);
    const forced = this.trapOn?.(words, name);
    if (forced) throw trap(forced);
    const cmd = words[0]!;
    const i = cmd.lastIndexOf('/');
    const menu = cmd.slice(0, i);
    const verb = cmd.slice(i + 1);
    const rows = this.tables.get(menu);
    if (!rows) throw trap('no such command prefix');
    const args: Row = {};
    const query: Row = {};
    for (const w of words.slice(1)) {
      if (w.startsWith('=')) {
        const j = w.indexOf('=', 1);
        args[w.slice(1, j)] = w.slice(j + 1);
      } else if (w.startsWith('?')) {
        const j = w.indexOf('=');
        query[w.slice(1, j)] = w.slice(j + 1);
      }
    }
    const has = this.rights(name);
    const need = verb === 'print' ? ['read'] : POLICY.has(menu) ? ['write', 'policy'] : ['write'];
    if (!need.every((r) => has.has(r))) throw trap('not enough permissions (9)');
    const byId = (id: string | undefined) => {
      const r = rows.find((x) => x['.id'] === id);
      if (!r) throw trap('no such item');
      return r;
    };
    const { '.id': id, '.proplist': proplist, numbers, destination, ...given } = args;
    // RouterOS stores yes/no and prints true/false.
    const fields = Object.fromEntries(
      Object.entries(given).map(([k, v]) => [k, v === 'yes' ? 'true' : v === 'no' ? 'false' : v]),
    );
    // RouterOS merges a group's policy: a right goes away only with "!right" (lab, 6.49 and 7).
    if (menu === '/user/group' && fields.policy !== undefined) {
      const had = verb === 'set' ? (byId(id).policy ?? '') : '';
      const set = new Set(had.split(',').filter((x) => x && !x.startsWith('!')));
      for (const x of fields.policy.split(',')) {
        if (x.startsWith('!')) set.delete(x.slice(1));
        else set.add(x);
      }
      fields.policy = [...set].join(',');
    }
    switch (verb) {
      case 'print': {
        const keep = proplist?.split(',');
        const re = rows
          .filter((r) => Object.entries(query).every(([k, v]) => (r[k] ?? '') === v))
          .map((r) =>
            Object.fromEntries(
              Object.entries(r).filter(
                ([k]) => (keep ? keep.includes(k) : k !== '.id' || !SINGLE.has(menu)) && k !== 'password',
              ),
            ),
          );
        return { re, done: {} };
      }
      case 'add':
        if (SINGLE.has(menu)) throw trap('no such command');
        if (menu === '/user' && !this.t('/user/group').some((g) => g.name === fields.group))
          throw trap('input does not match any value of group');
        // Both name something that has to be there first (lab, 6.49 and 7).
        for (const [m, k, of] of [
          ['/ip/dhcp-server', 'address-pool', '/ip/pool'],
          ['/ip/hotspot', 'profile', '/ip/hotspot/profile'],
        ] as const)
          if (menu === m && fields[k] && !['default', 'static-only'].includes(fields[k]))
            if (!this.t(of).some((r) => r.name === fields[k]))
              throw trap(`input does not match any value of ${k}`);
        if (menu === '/ip/firewall/address-list') {
          const { list = '', address = '' } = fields;
          // Also when the address is there only through a name (lab, 6.49 and 7).
          const there = (a: string) => rows.some((r) => r.list === list && r.address === a);
          if (there(address)) throw trap('failure: already have such entry');
          const ret = this.add(menu, fields);
          const ip = this.dns[address];
          if (ip && !there(ip)) this.add(menu, { list, address: ip, dynamic: 'true' });
          return { re: [], done: { ret } };
        }
        return { re: [], done: { ret: this.add(menu, fields) } };
      case 'set':
        Object.assign(SINGLE.has(menu) ? rows[0]! : byId(id), fields);
        return { re: [], done: {} };
      case 'remove':
        rows.splice(rows.indexOf(byId(id)), 1);
        return { re: [], done: {} };
      case 'move': {
        const r = byId(numbers);
        rows.splice(rows.indexOf(r), 1);
        rows.splice(rows.indexOf(byId(destination)), 0, r);
        return { re: [], done: {} };
      }
      default:
        throw trap('no such command');
    }
  }

  /** Serves this router's API on a real socket (plain, or TLS with the given key and certificate). */
  serve(
    opts: { tls?: { key: string; cert: string }; host?: string; port?: number } = {},
  ): Promise<{ port: number; close: () => Promise<void> }> {
    const sockets = new Set<net.Socket>();
    const handle = (sock: net.Socket) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      const reader = new SentenceReader();
      let who: string | null = null;
      sock.on('data', (d) => {
        for (const s of reader.push(d)) {
          const tag = s.find((w) => w.startsWith('.tag='));
          if (!tag) {
            sock.destroy();
            return;
          }
          const words = s.filter((w) => w !== tag);
          const arg = (k: string) => words.find((w) => w.startsWith(`=${k}=`))?.slice(k.length + 2) ?? '';
          if (words[0] === '/login') {
            this.logins.push(arg('name'));
            try {
              this.login(arg('name'), arg('password'));
              who = arg('name');
              sock.write(encodeSentence(['!done', tag]));
            } catch {
              sock.write(encodeSentence(['!trap', '=message=invalid user name or password', tag]));
            }
            continue;
          }
          if (!who) {
            sock.write(encodeSentence(['!trap', '=message=not logged in', tag]));
            continue;
          }
          this.exec(who, words).then(
            (r) => {
              for (const row of r.re)
                sock.write(
                  encodeSentence(['!re', ...Object.entries(row).map(([k, v]) => `=${k}=${v}`), tag]),
                );
              sock.write(
                encodeSentence(['!done', ...Object.entries(r.done).map(([k, v]) => `=${k}=${v}`), tag]),
              );
            },
            (e: Error) => sock.write(encodeSentence(['!trap', `=message=${e.message}`, tag])),
          );
        }
      });
    };
    const server = opts.tls ? tls.createServer(opts.tls, handle) : net.createServer(handle);
    return new Promise((resolve) =>
      server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () =>
        resolve({
          port: (server.address() as net.AddressInfo).port,
          close: () =>
            new Promise((r) => {
              for (const s of sockets) s.destroy();
              server.close(() => r());
            }),
        }),
      ),
    );
  }
}
