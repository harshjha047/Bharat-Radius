#!/usr/bin/env python3
"""Tests of flow-collector.py (Linux, root for the full-disk test):  sudo python3 deploy/ubuntu/logs/flow-test/test_flow.py

routeros-*.json: packets recorded from lab routers set up by mikrotik/traffic-flow.rsc (synthetic addresses, Traffic
Flow reporting running connections every minute), with the times the lab server itself saw each connection.
"""
import base64
import contextlib
import glob
import importlib.util
import json
import os
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'flow-collector.py')
spec = importlib.util.spec_from_file_location('flow', SRC)
flow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(flow)
os.umask(0o027)

R = '198.51.100.4'
LATE = 15.4  # seconds from the last packet to the report of a running connection (longest in the recordings)
CAPTURES = sorted(glob.glob(os.path.join(HERE, 'routeros-*.json')))
ip = lambda s: int.from_bytes(socket.inet_aton(s), 'big')
# RouterOS 7 field description: (field, bytes)
FIELDS = [(60, 1), (22, 4), (21, 4), (160, 8), (2, 8), (1, 8), (7, 2), (11, 2), (10, 4), (14, 4), (4, 1), (8, 4), (12, 4),
          (225, 4), (226, 4), (227, 2), (228, 2)]
TEMPLATE = struct.pack('>HHHH', 2, 8 + 4 * len(FIELDS), 258, len(FIELDS)) + b''.join(struct.pack('>HH', *f) for f in FIELDS)


class Sender:
    """A router: builds IPFIX packets as RouterOS 7 does."""

    def __init__(self, boot):
        self.boot, self.seq = boot, 0

    def packet(self, now, records=(), template=False):
        body = TEMPLATE if template else b''
        if records:
            rows = b''.join(self.row(*r) for r in records)
            body += struct.pack('>HH', 258, 4 + len(rows)) + rows
        out = struct.pack('>HHIII', 10, 16 + len(body), int(now), self.seq, 0) + body
        self.seq += len(records)
        return out

    def row(self, start, end, proto, src, dst, size, post_src=None, post_dst=None):
        up = lambda t: round(t * 1000) - round(self.boot * 1000) & 0xFFFFFFFF
        (a, ap), (c, cp), (b, bp), (d, dp) = src, dst, post_src or src, post_dst or dst
        v = {60: 4, 22: up(start), 21: up(end), 160: round(self.boot * 1000), 2: 1, 1: size, 7: ap, 11: cp, 10: 9, 14: 1,
             4: proto, 8: ip(a), 12: ip(c), 225: ip(b), 226: ip(d), 227: bp, 228: dp}
        return b''.join(v[f].to_bytes(n, 'big') for f, n in FIELDS)


def nat(start, end, port, size=100, priv='100.64.0.5', pub='203.0.113.9', dst=('192.0.2.1', 443), proto=6):
    """Both directions of one NATed connection (60 % of the bytes out)."""
    return [(start, end, proto, (priv, port), dst, size * 6 // 10, (pub, port + 1)),
            (start, end, proto, dst, (pub, port + 1), size * 4 // 10, None, (priv, port))]


class Base(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dir = t.name
        flow.ROOT = os.path.join(self.dir, 'nat')
        flow.ALLOW = os.path.join(self.dir, 'routers.allow')
        flow.METRICS = os.path.join(self.dir, 'isp_flow.prom')
        with open(flow.ALLOW, 'w') as f:
            f.write(f'# lab\n{R} pop-a\n10.98.0.0/24 lab\n')
        self.c = flow.Collector(None)
        self.c.next_save = float('inf')  # the tests save when they want to
        self.c.start(0)

    def files(self, router=R):
        return sorted(os.path.basename(p) for p in glob.glob(os.path.join(flow.ROOT, router, '*.log')))

    def lines(self, router=R):
        out = []
        for name in self.files(router):
            with open(os.path.join(flow.ROOT, router, name)) as f:
                out += f.read().splitlines()
        return out

    def parsed(self, router=R):
        """[(protocol, private, public, destination, start s, end s, bytes)]"""
        out = []
        for text in self.lines(router):
            m = flow.LINE.match(text)
            self.assertTrue(m, text)
            at = lambda i: m[i] + (f':{m[i + 1]}' if m[i + 1] else '')
            out.append((m[2], at(3), at(5), at(7), flow.to_ms(m[1]) / 1000, flow.to_ms(m[9]) / 1000, int(m[10])))
        return out

    def metric(self, name):
        self.c.metrics()
        with open(flow.METRICS) as f:
            return {k: float(v) for k, v in (x.rsplit(' ', 1) for x in f if x[0] != '#') if k.startswith(name)}


class RealRouters(Base):
    def play(self, packets):
        for now, data in packets:
            self.c.tick(now)
            self.c.receive(base64.b64decode(data), '10.98.0.9', now)
        self.c.tick(now + 3000)

    def check(self, cap):
        S = '10.98.0.1'
        pub, a, b = '10.98.0.9', '100.64.60.10', '100.64.60.11'
        got = {}
        for proto, private, public, dest, start, end, size in self.parsed('10.98.0.9'):
            if private.startswith('10.98.0.9') or dest.startswith('10.98.0.9'):
                continue  # the router's own traffic (this export, the lab's management connection)
            self.assertNotIn((proto, private, public, dest), got, 'one line per connection')
            got[proto, private, public, dest] = (start, end, size)
        self.assertEqual(sorted(got), sorted([
            ('TCP', f'{a}:20001', f'{pub}:20001', f'{S}:7001'), ('UDP', f'{a}:20002', f'{pub}:20002', f'{S}:7002'),
            ('UDP', f'{a}:20003', f'{pub}:20003', f'{S}:7002'),  # one packet, no answer
            ('TCP', f'{a}:20004', f'{pub}:20004', f'{S}:7001'),  # 40 s without a packet in the middle
            ('TCP', f'{a}:20005', f'{pub}:20005', f'{S}:7001'),  # 150 s, reported in three pieces
            ('TCP', f'{b}:20001', f'{b}:20001', f'{S}:7001'), ('UDP', f'{b}:20002', f'{b}:20002', f'{S}:7002'),  # no NAT
            ('ICMP', a, pub, S),
            ('TCP', f'{a}:9001', f'{pub}:8080', f'{S}:38080'),  # port forward to a customer
            ('TCP', f'{S}:39002', f'{S}:39002', f'{b}:9002'),  # from outside to a customer without NAT
        ]))
        for who, (first, last) in cap['seen'].items():
            kind, peer = who.split()
            proto, public, dest = kind.upper(), peer, f'{S}:{7001 if kind == "tcp" else 7002}'
            start, end, _ = next(v for k, v in got.items() if (k[0], k[2], k[3]) == (proto, public, dest))
            self.assertLess(abs(start - first), 1.5, who)
            self.assertLess(abs(end - last), 2.5, who)
        self.assertEqual(got['UDP', f'{a}:20002', f'{pub}:20002', f'{S}:7002'][2], 2 * 3 * (28 + 3))
        return got

    def test_every_connection_once_with_its_times(self):
        self.assertEqual(len(CAPTURES), 3)
        for path in CAPTURES:
            with self.subTest(os.path.basename(path)):
                self.setUp()
                with open(path) as f:
                    cap = json.load(f)
                self.play(cap['packets'])
                self.check(cap)
                self.assertEqual(self.metric('isp_flow_lost'), {'isp_flow_lost_records_total{source="10.98.0.9"}': 0})
                self.assertLess(abs(self.metric('isp_flow_clock')['isp_flow_clock_offset_seconds{source="10.98.0.9"}']), 1)

    def test_records_before_their_field_description_are_kept(self):
        for path in CAPTURES:
            with self.subTest(os.path.basename(path)):
                self.setUp()
                with open(path) as f:
                    cap = json.load(f)
                first, *rest = cap['packets']
                self.play([[t, d] for t, d in rest[:8]] + [[rest[7][0], first[1]]] + rest[8:])
                self.check(cap)


class Connections(Base):
    def setUp(self):
        super().setUp()
        self.t = time.mktime((2027, 1, 5, 22, 0, 0, 0, 0, -1))
        self.router = Sender(self.t - 1000)

    def send(self, now, records=(), template=False, router=None):
        self.c.tick(now)
        self.c.receive((router or self.router).packet(now, records, template), R, now)

    def test_over_30_minutes_and_over_midnight_is_one_line(self):
        # 22:00:00-00:20:10, reported every 30 min
        t, end = self.t, self.t + 8410
        self.send(t, template=True)
        for i in range(4):
            self.send(t + 1800 * (i + 1), nat(t + 1800 * i, t + 1800 * (i + 1) - LATE, 5000))
        self.send(end + 16, nat(t + 7200, end, 5000))
        self.assertEqual(self.lines(), [])
        self.c.tick(end + 16 + flow.RUNNING + 1)
        self.assertEqual(self.parsed(), [('TCP', '100.64.0.5:5000', '203.0.113.9:5001', '192.0.2.1:443', t, end, 500)])
        self.assertEqual(self.files(), ['2027-01-06.flow.log'])  # never into the day that is being sealed

    def test_a_connection_of_days_gets_a_line_every_24_hours(self):
        t = self.t
        self.send(t, template=True)
        for i in range(100):  # 50 hours
            self.send(t + 1800 * (i + 1), nat(t + 1800 * i, t + 1800 * (i + 1) - LATE, 5000))
        self.c.tick(t + 200_000)
        got = self.parsed()
        self.assertEqual([round((e - s) / 3600) for *_, s, e, _ in got], [24, 24, 1])
        self.assertEqual(sum(x[-1] for x in got), 10_000)
        self.assertLess(max(e - s for *_, s, e, _ in got), 24.5 * 3600)

    def test_two_customers_on_one_public_ip(self):
        t = self.t
        self.send(t, template=True)
        self.send(t + 20, nat(t, t + 1, 5000) + nat(t, t + 2, 6000, priv='100.64.0.6'))
        self.c.tick(t + 300)
        self.assertEqual([x[1:3] for x in self.parsed()],
                         [('100.64.0.5:5000', '203.0.113.9:5001'), ('100.64.0.6:6000', '203.0.113.9:6001')])

    def test_uptime_over_49_days(self):
        self.router.boot = self.t - 50 * 86400
        self.send(self.t, template=True)
        self.send(self.t + 20, nat(self.t + 1, self.t + 3, 5000))
        self.c.tick(self.t + 300)
        self.assertEqual(self.parsed()[0][4:6], (self.t + 1, self.t + 3))

    def test_unknown_router_is_ignored(self):
        for data in (self.router.packet(self.t, nat(self.t, self.t, 1), True), b'x', b''):
            self.c.receive(data, '198.51.100.99', self.t)
        self.c.tick(self.t + 300)
        self.assertEqual(os.listdir(flow.ROOT), [])
        self.assertEqual(self.metric('isp_flow_unknown'), {'isp_flow_unknown_packets_total': 3})

    def test_damaged_packets_do_no_harm(self):
        good = self.router.packet(self.t, nat(self.t, self.t + 1, 5000), True)
        for cut in range(len(good)):
            self.c.receive(good[:cut], R, self.t)
            self.c.receive(good[:cut] + b'\xff' * (len(good) - cut), R, self.t)

    def test_router_allowed_later(self):
        self.c.receive(b'x' * 20, '198.51.100.7', self.t)
        with open(flow.ALLOW, 'a') as f:
            f.write('198.51.100.7 pop-b\n')
        os.utime(flow.ALLOW, (1, 1))
        self.c.tick(self.t)
        self.c.receive(self.router.packet(self.t + 20, nat(self.t, self.t + 1, 5000), True), '198.51.100.7', self.t + 20)
        self.c.tick(self.t + 300)
        self.assertEqual(len(self.lines('198.51.100.7')), 1)


class Alerts(Connections):
    lost = f'isp_flow_lost_records_total{{source="{R}"}}'

    def test_a_gap_in_the_numbers_is_lost_records(self):
        t = self.t
        self.send(t, template=True)
        dropped = self.router.packet(t, nat(t, t, 1) + nat(t, t, 2))
        self.send(t + 1, nat(t, t, 3))
        self.assertEqual(self.metric('isp_flow_lost'), {self.lost: 4})
        self.c.receive(dropped, R, t + 1)  # only late
        self.assertEqual(self.metric('isp_flow_lost'), {self.lost: 0})

    def test_a_router_restart_is_no_loss(self):
        self.send(self.t, nat(self.t - 30, self.t - 20, 1) * 50, template=True)
        again = Sender(self.t + 60)
        self.send(self.t + 90, template=True, router=again)
        self.send(self.t + 91, nat(self.t + 70, self.t + 71, 3), router=again)
        self.assertEqual(self.metric('isp_flow_lost'), {self.lost: 0})
        self.c.tick(self.t + 400)
        self.assertEqual(len(self.lines()), 2)

    def test_clock(self):
        for off, low, high in ((0, -0.7, 0.01), (3, 2.3, 3.01), (-3, -3.7, -2.9)):
            with self.subTest(off):
                self.setUp()
                for i in range(20):
                    now = self.t + i * 1.37
                    self.c.receive(self.router.packet(now + off, template=True), R, now)
                got = self.metric('isp_flow_clock')[f'isp_flow_clock_offset_seconds{{source="{R}"}}']
                self.assertTrue(low <= got <= high, got)

    def test_last_record(self):
        self.send(self.t, template=True)
        self.assertEqual(self.metric('isp_flow_last'), {f'isp_flow_last_record_timestamp_seconds{{source="{R}"}}': self.t})


# Inherited cases run once, in Connections.
for _n in [n for n in dir(Connections) if n.startswith('test_')]:
    setattr(Alerts, _n, None)


class Restarts(Connections):
    def fresh(self, now):
        self.c = flow.Collector(None)
        self.c.start(now)

    def test_clean_restart(self):
        t = self.t
        self.send(t, template=True)
        self.send(t + 1800, nat(t, t + 1800 - LATE, 5000))
        self.send(t + 1801, nat(t + 1700, t + 1785, 7000))
        flow.time, real = FakeTime(t + 1802), flow.time
        try:
            self.c.finish()
        finally:
            flow.time = real
        self.fresh(t + 1810)
        self.send(t + 1815, nat(t + 1795, t + 1799, 5000))  # sent before the field description comes again
        self.send(t + 1815, template=True)
        self.c.tick(t + 1999)
        got = sorted(self.parsed())
        self.assertEqual([(x[1], x[4], x[5], x[6]) for x in got],
                         [('100.64.0.5:5000', t, t + 1799, 200), ('100.64.0.5:7000', t + 1700, t + 1785, 100)])
        self.assertEqual(self.metric('isp_flow_lost'), {f'isp_flow_lost_records_total{{source="{R}"}}': 0})

    def test_crash_writes_nothing_twice(self):
        t = self.t
        self.send(t, template=True)
        self.send(t + 20, nat(t, t + 1, 5000) + nat(t, t + 1, 7000))
        r = self.c.routers[R]
        r.save(t + 21, r.day_size(t + 21))
        self.c.tick(t + 210)  # both written after the copy, then the process dies
        self.assertEqual(len(self.lines()), 2)
        self.fresh(t + 220)
        self.c.tick(t + 3000)
        self.assertEqual(len(self.lines()), 2)

    def test_records_lost_in_a_crash_are_reported(self):
        t = self.t
        self.send(t, template=True)
        self.send(t + 20, nat(t, t + 1, 5000))
        self.c.routers[R].save(t + 21, 0)
        self.send(t + 30, nat(t, t + 1, 7000))  # after the copy, then the process dies
        self.fresh(t + 40)
        self.send(t + 41, nat(t, t + 1, 9000))  # the field description is not known again yet
        self.assertEqual(self.metric('isp_flow_lost'), {f'isp_flow_lost_records_total{{source="{R}"}}': 2})

    def test_the_copy_has_the_connections_in_memory_for_the_panel(self):
        t = self.t
        self.send(t, template=True)
        self.send(t + 20, nat(t, t + 1, 5000))
        self.send(t + 1800, nat(t, t + 1800 - LATE, 7000))
        r = self.c.routers[R]
        self.send(t + 1801, nat(t + 1780, t + 1781, 5000))
        r.save(t + 1802, 0)
        with open(os.path.join(flow.ROOT, R, '.open')) as f:
            words = [x.split()[-1] for x in f.read().splitlines()[1:]]
        self.assertEqual(words, ['waiting', 'running'])


for _n in [n for n in dir(Connections) if n.startswith('test_')]:
    setattr(Restarts, _n, None)


class FakeTime:
    def __init__(self, now):
        self.now = now

    def __getattr__(self, name):
        return (lambda: self.now) if name == 'time' else getattr(time, name)


@unittest.skipUnless(hasattr(os, 'geteuid') and os.geteuid() == 0, 'needs root (a small disk is mounted)')
class FullDisk(Connections):
    def test_nothing_is_lost_or_cut_and_writing_goes_on_when_there_is_space(self):
        os.makedirs(flow.ROOT, exist_ok=True)
        subprocess.run(['mount', '-t', 'tmpfs', '-o', 'size=1m', 'tmpfs', flow.ROOT], check=True)
        self.addCleanup(subprocess.run, ['umount', '-l', flow.ROOT], check=True)
        filler = os.path.join(flow.ROOT, 'filler')
        with contextlib.suppress(OSError), open(filler, 'wb', buffering=0) as f:
            while True:
                f.write(b'x' * 4096)
        t = self.t
        self.send(t, template=True)
        for i in range(100):
            self.send(t + 20, [x for p in range(10) for x in nat(t, t + 1, 1000 + (i * 10 + p) * 2)])
        self.c.tick(t + 201)
        self.assertEqual(self.metric('isp_flow_write_failed'), {'isp_flow_write_failed': 1})
        self.assertEqual(len(self.parsed()), 0)  # and no half line: parsed() checks every line
        self.send(t + 202, nat(t + 100, t + 180, 9000))  # still receiving
        os.unlink(filler)
        self.c.tick(t + 220)
        self.assertEqual(self.metric('isp_flow_write_failed'), {'isp_flow_write_failed': 0})
        self.assertEqual(len({x[1] for x in self.parsed()}), 1000)
        self.c.tick(t + 500)
        self.assertEqual(len(self.parsed()), 1001)


for _n in [n for n in dir(Connections) if n.startswith('test_')]:
    setattr(FullDisk, _n, None)


class Process(Base):
    """The real process, with the port held open by the parent as isp-flow.socket does."""

    def start(self):
        env = dict(os.environ, NAT_DIR=flow.ROOT, LIST=flow.ALLOW, FLOW_METRICS=flow.METRICS, FLOW_QUIET='2',
                   FLOW_RUNNING='4', FLOW_SNAPSHOT='1', LISTEN_FDS='1')
        fd = self.sock.fileno()
        p = subprocess.Popen([sys.executable, SRC], env=env, close_fds=False,
                             preexec_fn=lambda: os.dup2(fd, 3) if fd != 3 else os.set_inheritable(3, True))
        self.addCleanup(lambda: (p.kill(), p.wait()))
        return p

    def test_restart_and_crash_while_a_router_sends(self):
        with open(flow.ALLOW, 'w') as f:
            f.write('127.0.0.1 lab\n')
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(('127.0.0.1', 0))
        self.sock.setsockopt(socket.SOL_SOCKET, 33 if os.geteuid() == 0 else socket.SO_RCVBUF, 8 << 20)  # 33: as systemd
        out = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(self.sock.close)
        self.addCleanup(out.close)
        router, sent = Sender(time.time() - 100), 0

        def send(n):
            nonlocal sent
            for i in range(n):
                now = time.time()
                out.sendto(router.packet(now, nat(now - 20, now - 16, 1000 + sent * 2), template=i % 20 == 0), self.sock.getsockname())
                sent += 1
                time.sleep(0.002)

        p = self.start()
        send(300)
        p.send_signal(signal.SIGTERM)
        self.assertEqual(p.wait(10), 0)
        with open(flow.METRICS) as f:
            offset = float(next(x for x in f if x.startswith('isp_flow_clock_offset')).split()[1])
        self.assertTrue(-1 < offset < 0.1, offset)
        send(300)  # nobody listens: waits in the open port
        p = self.start()
        send(300)
        time.sleep(2.5)  # at least one copy of memory after the last packet
        p.kill()
        p.wait()
        p = self.start()
        time.sleep(6)
        p.send_signal(signal.SIGTERM)
        self.assertEqual(p.wait(10), 0)
        got = [x[1] for x in self.parsed('127.0.0.1')]
        self.assertEqual((len(got), len(set(got))), (sent, sent))
        with open(flow.METRICS) as f:
            self.assertIn('isp_flow_lost_records_total{source="127.0.0.1"} 0\n', f.read())


if __name__ == '__main__':
    unittest.main(verbosity=2)
