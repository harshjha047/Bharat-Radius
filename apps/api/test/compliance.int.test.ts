import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ObjectId } from 'mongodb';
import pg from 'pg';
import readXlsxFile from 'read-excel-file/node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  roleId,
  seedNas,
  seedSubscriber,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';
import { NAT_HEADER, SESSION_HEADER } from '../src/compliance/logs.js';

let h: Harness;
let pgAdmin: pg.Pool;
let admin: Client;
let support: Client;
let other: Client;
let sub: ObjectId;
let vlanSub: ObjectId;
const run = randomBytes(3).toString('hex');
const user = `nat-${run}`;
const vlanUser = `vlan-${run}`;
const oct = Number.parseInt(run.slice(0, 2), 16);
const routerIp = `198.19.${oct}.1`;
const otherRouter = `198.19.${oct}.2`;
const pub = `203.0.${oct}.9`;
const at = new Date(Date.now() - 3600_000);
const lastNat = new Date(Math.floor(at.getTime() / 1000) * 1000);
const iso = (d: Date) => d.toISOString().replace('Z', '+00:00');

const line = (t: Date, router: string, ifc: string, priv: string, pport: number, pubPort: number) =>
  `${iso(t)} ${router} firewall,info ISPNAT srcnat: in:${ifc} out:ether1, src-mac 0c:aa:bb:cc:dd:ee, proto TCP (SYN), ` +
  `${priv}:${pport}->142.250.1.1:443, NAT (${priv}:${pport}->${pub}:${pubPort})->142.250.1.1:443, len 60`;

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'natarch-'));
  const day = at.toISOString().slice(0, 10);
  mkdirSync(join(root, routerIp));
  mkdirSync(join(root, otherRouter));
  writeFileSync(
    join(root, routerIp, `${day}.log.gz`),
    gzipSync(
      [
        line(at, routerIp, `<pppoe-${user}>`, '100.67.0.10', 51515, 40001),
        line(new Date(at.getTime() + 2000), routerIp, 'vlan20', '192.168.20.7', 5000, 40002),
        line(new Date(at.getTime() + 3 * 3600_000), routerIp, `<pppoe-${user}>`, '100.67.0.10', 1, 40001),
      ].join('\n') + '\n',
    ),
  );
  writeFileSync(join(root, routerIp, '.last'), '');
  utimesSync(join(root, routerIp, '.last'), lastNat, lastNat);
  // Another ISP's router: must never show up.
  writeFileSync(
    join(root, otherRouter, `${day}.log`),
    line(at, otherRouter, '<pppoe-x>', '100.67.9.9', 1, 40001) + '\n',
  );

  h = await startHarness({ NAT_ARCHIVE_DIR: root });
  pgAdmin = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
  const t = await seedTenant(h.db, `nat${run}`, 'new.example.test');
  const t2 = await seedTenant(h.db, `natb${run}`);
  sub = await seedSubscriber(h, t, user);
  vlanSub = await seedSubscriber(h, t, vlanUser);
  await h.db
    .collection('subscribers')
    .updateMany(
      { _id: { $in: [sub, vlanSub] } },
      { $set: { createdAt: new Date(at.getTime() - 86_400_000) } },
    );
  admin = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 'a@n.in', roles: [await roleId(h.db, 'ISP Admin')], totp: true }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 's@n.in', roles: [await roleId(h.db, 'Support')] }),
  );
  other = await signIn(
    h,
    await seedUser(h, {
      tenantId: t2,
      email: 'a@m.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    `natb${run}`,
  );
  const tid = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [t.toHexString(), `nat${run}`],
    )
  ).rows[0]!.id;
  const tid2 = (
    await pgAdmin.query<{ id: number }>(
      'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
      [t2.toHexString(), `natb${run}`],
    )
  ).rows[0]!.id;
  await pgAdmin.query(
    "INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-N', 'secret-1234567')",
    [tid, routerIp],
  );
  await pgAdmin.query(
    "INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-B', 'secret-1234567')",
    [tid2, otherRouter],
  );
  // The VLAN customer is identified through its RADIUS session (private IP on that router at that time).
  await pgAdmin.query(
    `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, framedipaddress)
     VALUES ($1, 'x', $2, $3, $4, $5::timestamptz - interval '1 hour', now(), '192.168.20.7')`,
    [tid, randomBytes(8).toString('hex'), vlanUser, routerIp, at.toISOString()],
  );
});
afterAll(async () => {
  await pgAdmin?.end();
  await h?.close();
});

const q = (o: Record<string, string | number>) =>
  `/api/v1/compliance/nat-lookup?${new URLSearchParams(Object.entries(o).map(([k, v]): [string, string] => [k, String(v)])).toString()}`;

describe('NAT lookup', () => {
  it('public IP + port + time → the PPPoE customer, with router name; audited', async () => {
    const r = await admin.req('GET', q({ ip: pub, port: 40001, at: at.toISOString() }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ configured: true, truncated: false });
    expect(r.body.hits).toHaveLength(1);
    expect(r.body.hits[0]).toMatchObject({
      router: routerIp,
      routerName: 'POP-N',
      privateIp: '100.67.0.10',
      publicPort: 40001,
      username: user,
      subscriber: { id: sub.toHexString() },
    });
    await vi.waitFor(async () =>
      expect(await h.db.collection('audit_logs').countDocuments({ action: 'compliance.nat_lookup' })).toBe(1),
    );
  });

  it('without a port: every translation in the window; a VLAN customer is found through RADIUS', async () => {
    const r = await admin.req('GET', q({ ip: pub, at: at.toISOString(), windowMins: 2 }));
    expect(r.body.hits.map((x: { username: string }) => x.username)).toEqual([user, vlanUser]);
    expect(r.body.hits[1].subscriber).toMatchObject({ id: vlanSub.toHexString() });
  });

  it("another ISP sees only its own routers' logs; staff without the permission are refused", async () => {
    const r = await other.req('GET', q({ ip: pub, port: 40001, at: at.toISOString() }));
    expect(r.body.hits.map((x: { router: string }) => x.router)).toEqual([otherRouter]);
    expect((await support.req('GET', q({ ip: pub, at: at.toISOString() }))).status).toBe(403);
  });
});

describe('access log (who viewed a customer)', () => {
  it('records each view of a customer record and lists it for audit.view', async () => {
    expect((await support.req('GET', `/api/v1/subscribers/${sub.toHexString()}`)).status).toBe(200);
    await support.req('GET', `/api/v1/subscribers/${sub.toHexString()}/sessions`);
    await vi.waitFor(async () =>
      expect(await h.db.collection('access_logs').countDocuments({ 'entity.id': sub.toHexString() })).toBe(2),
    );
    const r = await admin.req('GET', `/api/v1/subscribers/${sub.toHexString()}/access-log`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.map((x: { route: string }) => x.route)).toEqual([
      'GET /api/v1/subscribers/:id/sessions',
      'GET /api/v1/subscribers/:id',
    ]);
    expect(r.body.items[0].actor).toMatchObject({ name: 's' });
    expect((await support.req('GET', `/api/v1/subscribers/${sub.toHexString()}/access-log`)).status).toBe(
      403,
    );
  });
});

const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const dmy = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
const logs = (o: Record<string, string | number>, path = '/api/v1/compliance/logs') =>
  `${path}?${new URLSearchParams(Object.entries(o).map(([k, v]): [string, string] => [k, String(v)])).toString()}`;

describe('compliance logs page (session + NAT, preview and Excel download)', () => {
  const today = istDay(new Date());
  const yesterday = istDay(new Date(Date.now() - 86_400_000));
  const started = new Date(Date.now() - 26 * 3600_000);
  const stopped = new Date(Date.now() - 2 * 3600_000);

  beforeAll(async () => {
    const tid = (await pgAdmin.query<{ id: number }>('SELECT id FROM tenants WHERE slug = $1', [`nat${run}`]))
      .rows[0]!.id;
    // A finished session that spans yesterday and today, and one still online.
    await pgAdmin.query(
      `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime,
                            acctstoptime, acctsessiontime, acctinputoctets, acctoutputoctets, framedipaddress, callingstationid)
       VALUES ($1, 's1', $2, $3, $4, $5, $6, $6, 86400, 1048576, 9437184, '100.67.0.10', '24-94-93-1f-6f-0f'),
              ($1, 's2', $7, $3, $4, $6, now(), NULL, 0, 0, 0, '100.67.0.11', '24:94:93:1F:6F:0F')`,
      [
        tid,
        randomBytes(8).toString('hex'),
        user,
        routerIp,
        started.toISOString(),
        stopped.toISOString(),
        randomBytes(8).toString('hex'),
      ],
    );
  });

  it('session preview: customer details, MAC normalised, filters; audited', async () => {
    const r = await admin.req(
      'GET',
      logs({ type: 'session', from: yesterday, to: today, username: user.toUpperCase() }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ type: 'session', total: 2, overLimit: false });
    expect(r.body.sessions[1]).toMatchObject({
      username: user,
      name: 'Seeded Subscriber',
      phone: '+919812345678',
      mac: '24:94:93:1F:6F:0F',
      framedIp: '100.67.0.10',
      nasIp: routerIp,
      minutes: 1440,
      volumeMb: 10,
      reseller: null,
      lco: null,
    });
    expect(r.body.sessions[0].end).toBeNull();
    const byIp = await admin.req(
      'GET',
      logs({ type: 'session', from: yesterday, to: today, ip: '100.67.0.11' }),
    );
    expect(byIp.body.total).toBe(1);
    const byMac = await admin.req(
      'GET',
      logs({ type: 'session', from: yesterday, to: today, mac: '249493-1f6f0f' }),
    );
    expect(byMac.body.total).toBe(2);
    await vi.waitFor(async () =>
      expect(
        await h.db.collection('audit_logs').countDocuments({ action: 'compliance.logs_preview' }),
      ).toBeGreaterThanOrEqual(3),
    );
  });

  it('session Excel: template columns, one sheet per IST day (newest first), session on each day it ran', async () => {
    const r = await admin.req(
      'GET',
      logs({ type: 'session', from: yesterday, to: today, username: user }, '/api/v1/compliance/logs/export'),
    );
    expect(r.status).toBe(200);
    const sheets = await readXlsxFile(r.raw);
    expect(sheets.map((x) => x.sheet)).toEqual([dmy(today), dmy(yesterday)]);
    const t = sheets[0]!.data;
    const y = sheets[1]!.data;
    expect(t[0]).toEqual([...SESSION_HEADER]);
    expect(y[0]).toEqual([...SESSION_HEADER]);
    // Still online → today; ran 26 h → 2 h ago → always touches yesterday.
    expect(t.slice(1).map((x) => x[4])).toContain('100.67.0.11');
    expect(y.slice(1).map((x) => x[4])).toContain('100.67.0.10');
    const finished = y.find((x) => x[4] === '100.67.0.10')!;
    expect(finished[0]).toBe(user);
    expect(finished[2]).toBe(9812345678);
    expect(finished[3]).toBe('24:94:93:1F:6F:0F');
    expect(finished[8]).toBeInstanceOf(Date);
    expect(finished[9]).toBeInstanceOf(Date);
    await vi.waitFor(async () =>
      expect(await h.db.collection('audit_logs').countDocuments({ action: 'compliance.logs_export' })).toBe(
        1,
      ),
    );
  });

  it('NAT preview and Excel: DoT columns, only this ISP, filters, missing days listed', async () => {
    const from = istDay(new Date(Date.now() - 3 * 86_400_000));
    const r = await admin.req('GET', logs({ type: 'nat', from, to: today, natIp: pub }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // The third line is in the future (3 h after `at`), the other router belongs to another ISP.
    expect(r.body.nat.map((x: { src: string }) => x.src)).toEqual(['100.67.0.10:51515', '192.168.20.7:5000']);
    expect(r.body.nat[0]).toMatchObject({
      protocol: 'TCP',
      dst: '142.250.1.1:443',
      nat: `${pub}:40001`,
      router: routerIp,
      username: user,
    });
    expect(r.body.nat[0].at).toMatch(/\+05:30$/);
    expect(r.body.natMissingDays).toContain(from);
    const one = await admin.req(
      'GET',
      logs({ type: 'nat', from, to: today, srcIp: '192.168.20.7', protocol: 'TCP' }),
    );
    expect(one.body.total).toBe(1);

    const x = await admin.req(
      'GET',
      logs({ type: 'nat', from, to: today, natPort: 40001 }, '/api/v1/compliance/logs/export'),
    );
    expect(x.status).toBe(200);
    const sheets = await readXlsxFile(x.raw);
    expect(sheets).toHaveLength(4);
    const rows = sheets.flatMap((s) => s.data.slice(1));
    expect(sheets[0]!.data[0]).toEqual([...NAT_HEADER]);
    expect(rows).toEqual([
      [
        expect.stringMatching(/\+05:30$/),
        null, // an old line has no end
        '100.67.0.10',
        51515,
        pub,
        40001,
        '142.250.1.1',
        443,
        'POP-N',
        user,
        `C${user}`,
        'Seeded Subscriber',
        9812345678,
        'x, Delhi, Delhi, 110001',
        null,
      ],
    ]);
  });

  it('last NAT log per router: every router of this ISP, "never" as null; same permission as the page', async () => {
    const tenantId = (await h.db.collection('tenants').findOne({ slug: `nat${run}` }))!._id;
    const otherTenant = (await h.db.collection('tenants').findOne({ slug: `natb${run}` }))!._id;
    const quiet = `198.19.${oct}.3`;
    await seedNas(h, tenantId, routerIp);
    await seedNas(h, tenantId, quiet);
    const gone = await seedNas(h, tenantId, `198.19.${oct}.4`);
    await h.db.collection('nas_devices').updateOne({ _id: gone }, { $set: { status: 'deleted' } });
    await seedNas(h, otherTenant, otherRouter);
    const url = '/api/v1/compliance/nat-routers';
    const r = await admin.req('GET', url);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.configured).toBe(true);
    const seen = new Map(
      r.body.items.map((x: { ip: string; lastNatLogAt: string | null }) => [x.ip, x.lastNatLogAt]),
    );
    expect([...seen.keys()].sort()).toEqual([routerIp, quiet]);
    expect(seen.get(quiet)).toBeNull();
    expect(seen.get(routerIp)).toBe(lastNat.toISOString());
    expect((await other.req('GET', url)).body.items.map((x: { ip: string }) => x.ip)).toEqual([otherRouter]);
    expect((await support.req('GET', url)).status).toBe(403);
  });

  it('limits: dates checked, other ISPs see nothing of ours, staff without the permission are refused', async () => {
    const old = istDay(new Date(Date.now() - 40 * 86_400_000));
    expect((await admin.req('GET', logs({ type: 'session', from: old, to: today }))).status).toBe(400);
    expect(
      (
        await admin.req(
          'GET',
          logs({ type: 'nat', from: istDay(new Date(Date.now() - 9 * 86_400_000)), to: today }),
        )
      ).status,
    ).toBe(400);
    expect((await admin.req('GET', logs({ type: 'session', from: today, to: yesterday }))).status).toBe(400);
    const theirs = await other.req('GET', logs({ type: 'session', from: yesterday, to: today }));
    expect(theirs.body.total).toBe(0);
    expect((await support.req('GET', logs({ type: 'session', from: yesterday, to: today }))).status).toBe(
      403,
    );
    expect(
      (
        await support.req(
          'GET',
          logs({ type: 'nat', from: today, to: today }, '/api/v1/compliance/logs/export'),
        )
      ).status,
    ).toBe(403);
  });
});

describe('connection records from Traffic Flow (IPFIX)', () => {
  const R = `198.19.${oct}.8`;
  const PUB = `203.0.${oct}.80`;
  const OWN = `203.0.${oct}.81`;
  const t0 = new Date(Math.floor(Date.now() / 1000) * 1000 - 5 * 3600_000);
  const sec = (n: number) => new Date(t0.getTime() + n * 1000);
  const ist = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().replace('Z', '+05:30');
  const flow = (from: number, to: number, a: string, b: string, c: string, tail = '') =>
    `${ist(sec(from))} ${R} ISPFLOW TCP NAT (${a}->${b})->${c} end ${ist(sec(to))} bytes 1500${tail}`;
  const clock = (d: Date) => ist(d).slice(11, 19);
  const search = (o: Record<string, string | number>, path?: string) => {
    const { from = 0, to = 0, ...rest } = o as Record<string, number>;
    return admin.req(
      'GET',
      logs(
        {
          type: 'nat',
          from: istDay(sec(from)),
          fromTime: clock(sec(from)),
          to: istDay(sec(to)),
          toTime: clock(sec(to)),
          nasIp: R,
          ...rest,
        },
        path,
      ),
    );
  };
  const names = (r: { body: Record<string, any> }) =>
    r.body.nat.map((x: { customer: { username: string } | null }) => x.customer?.username ?? null);
  const ids: Record<string, ObjectId> = {};

  beforeAll(async () => {
    const root = h.config.NAT_ARCHIVE_DIR!;
    mkdirSync(join(root, R));
    writeFileSync(
      join(root, R, `${istDay(new Date())}.flow.log`),
      [
        // Two customers behind one public IP, at the same time, to the same place.
        flow(100, 160, '100.67.1.1:5000', `${PUB}:30001`, '192.0.2.1:443'),
        flow(100, 160, '100.67.1.2:5000', `${PUB}:30002`, '192.0.2.1:443'),
        // The first private IP belongs to another customer an hour later.
        flow(3700, 3760, '100.67.1.1:5000', `${PUB}:30001`, '192.0.2.1:443'),
        // Nobody was logged in with it then.
        flow(2000, 2060, '100.67.1.1:5000', `${PUB}:30001`, '192.0.2.1:443'),
        // Customers with their own public IP: one connection out, one in.
        flow(100, 160, `${OWN}:6000`, `${OWN}:6000`, '192.0.2.1:443'),
        flow(200, 260, '192.0.2.77:41000', '192.0.2.77:41000', `${OWN}:8443`),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(root, R, '.open'),
      `# {}\n${flow(3800, 3900, '100.67.1.1:7000', `${PUB}:30007`, '192.0.2.1:443', ' running')}\n`,
    );
    const tenantId = (await h.db.collection('tenants').findOne({ slug: `nat${run}` }))!._id;
    const tid = (await pgAdmin.query<{ id: number }>('SELECT id FROM tenants WHERE slug = $1', [`nat${run}`]))
      .rows[0]!.id;
    await pgAdmin.query(
      "INSERT INTO nas (tenant_id, nasname, shortname, secret) VALUES ($1, $2, 'POP-F', 'secret-1234567')",
      [tid, R],
    );
    const session = (u: string, address: string, from: number, to: number | null) =>
      pgAdmin.query(
        `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime, framedipaddress)
         VALUES ($1, 'f', $2, $3, $4, $5, now(), $6, $7)`,
        [tid, randomBytes(8).toString('hex'), u, R, sec(from), to === null ? null : sec(to), address],
      );
    for (const k of ['anu', 'bala', 'own', 'chitra'])
      ids[k] = await seedSubscriber(h, tenantId, `${k}-${run}`);
    await h.db
      .collection('subscribers')
      .updateMany({ _id: { $in: Object.values(ids) } }, { $set: { createdAt: sec(-86_400) } });
    await h.db.collection('subscribers').updateOne(
      { _id: ids.anu! },
      {
        $set: {
          name: 'Test Anu',
          email: 'anu@example.test',
          customerNo: `Cold-${run}`,
          deletedAt: sec(3000),
        },
        $rename: { username: 'deletedUsername' },
      },
    );
    // The username of the deleted customer was given to a new one.
    const again = await seedSubscriber(h, tenantId, `anu-${run}`);
    await h.db
      .collection('subscribers')
      .updateOne({ _id: again }, { $set: { name: 'Another Anu', createdAt: sec(3100) } });
    await session(`anu-${run}`, '100.67.1.1', 0, 1000);
    await session(`bala-${run}`, '100.67.1.2', 0, null);
    await session(`chitra-${run}`, '100.67.1.1', 3600, null);
    await session(`own-${run}`, OWN, 0, null);
    // A login that never got its end (router lost power long ago), older than anu's and with the same address.
    await session(`bala-${run}`, '100.67.1.1', -7200, null);
  });

  it('public IP, port and exact time: the customer logged in at that moment', async () => {
    const one = await search({ natIp: PUB, natPort: 30001, from: 130, to: 130 } as never);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.nat).toEqual([
      {
        at: ist(sec(100)),
        end: ist(sec(160)),
        open: false,
        bytes: 1500,
        router: R,
        routerName: 'POP-F',
        protocol: 'TCP',
        src: '100.67.1.1:5000',
        nat: `${PUB}:30001`,
        dst: '192.0.2.1:443',
        username: `anu-${run}`,
        customer: {
          username: `anu-${run}`,
          id: ids.anu!.toHexString(),
          customerNo: `Cold-${run}`,
          name: 'Test Anu',
          phone: '+919812345678',
          address: 'x, Delhi, Delhi, 110001',
          email: 'anu@example.test',
        },
      },
    ]);
    expect(names(await search({ natIp: PUB, natPort: 30002, from: 130, to: 130 } as never))).toEqual([
      `bala-${run}`,
    ]);
    expect(names(await search({ natIp: PUB, natPort: 30001, from: 3720, to: 3720 } as never))).toEqual([
      `chitra-${run}`,
    ]);
    // A second too early, a second too late.
    expect(names(await search({ natIp: PUB, natPort: 30001, from: 90, to: 99 } as never))).toEqual([]);
    expect(names(await search({ natIp: PUB, natPort: 30001, from: 161, to: 170 } as never))).toEqual([]);
  });

  it('nobody logged in with that address then: the connection without a customer, never a guess', async () => {
    const r = await search({ natIp: PUB, natPort: 30001, from: 2030, to: 2030 } as never);
    expect(r.body.nat).toHaveLength(1);
    expect(r.body.nat[0]).toMatchObject({ username: null, customer: null });
  });

  it('a customer with their own public IP is the source, also when the connection came from outside', async () => {
    const out = await search({ natIp: OWN, natPort: 6000, from: 130, to: 130 } as never);
    expect(names(out)).toEqual([`own-${run}`]);
    const into = await search({ natIp: OWN, natPort: 8443, from: 230, to: 230 } as never);
    expect(into.body.nat[0]).toMatchObject({
      src: `${OWN}:8443`,
      nat: `${OWN}:8443`,
      dst: '192.0.2.77:41000',
    });
    expect(names(into)).toEqual([`own-${run}`]);
    // Without a filter too.
    const all = await search({ from: 230, to: 230 });
    expect(all.body.nat[0]).toMatchObject({ src: `${OWN}:8443`, username: `own-${run}` });
  });

  it('a connection that is still open is found, without an end time', async () => {
    const r = await search({ natIp: PUB, natPort: 30007, from: 4000, to: 4000 } as never);
    expect(r.body.nat[0]).toMatchObject({ open: true, end: null, username: `chitra-${run}` });
  });

  it('"Who had an IP" on the Sessions page finds the new records as well', async () => {
    const r = await admin.req('GET', q({ ip: PUB, port: 30001, at: sec(150).toISOString(), windowMins: 1 }));
    expect(r.body.hits).toHaveLength(1);
    expect(r.body.hits[0]).toMatchObject({ username: `anu-${run}`, subscriber: { name: 'Test Anu' } });
  });

  it('Excel in the order DoT asks for, then router and customer', async () => {
    const x = await search({ natIp: PUB, from: 0, to: 4000 } as never, '/api/v1/compliance/logs/export');
    expect(x.status).toBe(200);
    const rows = (await readXlsxFile(x.raw)).flatMap((s, i) => (i ? s.data.slice(1) : s.data));
    expect(rows[0]).toEqual([
      'Start Time',
      'End Time',
      'Source IP',
      'Source Port',
      'Translated IP',
      'Translated Port',
      'Destination IP',
      'Destination Port',
      'Router',
      'Username',
      'Customer Number',
      'Name',
      'Phone',
      'Address',
      'Email',
    ]);
    const row = (port: number, start: number) => rows.find((c) => c[5] === port && c[0] === ist(sec(start)));
    expect(row(30001, 100)).toEqual([
      ist(sec(100)),
      ist(sec(160)),
      '100.67.1.1',
      5000,
      PUB,
      30001,
      '192.0.2.1',
      443,
      'POP-F',
      `anu-${run}`,
      `Cold-${run}`,
      'Test Anu',
      9812345678,
      'x, Delhi, Delhi, 110001',
      'anu@example.test',
    ]);
    expect(row(30001, 2000)!.slice(8)).toEqual(['POP-F', 'Not found', null, null, null, null, null]);
    expect(rows).toHaveLength(6);
  });

  it('refuses an end before the start', async () => {
    expect((await search({ from: 130, to: 120 })).status).toBe(400);
  });
});
