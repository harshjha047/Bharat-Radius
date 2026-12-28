import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import pg from 'pg';
import writeXlsxFile, { type SheetData } from 'write-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboxDoc, SubscriberDoc } from '@isp/db-mongo';
import {
  HOST,
  roleId,
  seedSubscriber,
  seedTenant,
  seedUser,
  selectPlans,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';
import { COLUMNS, XLSX_MIME } from '../src/subscribers/excel.js';

/**
 * Free addresses of a router's Fixed pools, picked as an ordinary static IP on any plan. Synthetic data; live
 * sessions need RADIUS accounting rows (CI's PostgreSQL).
 */
const N = '/api/v1/nas';
const S = '/api/v1/subscribers';
const at = (n: number) => `203.0.113.${n}`;

describe.skipIf(!process.env.RADIUS_ADMIN_URL)('free static IPs', () => {
  let h: Harness;
  let admin: Client;
  let rUser: Client;
  let tenant: ObjectId;
  let radius: pg.Pool;
  let tid: number;
  const id: Record<string, string> = {};
  let n = 0;
  const subs = () => h.db.collection<SubscriberDoc>('subscribers');
  const doc = async (s: string) => (await subs().findOne({ _id: new ObjectId(s) }))!;
  /** A customer on the private plan, or another. */
  const customer = async (o: { plan?: string; resellerId?: string } = {}) => {
    const username = `fs-${n++}`;
    const _id = await seedSubscriber(h, tenant, username);
    await subs().updateOne(
      { _id },
      {
        $set: {
          planId: new ObjectId(o.plan ?? id.priv),
          expiresAt: new Date(Date.now() + 86_400_000),
          ...(o.resellerId ? { resellerId: new ObjectId(o.resellerId) } : {}),
        },
      },
    );
    return { s: _id.toHexString(), username };
  };
  const pick = (c: Client, s: string, staticIp: string | null) =>
    c.req('PATCH', `${S}/${s}`, { network: { staticIp } });
  const free = async (c: Client = admin, router = id.a) =>
    c.req('GET', `${N}/${router}/fixed-ips/free?limit=100`);
  const addresses = async () =>
    (await free()).body.items.map((x: { address: string }) => x.address) as string[];
  const online = (username: string, ip: string, nas = '192.0.2.21') =>
    radius.query(
      `INSERT INTO radacct (tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, framedipaddress, acctstarttime, acctupdatetime)
       VALUES ($1, 'x', $2, $3, $4, $5, now() - interval '1 hour', now())`,
      [tid, randomBytes(8).toString('hex'), username, nas, ip],
    );
  const recharge = (s: string, planId: string) =>
    admin.req(
      'POST',
      '/api/v1/recharges',
      { subscriberId: s, planId, payment: 'none' },
      { 'idempotency-key': `fs-${randomBytes(6).toString('hex')}` },
    );

  beforeAll(async () => {
    h = await startHarness();
    tenant = await seedTenant(h.db, 'freeips', HOST);
    await h.db
      .collection('tenants')
      .updateOne({ _id: tenant }, { $set: { 'features.advancedAddressing': true } });
    radius = new pg.Pool({ connectionString: process.env.RADIUS_ADMIN_URL });
    tid = (
      await radius.query<{ id: number }>(
        'INSERT INTO tenants (external_id, slug, name) VALUES ($1, $2, $2) RETURNING id',
        [tenant.toHexString(), `freeips${randomBytes(3).toString('hex')}`],
      )
    ).rows[0]!.id;
    admin = await signIn(
      h,
      await seedUser(h, {
        tenantId: tenant,
        email: 'admin@fs.in',
        roles: [await roleId(h.db, 'ISP Admin')],
        totp: true,
      }),
    );
    id.r1 = (await admin.req('POST', '/api/v1/resellers', { name: 'Fibre One', ownerName: 'Om' })).body.id;
    const u = await seedUser(h, {
      tenantId: tenant,
      email: 'owner@fs-r1.in',
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(id.r1) } });
    rUser = await signIn(h, u);
    for (const [k, name, addressType] of [
      ['priv', 'Private', 'private_dynamic'],
      ['pub', 'Public', 'public_dynamic'],
      ['fixed', 'Fixed', 'public_fixed'],
    ] as const)
      id[k] = (
        await admin.req('POST', '/api/v1/plans', {
          name,
          downloadKbps: 50_000,
          uploadKbps: 20_000,
          pricePaise: 49_900,
          addressType,
        })
      ).body.id;
    await selectPlans(h.db, [id.r1!], ['Private', 'Public', 'Fixed']);
    for (const [k, ip, resellerId] of [
      ['a', '192.0.2.21', undefined],
      // Another router of the ISP, with an address inside router a's Fixed pool.
      ['inside', at(66), undefined],
      ['r', '192.0.2.22', id.r1],
    ] as const) {
      const r = await admin.req('POST', N, {
        name: `Router ${k}`,
        ip,
        ...(resellerId ? { resellerId } : {}),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      id[k] = r.body.id;
    }
    for (const [router, name, cidr] of [
      [id.a, 'fs-a', '203.0.113.64/28'],
      [id.r, 'fs-r', '198.51.100.64/28'],
    ] as const) {
      const p = await admin.req('POST', `${N}/${router}/pools`, { name, cidr, use: 'fixed' });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      id[name] = p.body.id;
    }
    await h.db
      .collection('ip_pools')
      .updateOne({ _id: new ObjectId(id['fs-a']) }, { $set: { ownIps: [at(65)] } });
    await subs().updateOne(
      { _id: new ObjectId((await customer()).s) },
      { $set: { 'network.staticIp': at(67) } },
    );
    await online('someone-else', at(68));
  });
  afterAll(async () => {
    await radius?.end();
    await h?.close();
  });

  it('the list leaves out router addresses, given addresses and addresses in live sessions', async () => {
    const r = await free();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.hasPool).toBe(true);
    // Hosts .65 to .78: .65 and .66 are routers', .67 is given, .68 is online.
    expect(await addresses()).toEqual(Array.from({ length: 10 }, (_, i) => at(69 + i)));
    expect((await free(admin, id.inside)).body).toEqual({ items: [], hasPool: false });
  });

  it('saved as an ordinary static IP: kept at renewals and plan changes, free again when cleared', async () => {
    const { s } = await customer();
    const r = await pick(admin, s, at(69));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.network).toMatchObject({ staticIp: at(69), fixedNasId: null });
    expect(r.body.warnings).toBeUndefined();
    const last = await h.db
      .collection<OutboxDoc>('outbox')
      .findOne({ entityId: new ObjectId(s) }, { sort: { _id: -1 } });
    expect(last?.coa?.action).toBe('disconnect');
    expect(await addresses()).not.toContain(at(69));
    const pools = (await admin.req('GET', `${N}/${id.a}/pools`)).body.items;
    expect(pools[0]).toMatchObject({ name: 'fs-a', inUse: 2 });

    const kept = async (what: string) => expect((await doc(s)).network.staticIp, what).toBe(at(69));
    expect((await recharge(s, id.priv!)).status).toBe(200);
    await kept('renewal');
    expect((await admin.req('PATCH', `${S}/${s}`, { planId: id.pub })).status).toBe(200);
    await kept('plan change');
    expect((await recharge(s, id.priv!)).status).toBe(200);
    await kept('recharge onto another plan');
    expect((await admin.req('PATCH', `${S}/${s}`, { planId: id.fixed })).status).toBe(409);
    await kept('refused change onto a Public fixed plan');
    const onFixed = await recharge(s, id.fixed!);
    expect(onFixed.status, JSON.stringify(onFixed.body)).toBe(200);
    await kept('recharge onto a Public fixed plan');
    expect((await doc(s)).network).not.toHaveProperty('fixedPoolId');

    expect((await pick(admin, s, null)).status).toBe(200);
    expect((await doc(s)).network).not.toHaveProperty('staticIp');
    expect(await addresses()).toContain(at(69));
  });

  it('refused: a live session of someone else, a router, the network address; the own live address is fine', async () => {
    const { s, username } = await customer();
    for (const [ip, why] of [
      [at(68), `An online customer is using ${at(68)}`],
      [at(65), 'uses 203.0.113.65 itself'],
      [at(66), 'uses 203.0.113.66 itself'],
      [at(64), 'not an address for a customer'],
    ] as const) {
      const r = await pick(admin, s, ip);
      expect(r.status, ip).toBe(400);
      expect(r.body.error.message).toContain(why);
    }
    await online(username, at(77));
    expect(await addresses()).not.toContain(at(77));
    expect((await pick(admin, s, at(77))).status).toBe(200);
  });

  it('two people pick the same address at once: one gets it, the other changes nothing', async () => {
    const two = [await customer(), await customer()];
    const res = await Promise.all(two.map((c) => pick(admin, c.s, at(70))));
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    const i = res.findIndex((r) => r.status === 409);
    expect(res[i]!.body.error.message).toBe('This static IP is already given to another subscriber');
    const lost = await doc(two[i]!.s);
    expect(lost.network).not.toHaveProperty('staticIp');
    expect(lost.version).toBe(0);
    expect(await subs().countDocuments({ tenantId: tenant, 'network.staticIp': at(70) })).toBe(1);
  });

  it('a customer on a Public fixed plan still gets it from the Fixed IP card only', async () => {
    const { s } = await customer({ plan: id.fixed! });
    const typed = await pick(admin, s, at(71));
    expect(typed.status).toBe(400);
    expect(typed.body.error.message).toContain('Fixed IP card');
    const r = await admin.req('POST', `${S}/${s}/fixed-ip`, { nasId: id.a, address: at(71) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.network).toMatchObject({ staticIp: at(71), fixedNasId: id.a });
  });

  it('a reseller: only their own routers, and never who holds an address', async () => {
    const mine = await customer({ resellerId: id.r1! });
    expect((await free(rUser, id.a)).status).toBe(404);
    const isp = await pick(rUser, mine.s, at(72));
    expect(isp.status).toBe(400);
    expect(isp.body.error.message).toBe(`${at(72)} belongs to a router you do not manage`);
    const list = await free(rUser, id.r);
    expect(list.body.items[0].address).toBe('198.51.100.65');
    expect((await pick(rUser, mine.s, '198.51.100.65')).status).toBe(200);

    const holder = await customer();
    await subs().updateOne(
      { _id: new ObjectId(holder.s) },
      { $set: { 'network.staticIp': '198.51.100.66' } },
    );
    const taken = await pick(rUser, mine.s, '198.51.100.66');
    expect(taken.status).toBe(409);
    expect(JSON.stringify(taken.body)).not.toContain(holder.username);
    expect(JSON.stringify(taken.body)).not.toContain((await doc(holder.s)).customerNo);
  });

  it('the subscriber shows the router of the last login', async () => {
    const { s, username } = await customer();
    expect((await admin.req('GET', `${S}/${s}`)).body.nas).toBeNull();
    await online(username, '100.64.9.9');
    expect((await admin.req('GET', `${S}/${s}`)).body.nas).toMatchObject({ ip: '192.0.2.21' });
  });

  it('the import takes a free one and refuses one in a live session', async () => {
    const r = (o: Record<string, string>) => COLUMNS.map((c) => o[c.key] ?? null);
    const row = (k: number, static_ip: string) =>
      r({
        name: 'Import User',
        address_line1: 'x',
        city: 'Noida',
        state: 'UP',
        pincode: '201301',
        phone: `900000033${k}`,
        username: `fs-imp-${k}`,
        static_ip,
      });
    const file = await writeXlsxFile([
      COLUMNS.map((c) => c.key),
      row(1, at(73)),
      row(2, at(68)),
    ] as SheetData).toBuffer();
    const res = await admin.req('POST', `${S}/import?dryRun=true`, file, {
      'content-type': XLSX_MIME,
      'x-file-name': 'list.xlsx',
    });
    expect(res.body.errors, JSON.stringify(res.body)).toEqual([
      { row: 3, column: 'static_ip', message: `An online customer is using ${at(68)}` },
    ]);
  });
});
