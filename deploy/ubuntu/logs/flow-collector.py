#!/usr/bin/env python3
"""Connection records from the routers' Traffic Flow (IPFIX, UDP 4739) into the NAT log archive.

One line per connection, both directions together, in nat/<router-ip>/<YYYY-MM-DD>.flow.log (the day it is written),
so logs-maint.sh seals, copies off-site, fetches and verifies it like every other archive file:

  <start> <router-ip> ISPFLOW TCP NAT (<private>:<port>-><public>:<port>)-><destination>:<port> end <end> bytes <n>

Without NAT the private and the public address are the same. Start and end are the router's clock, in IST.
A router reports a connection in pieces (after 15 s without a packet, and every 30 min while it runs), so a connection
is kept in memory until it has been quiet for QUIET seconds (RUNNING, if its last piece was long), then written. nat/<router-ip>/.open is a copy of memory,
renewed every minute: the panel searches it too, and a crashed collector continues from it. A normal restart loses
nothing: isp-flow.socket keeps the port open meanwhile.

Runs as isp-flow.service (logs-setup.sh). Known routers = /etc/isp-logs/routers.allow (logs-allow.sh).
"""
import errno
import gc
import ipaddress
import json
import os
import re
import signal
import socket
import struct
import sys
import time
from datetime import datetime, timedelta, timezone

E = os.environ.get
ROOT = E('NAT_DIR', '/var/log/isp-archive/nat')
ALLOW = E('LIST', '/etc/isp-logs/routers.allow')
METRICS = E('FLOW_METRICS', '/var/lib/prometheus/node-exporter/isp_flow.prom')
QUIET = float(E('FLOW_QUIET', '180'))  # as long as a router keeps the NAT entry of a quiet UDP stream
RUNNING = float(E('FLOW_RUNNING', '2100'))  # a running connection is reported again within 30 min
LONG_MS = (QUIET - 10) * 1000  # pieces shorter than this follow each other within QUIET
SNAPSHOT = float(E('FLOW_SNAPSHOT', '60'))
MAX_OPEN = int(E('FLOW_MAX_OPEN', '2000000'))  # about 300 bytes of memory each
MAX_WAITING = 2000  # packets per router kept until their field description arrives (sent every 20 packets)
LONGEST_MS = 24 * 3600_000  # a connection running longer gets a new line every 24 h, so a search knows where to stop
IST = timezone(timedelta(hours=5, minutes=30))
PROTO = {1: 'ICMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 50: 'ESP', 132: 'SCTP'}
PROTO_NO = {v: k for k, v in PROTO.items()}
WITH_PORTS = (6, 17, 132)
KEY = struct.Struct('>BIHIHIH')  # protocol, private ip:port, public ip:port, destination ip:port
VAL = struct.Struct('>QQQd')  # start ms, end ms, bytes, time to write it
LINE = re.compile(
    r'^(\S+) \S+ ISPFLOW (\w+) NAT \(([\d.]+)(?::(\d+))?->([\d.]+)(?::(\d+))?\)->([\d.]+)(?::(\d+))? end (\S+) bytes (\d+)(?: (\w+))?$')


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def ip_text(n):
    return f'{n >> 24}.{n >> 16 & 255}.{n >> 8 & 255}.{n & 255}'


_secs = {}


def when(ms):
    s, ms = divmod(ms, 1000)
    t = _secs.get(s)
    if t is None:
        if len(_secs) > 100_000:
            _secs.clear()
        t = _secs[s] = datetime.fromtimestamp(s, IST).strftime('%Y-%m-%dT%H:%M:%S')
    return f'{t}.{ms:03d}+05:30'


def to_ms(text):
    return round(datetime.fromisoformat(text).timestamp() * 1000)


def line_of(router, key, start, end, size):
    p, a, ap, b, bp, c, cp = KEY.unpack(key)
    if p in WITH_PORTS:
        nat = f'({ip_text(a)}:{ap}->{ip_text(b)}:{bp})->{ip_text(c)}:{cp}'
    else:
        nat = f'({ip_text(a)}->{ip_text(b)})->{ip_text(c)}'
    return f'{when(start)} {router} ISPFLOW {PROTO.get(p, p)} NAT {nat} end {when(end)} bytes {size}'


def parse_line(line):
    """(key, start ms, end ms, bytes, state) of an archive line, or None."""
    m = LINE.match(line)
    if not m:
        return None
    ip = lambda i: int(ipaddress.IPv4Address(m[i]))
    port = lambda i: int(m[i] or 0)
    key = KEY.pack(int(PROTO_NO.get(m[2], m[2])), ip(3), port(4), ip(5), port(6), ip(7), port(8))
    return key, to_ms(m[1]), to_ms(m[9]), int(m[10]), m[11]


class Template:
    """The field description of one kind of record, compiled to a struct."""

    CODES = {1: 'B', 2: 'H', 4: 'I', 8: 'Q'}

    def __init__(self, fields):
        self.struct = struct.Struct('>' + ''.join(self.CODES.get(n, f'{n}s') for _, n in fields))
        at = {f: i for i, (f, n) in reversed(list(enumerate(fields))) if n in self.CODES}
        # 4 protocol, 8/7 source, 12/11 destination, 1 bytes, 22/21 first/last packet (router uptime), 160 router start
        need = (4, 8, 7, 12, 11, 1, 22, 21, 160)
        # 230 = NAT events (off by default); without 8/12 it is IPv6
        self.usable = all(f in at for f in need) and 230 not in at
        self.count = lambda body: len(body) // self.struct.size if self.struct.size else 0
        self.at = [at.get(f) for f in need] + [at.get(f) for f in (225, 227, 226, 228)]


class Router:
    def __init__(self, ip):
        self.ip = ip
        self.dir = os.path.join(ROOT, ip)
        self.quiet = {}  # key → value, oldest update first
        self.running = {}
        self.templates = {}
        self.waiting = []
        self.next_seq = {}
        self.last = 0.0
        self.lost = 0
        self.skipped = 0
        self.offsets = [None, None]
        self.offset_slot = 0

    # ---------------------------------------------------------------- one packet
    def packet(self, data, now):
        if len(data) < 16:
            return
        version, length, secs, seq, domain = struct.unpack_from('>HHIII', data)
        if version != 10 or length > len(data):
            self.skipped += 1
            return
        self.last = now
        self.clock(secs - now, now)
        sets, pos = [], 16
        while pos + 4 <= length:
            set_id, n = struct.unpack_from('>HH', data, pos)
            if n < 4 or pos + n > length:
                break
            sets.append((set_id, data[pos + 4:pos + n]))
            pos += n
        self.sequence(domain, seq, secs, sets)
        for set_id, body in sets:
            if set_id == 2:
                self.learn(domain, body, now)
            elif set_id >= 256:
                t = self.templates.get((domain, set_id))
                if t:
                    self.records(t, body, secs * 1000, now)
                elif len(self.waiting) < MAX_WAITING:
                    self.waiting.append((domain, set_id, body, secs * 1000))
                else:
                    self.lost += 1

    def clock(self, offset, now):
        # The header has whole seconds and travel time only makes it older: the highest value of 5-10 min is the offset.
        slot = int(now // 300)
        if slot != self.offset_slot:
            self.offsets = [self.offsets[1] if slot == self.offset_slot + 1 else None, None]
            self.offset_slot = slot
        cur = self.offsets[1]
        self.offsets[1] = offset if cur is None else max(cur, offset)

    def learn(self, domain, body, now):
        pos = 0
        while pos + 4 <= len(body):
            tid, n = struct.unpack_from('>HH', body, pos)
            pos += 4
            if tid < 256 or pos + 4 * n > len(body):
                break
            fields = []
            for _ in range(n):
                f, size = struct.unpack_from('>HH', body, pos)
                pos += 4
                if f & 0x8000:
                    pos += 4
                fields.append((f, size))
            self.templates[domain, tid] = Template(fields)
        kept, self.waiting = self.waiting, []
        for w in kept:
            t = self.templates.get(w[:2])
            if t:
                self.records(t, w[2], w[3], now)
            else:
                self.waiting.append(w)

    # ---------------------------------------------------------------- records → connections
    def records(self, t, body, sent, now):
        if not t.usable:
            self.skipped += 1
            return
        size = t.struct.size
        p, src, sp, dst, dp, octets, first, last, boot, nsrc, nsp, ndst, ndp = t.at
        for r in t.struct.iter_unpack(body[:len(body) // size * size]):
            # Uptime in 32 bits starts again after 49.7 days: take the last packet nearest to the sending time.
            end = r[boot] + r[last]
            end += (sent - end + 0x80000000) // 4294967296 * 4294967296
            start = end - (r[last] - r[first] & 0xFFFFFFFF)
            proto = r[p]
            a, ap, c, cp = r[src], r[sp], r[dst], r[dp]
            if proto not in WITH_PORTS:
                ap = cp = 0
            b, bp = (r[nsrc] or a, r[nsp] or ap) if nsrc is not None and nsp is not None else (a, ap)
            d, dport = (r[ndst] or c, r[ndp] or cp) if ndst is not None and ndp is not None else (c, cp)
            if proto not in WITH_PORTS:
                bp = dport = 0
            if (a, ap) != (b, bp):  # customer → internet, source changed
                key = KEY.pack(proto, a, ap, b, bp, c, cp)
            elif (c, cp) != (d, dport):  # internet → customer, destination changed back (or a port forward)
                key = KEY.pack(proto, d, dport, c, cp, a, ap)
            else:
                key = self.no_nat(proto, a, ap, c, cp, start)
            # Long enough to be one piece of a running connection: the next piece may take as long again.
            self.add(key, start, end, r[octets], now, end - start > LONG_MS)

    def no_nat(self, proto, a, ap, c, cp, start):
        """No NAT: the side whose packet came first opened the connection."""
        key, other = KEY.pack(proto, a, ap, a, ap, c, cp), KEY.pack(proto, c, cp, c, cp, a, ap)
        for conns in (self.quiet, self.running):
            v = conns.get(other)
            if v:
                was = VAL.unpack(v)[0]
                if start < was or start == was and ap > cp:
                    conns[key] = conns.pop(other)
                    return key
                return other
        return key

    def add(self, key, start, end, size, now, still_running):
        v = self.quiet.pop(key, None) or self.running.pop(key, None)
        if v:
            s, e, n, _ = VAL.unpack(v)
            start, end, size = min(s, start), max(e, end), n + size
        elif len(self.quiet) + len(self.running) >= MAX_OPEN:
            self.lost += 1
            return
        if end - start >= LONGEST_MS:
            still_running = False
        if still_running:
            self.running[key] = VAL.pack(start, end, size, now + RUNNING)
        else:
            self.quiet[key] = VAL.pack(start, end, size, now + QUIET)

    # ---------------------------------------------------------------- archive
    def due(self, now):
        out = []
        for conns in (self.quiet, self.running):
            for key, v in conns.items():
                s, e, n, at = VAL.unpack(v)
                if at > now:
                    break
                out.append((conns, key, s, e, n))
        return out

    def day_file(self, now):
        return os.path.join(self.dir, time.strftime('%Y-%m-%d', time.localtime(now)) + '.flow.log')

    def write_due(self, now):
        """Appends finished connections; they leave memory only once they are on disk."""
        due = self.due(now)
        if not due:
            return
        text = ''.join(line_of(self.ip, k, s, e, n) + '\n' for _, k, s, e, n in due).encode()
        os.makedirs(self.dir, 0o2750, exist_ok=True)
        fd = os.open(self.day_file(now), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o640)
        try:
            size = os.fstat(fd).st_size
            done = 0
            try:
                while done < len(text):
                    done += os.write(fd, text[done:])
            except OSError:
                os.ftruncate(fd, size)  # no half lines on a full disk
                raise
        finally:
            os.close(fd)
        for conns, key, *_ in due:
            del conns[key]

    def save(self, now, size):
        """.open: state, then every connection in memory."""
        state = dict(lost=self.lost, last=self.last, day=os.path.basename(self.day_file(now)), size=size,
                     seq=[[d, *v] for d, v in self.next_seq.items()],
                     waiting=[[d, i, b.hex(), s] for d, i, b, s in self.waiting])
        os.makedirs(self.dir, 0o2750, exist_ok=True)
        tmp = os.path.join(self.dir, '.open.tmp')
        try:
            with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640), 'w') as f:
                f.write('# ' + json.dumps(state) + '\n')
                for word, conns in (('waiting', self.quiet), ('running', self.running)):
                    for key, v in conns.items():
                        f.write(f'{line_of(self.ip, key, *VAL.unpack(v)[:3])} {word}\n')
            os.replace(tmp, os.path.join(self.dir, '.open'))
        except OSError:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise

    def day_size(self, now):
        try:
            return os.path.getsize(self.day_file(now))
        except FileNotFoundError:
            return 0

    def load(self, now):
        try:
            f = open(os.path.join(self.dir, '.open'))
        except FileNotFoundError:
            return
        with f:
            state = json.loads(f.readline()[2:])
            self.lost, self.last = state['lost'], state['last']
            self.next_seq = {d: v for d, *v in state['seq']}
            self.waiting = [(d, i, bytes.fromhex(b), s) for d, i, b, s in state['waiting']]
            for text in f:
                p = parse_line(text.rstrip('\n'))
                if p:
                    key, s, e, n, word = p
                    conns, hold = (self.running, RUNNING) if word == 'running' else (self.quiet, QUIET)
                    conns[key] = VAL.pack(s, e, n, now + hold)
        # After a crash: lines written since this copy are already in the archive.
        for name in {state['day'], os.path.basename(self.day_file(now))}:
            try:
                with open(os.path.join(self.dir, name), 'rb') as f:
                    f.seek(state['size'] if name == state['day'] else 0)
                    done = f.read().decode('ascii', 'replace').splitlines()
            except FileNotFoundError:
                continue
            for text in done:
                p = parse_line(text)
                for conns in (self.quiet, self.running) if p else ():
                    if p[0] in conns and VAL.unpack(conns[p[0]])[0] == p[1]:
                        del conns[p[0]]

    def sequence(self, domain, seq, secs, sets):
        """The number in the header counts the records sent before: a jump forward is records that never arrived."""
        expected, last_secs = self.next_seq.get(domain, (seq, secs))
        gap = seq - expected & 0xFFFFFFFF
        late = gap > 0xFFFFFFFF - 1000 and secs <= last_secs  # counted as lost before
        if late:
            pass
        elif gap < 0x7FFFFFFF:
            self.lost += gap
        else:  # the router started again; after an upgrade its field descriptions may differ
            self.templates = {}
        count = 0
        for set_id, body in sets:
            if set_id >= 256:
                t = self.templates.get((domain, set_id))
                if not t:
                    self.next_seq.pop(domain, None)  # cannot count these; check again from the next packet
                    return
                count += t.count(body)
        if late:
            self.lost = max(0, self.lost - count)
        else:
            self.next_seq[domain] = (seq + count & 0xFFFFFFFF, secs)


class Collector:
    def __init__(self, sock):
        self.sock = sock
        self.routers = {}
        self.nets = []
        self.by_source = {}
        self.allow_seen = None
        self.unknown = 0
        self.failed = {}
        self.saver = 0
        self.stop = False
        self.next_save = time.time() + SNAPSHOT
        self.next_metrics = 0.0
        self.retry = 0.0

    def allowed(self):
        try:
            seen = os.stat(ALLOW).st_mtime_ns
        except FileNotFoundError:
            seen = 0
        if seen == self.allow_seen:
            return
        self.allow_seen = seen
        self.nets = []
        if seen:
            with open(ALLOW) as f:
                for text in f:
                    entry = text.split('#')[0].split()
                    if entry:
                        try:
                            self.nets.append(ipaddress.ip_network(entry[0], strict=False))
                        except ValueError:
                            log(f'{ALLOW}: not an address: {entry[0]}')
        self.by_source = {}

    def router(self, ip, now):
        if ip not in self.by_source:
            if len(self.by_source) > 10_000:
                self.by_source = {}
            addr = ipaddress.ip_address(ip)
            known = any(addr in n for n in self.nets)
            if known and ip not in self.routers:
                self.routers[ip] = Router(ip)
                self.routers[ip].load(now)
            if not known:
                log(f'ignored: {ip} is not in {ALLOW} (logs-allow.sh add)')
            self.by_source[ip] = self.routers[ip] if known else None
        return self.by_source[ip]

    def receive(self, data, ip, now):
        router = self.router(ip, now)
        if router:
            try:
                router.packet(data, now)
            except struct.error:  # damaged packet
                router.lost += 1
        else:
            self.unknown += 1

    def start(self, now):
        """Every known router with connections in memory when the collector last stopped."""
        self.allowed()
        os.makedirs(ROOT, 0o2750, exist_ok=True)
        for ip in os.listdir(ROOT):
            if os.path.exists(os.path.join(ROOT, ip, '.open')):
                self.router(ip, now)

    def tick(self, now):
        self.allowed()
        if now >= self.retry:
            for r in self.routers.values():
                self.write(r, 'write_due', now)
            if self.failed:
                self.retry = now + 10
        if now >= self.next_save:
            self.next_save = now + SNAPSHOT
            self.save_in_background(now)
        if now >= self.next_metrics:
            self.next_metrics = now + 15
            self.metrics()

    def write(self, router, what, *args):
        try:
            getattr(router, what)(*args)
            if self.failed.pop(router.ip, None):
                log(f'{router.ip}: writing again')
        except OSError as e:
            if router.ip not in self.failed:
                log(f'{router.ip}: cannot write ({errno.errorcode.get(e.errno)}); kept in memory, trying again')
            self.failed[router.ip] = True

    def save_in_background(self, now):
        # A forked copy writes .open, so a large one does not hold up the network port.
        if self.saver and os.waitpid(self.saver, os.WNOHANG)[0] == 0:
            return
        sizes = {r: r.day_size(now) for r in self.routers.values()}
        self.saver = os.fork()
        if self.saver == 0:
            code = 0
            for r, size in sizes.items():
                try:
                    r.save(now, size)
                except OSError:
                    code = 1
            os._exit(code)

    def finish(self):
        """Clean stop: all of memory to .open."""
        now = time.time()
        if self.saver:
            try:
                os.waitpid(self.saver, 0)
            except ChildProcessError:
                pass
        for r in self.routers.values():
            self.write(r, 'save', now, r.day_size(now))
        self.metrics()

    def metrics(self):
        known = [r for ip, r in self.routers.items() if self.router(ip, 0)]
        out = []

        def metric(name, kind, text, rows):
            out.append(f'# HELP {name} {text}\n# TYPE {name} {kind}\n')
            out.extend(f'{name}{labels} {value}\n' for labels, value in rows)

        label = lambda r: f'{{source="{r.ip}"}}'
        offsets = {r: max((o for o in r.offsets if o is not None), default=None) for r in known}
        metric('isp_flow_last_record_timestamp_seconds', 'gauge', 'Last Traffic Flow packet per router.',
               [(label(r), round(r.last)) for r in known if r.last])
        metric('isp_flow_lost_records_total', 'counter', 'Records that were sent but never stored, per router.',
               [(label(r), r.lost) for r in known])
        metric('isp_flow_clock_offset_seconds', 'gauge', 'Router clock minus server clock (exact to one second).',
               [(label(r), round(o, 2)) for r, o in offsets.items() if o is not None])
        metric('isp_flow_open_connections', 'gauge', 'Connections in memory per router.',
               [(label(r), len(r.quiet) + len(r.running)) for r in known])
        metric('isp_flow_write_failed', 'gauge', '1 = the archive cannot be written (disk full?).',
               [('', int(bool(self.failed)))])
        metric('isp_flow_unknown_packets_total', 'counter', 'Packets ignored: sender not in routers.allow.',
               [('', self.unknown)])
        text = ''.join(out).encode()
        try:
            # Written in place: this user may not create files in that directory (logs-setup.sh made this one).
            fd = os.open(METRICS, os.O_WRONLY | os.O_CREAT, 0o644)
            try:
                os.pwrite(fd, text, 0)
                os.ftruncate(fd, len(text))
            finally:
                os.close(fd)
        except OSError as e:
            if not self.failed:
                log(f'cannot write metrics: {e}')

    def run(self):
        self.start(time.time())
        log(f'listening on port {self.sock.getsockname()[1]}; {len(self.nets)} known router(s)')
        self.sock.settimeout(0.2)
        next_tick = 0.0
        while not self.stop:
            try:
                data, addr = self.sock.recvfrom(65535)
                self.receive(data, addr[0], time.time())
            except TimeoutError:
                pass
            now = time.time()
            if now >= next_tick:
                next_tick = now + 1
                self.tick(now)
        self.finish()


def main():
    os.umask(0o027)
    gc.disable()  # millions of small values and no reference cycles
    if E('LISTEN_FDS') == '1':  # isp-flow.socket
        sock = socket.socket(fileno=3)
    else:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind((E('FLOW_BIND', '127.0.0.1'), int(E('FLOW_PORT', '4739'))))
    c = Collector(sock)
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: setattr(c, 'stop', True))
    c.run()


if __name__ == '__main__':
    main()
