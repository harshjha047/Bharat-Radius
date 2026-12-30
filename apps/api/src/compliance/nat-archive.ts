import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';

/**
 * One connection, in one of two forms.
 *
 * Written by flow-collector.py from the router's Traffic Flow (IPFIX):
 *   2026-12-30T23:00:00.123+05:30 203.0.113.9 ISPFLOW TCP NAT (100.64.0.5:51515->203.0.113.9:40001)->192.0.2.1:443
 *   end 2026-12-31T00:40:00.456+05:30 bytes 12345
 * Without NAT the private and public side are the same. In `.open` (connections in the collector's memory) the line
 * ends in "waiting" (over, not yet written) or "running".
 *
 * Older, one line per NEW connection: archived by rsyslog from a MikroTik srcnat rule with log-prefix "ISPNAT", e.g.
 *   2026-11-16T06:33:27.852267+05:30 203.0.113.9 firewall,info ISPNAT srcnat: in:<pppoe-ravi.p> out:ether1, …,
 *   proto TCP (SYN), 100.64.50.10:51515->142.250.1.1:443, NAT (100.64.50.10:51515->203.0.113.9:51515)->142.250.1.1:443, len 60
 * The first two fields are written by our server (receive time, router IP), never taken from the router.
 */
export interface NatEvent {
  at: Date;
  /** Null for an old line, and while the connection is `open`. */
  end: Date | null;
  open: boolean;
  bytes: number | null;
  router: string;
  inInterface: string;
  /** PPPoE username when the customer side is a dynamic PPPoE interface (<pppoe-USER>). */
  pppoeUser: string | null;
  proto: string;
  privateIp: string;
  privatePort: number | null;
  publicIp: string;
  publicPort: number | null;
  destIp: string;
  destPort: number | null;
}

const ADDR = '(\\d{1,3}(?:\\.\\d{1,3}){3})(?::(\\d{1,5}))?';
const LINE = new RegExp(
  `^(\\S+) (\\S+) .*?ISPNAT\\s*srcnat: in:(\\S+) out:[^,]*,.*?proto (\\w+)(?: \\([^)]*\\))?, ${ADDR}->${ADDR}, ` +
    `NAT \\(${ADDR}->${ADDR}\\)->${ADDR}`,
);

const FLOW = new RegExp(
  `^(\\S+) (\\S+) ISPFLOW (\\w+) NAT \\(${ADDR}->${ADDR}\\)->${ADDR} end (\\S+) bytes (\\d+)( waiting| running)?$`,
);

const port = (s: string | undefined) => (s === undefined ? null : Number(s));

function parseFlowLine(line: string): NatEvent | null {
  const m = FLOW.exec(line);
  if (!m) return null;
  const at = new Date(m[1]!);
  const end = new Date(m[10]!);
  if (Number.isNaN(at.getTime()) || Number.isNaN(end.getTime())) return null;
  const open = m[12] === ' running';
  return {
    at,
    end: open ? null : end,
    open,
    bytes: Number(m[11]),
    router: m[2]!,
    inInterface: '',
    pppoeUser: null,
    proto: m[3]!,
    privateIp: m[4]!,
    privatePort: port(m[5]),
    publicIp: m[6]!,
    publicPort: port(m[7]),
    destIp: m[8]!,
    destPort: port(m[9]),
  };
}

/** A connection without NAT seen from its other end (it may have come from outside to the customer), else null. */
export function flip(e: NatEvent): NatEvent | null {
  if (e.end === null && !e.open) return null; // old line: always from a NAT rule
  if (e.privateIp !== e.publicIp || e.privatePort !== e.publicPort) return null;
  return {
    ...e,
    privateIp: e.destIp,
    privatePort: e.destPort,
    publicIp: e.destIp,
    publicPort: e.destPort,
    destIp: e.privateIp,
    destPort: e.privatePort,
  };
}

/** `match`, with a connection without NAT turned round if only that way matches. */
export const eitherWay =
  (match: (e: NatEvent) => boolean) =>
  (e: NatEvent): NatEvent | null => {
    if (match(e)) return e;
    const f = flip(e);
    return f && match(f) ? f : null;
  };

export function parseNatLine(line: string): NatEvent | null {
  if (line.includes(' ISPFLOW ')) return parseFlowLine(line);
  const m = LINE.exec(line);
  if (!m) return null;
  const at = new Date(m[1]!);
  if (Number.isNaN(at.getTime())) return null;
  const ifc = m[3]!;
  const pppoe = /^<pppoe-(.+)>$/.exec(ifc);
  return {
    at,
    end: null,
    open: false,
    bytes: null,
    router: m[2]!,
    inInterface: ifc,
    pppoeUser: pppoe ? pppoe[1]! : null,
    proto: m[4]!.toUpperCase(),
    privateIp: m[9]!,
    privatePort: port(m[10]),
    publicIp: m[11]!,
    publicPort: port(m[12]),
    destIp: m[13]!,
    destPort: port(m[14]),
  };
}

export interface NatQuery {
  publicIp: string;
  port?: number | undefined;
  at: Date;
  windowSecs: number;
  /** Only these router directories (the tenant's routers). */
  routers: string[];
  limit: number;
}

export interface NatSearchResult {
  hits: NatEvent[];
  filesScanned: number;
  bytesScanned: number;
  truncated: boolean;
}

const DAY_MS = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Can this day file hold a connection of [from, to]? Files are named by the server's local date, so ±1 day. A
 * connection record is written when the connection is over, up to a day after it started: one day more.
 * shortcut: a record written later than that (disk full for over a day) is missed; widen when it happens.
 */
function mayHold(file: string, from: Date, to: Date): boolean {
  const m = /^(\d{4}-\d\d-\d\d)(\.flow)?\.log(\.gz)?$/.exec(file);
  return (
    !!m &&
    m[1]! >= isoDay(new Date(from.getTime() - DAY_MS)) &&
    m[1]! <= isoDay(new Date(to.getTime() + (m[2] ? 2 : 1) * DAY_MS))
  );
}

async function* lines(path: string): AsyncGenerator<string> {
  const raw = createReadStream(path);
  const input = path.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const l of rl) yield l;
  } finally {
    rl.close();
    raw.destroy();
  }
}

/**
 * Scans the NAT archive (read-only) for connections that went out as publicIp[:port] within ±windowSecs of `at`.
 * Cheap substring filter first, full parse only on candidates. One scan at a time per process.
 */
export class NatArchive {
  private busy = false;

  constructor(private readonly root: string | undefined) {}

  get configured() {
    return !!this.root;
  }

  /**
   * When this router's last NAT line arrived; null = never. Sealing and fetching change the times of .gz files, so
   * only the open file and the `.last` marker (kept by logs-maint.sh) count.
   */
  async lastReceived(router: string): Promise<Date | null> {
    if (!this.root) return null;
    const dir = join(this.root, router);
    const names = await readdir(dir).catch(() => [] as string[]);
    const times = await Promise.all(
      names
        .filter((f) => f === '.last' || f.endsWith('.log'))
        // The nightly seal may remove a .log between the two calls.
        .map((f) =>
          stat(join(dir, f)).then(
            (s) => s.mtimeMs,
            () => 0,
          ),
        ),
    );
    const last = Math.max(0, ...times);
    return last > 0 ? new Date(last) : null;
  }

  /** Connections that went out as (or came in to) publicIp[:port] within ±windowSecs of `at`, nearest first. */
  async search(q: NatQuery): Promise<NatSearchResult> {
    const near = (e: NatEvent) => {
      const t = q.at.getTime();
      return Math.max(e.at.getTime() - t, t - (e.end?.getTime() ?? (e.open ? t : e.at.getTime())), 0);
    };
    const r = await this.range({
      from: new Date(q.at.getTime() - q.windowSecs * 1000),
      to: new Date(q.at.getTime() + q.windowSecs * 1000),
      routers: q.routers,
      needle: `->${q.publicIp}${q.port === undefined ? '' : `:${q.port}`}`,
      pick: eitherWay((e) => e.publicIp === q.publicIp && (q.port === undefined || e.publicPort === q.port)),
      limit: q.limit,
    });
    return {
      hits: r.events.sort((a, b) => near(a) - near(b)),
      filesScanned: r.filesScanned,
      bytesScanned: r.bytesScanned,
      truncated: r.truncated,
    };
  }

  /** Every connection of the given routers that was up at some time in [from, to] and is picked, oldest first. Same one-scan-at-a-time lock. */
  async range(q: NatRangeQuery): Promise<NatRangeResult> {
    const out: NatRangeResult = {
      events: [],
      truncated: false,
      filesScanned: 0,
      bytesScanned: 0,
      daysOnDisk: new Set(),
    };
    if (!this.root) return out;
    if (this.busy) throw new Error('BUSY');
    this.busy = true;
    try {
      await this.scanRange(this.root, q, out);
      out.events.sort((a, b) => a.at.getTime() - b.at.getTime());
      return out;
    } finally {
      this.busy = false;
    }
  }

  private async scanRange(root: string, q: NatRangeQuery, out: NatRangeResult) {
    let present: string[];
    try {
      present = await readdir(root);
    } catch {
      return;
    }
    const wanted = (e: NatEvent) =>
      e.at <= q.to && (e.open || (e.end ?? e.at) >= q.from) ? q.pick(e) : null;
    const add = (e: NatEvent | null) => {
      if (e) out.events.push(e);
      return (out.truncated = out.events.length >= q.limit);
    };
    // The same connection may be in memory (`.open`, first) and written since: the written line counts.
    const id = (l: string) => l.slice(0, l.indexOf(' end '));
    for (const router of q.routers.filter((r) => present.includes(r))) {
      const dir = join(root, router);
      const files = await readdir(dir);
      const open = new Map<string, NatEvent>();
      if (files.includes('.open')) {
        for await (const l of lines(join(dir, '.open'))) {
          if (q.needle && !l.includes(q.needle)) continue;
          const e = parseNatLine(l);
          const w = e && wanted(e);
          if (!w) continue;
          open.set(id(l), w);
          // A busy router can have a million in memory: more than the limit is too many already.
          if (open.size >= q.limit) {
            for (const o of open.values()) out.events.push(o);
            out.truncated = true;
            return;
          }
        }
      }
      for (const f of (await readdir(dir)).filter((x) => mayHold(x, q.from, q.to)).sort()) {
        out.daysOnDisk.add(f.slice(0, 10));
        const path = join(dir, f);
        out.filesScanned++;
        out.bytesScanned += (await stat(path)).size;
        for await (const l of lines(path)) {
          if (q.needle && !l.includes(q.needle)) continue;
          const e = parseNatLine(l);
          if (!e) continue;
          if (open.size) open.delete(id(l));
          if (add(wanted(e))) return;
        }
      }
      for (const e of open.values()) if (add(e)) return;
    }
  }
}

export interface NatRangeQuery {
  from: Date;
  to: Date;
  /** Only these router directories (the tenant's routers). */
  routers: string[];
  /** Cheap substring every wanted line contains (checked before parsing), if any. */
  needle?: string | undefined;
  /** The connection as wanted in the result, or null. */
  pick: (e: NatEvent) => NatEvent | null;
  /** Stop after this many matches (`truncated` is then true). */
  limit: number;
}

export interface NatRangeResult {
  events: NatEvent[];
  truncated: boolean;
  filesScanned: number;
  bytesScanned: number;
  /** Archive day names (YYYY-MM-DD, server date) that have a file for at least one of the routers. */
  daysOnDisk: Set<string>;
}
