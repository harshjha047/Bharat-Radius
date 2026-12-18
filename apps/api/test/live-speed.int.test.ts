import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { RouterLiveService } from '../src/network/router-live.js';
import {
  HOST,
  roleId,
  seedNas,
  seedTenant,
  seedUser,
  signIn,
  startHarness,
  type Client,
  type Harness,
} from './harness.js';

// GET /network/live-speed?nasIds=: only routers in the caller's scope (404 otherwise), empty = all, at most 50.
let h: Harness;
let alpha: ObjectId;
let bravo: ObjectId;
let admin: Client;
let r1User: Client;
const R1 = new ObjectId();
const R2 = new ObjectId();
const N: Record<'isp' | 'r1' | 'r1live' | 'r2' | 'bravo', string> = {} as never;
const URL_ = '/api/v1/network/live-speed';

async function reseller(id: ObjectId, code: string) {
  const now = new Date();
  await h.db.collection('resellers').insertOne({
    _id: id,
    tenantId: alpha,
    parentId: null,
    ancestors: [],
    level: 1,
    code,
    name: `Reseller ${code}`,
    ownerName: 'Owner',
    creditLimitPaise: 0,
    canCreateSubResellers: true,
    status: 'active',
    version: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
    updatedBy: 'test',
  });
}

async function router(tenantId: ObjectId, ip: string, owner?: ObjectId, live = false) {
  const id = await seedNas(h, tenantId, ip);
  await h.db.collection('nas_devices').updateOne(
    { _id: id },
    {
      $set: {
        ...(owner ? { resellerId: owner, ancestors: [] } : {}),
        // Only `live` routers are polled: API login on a port where nothing listens, one monitored port.
        ...(live
          ? {
              api: { enabled: true, host: ip, port: 1, tls: false, username: 'api' },
              monitorPorts: [{ interface: 'ether1' }],
            }
          : {}),
      },
    },
  );
  return id.toHexString();
}

beforeAll(async () => {
  h = await startHarness();
  alpha = await seedTenant(h.db, 'lsalpha');
  bravo = await seedTenant(h.db, 'lsbravo');
  await reseller(R1, 'R-0101');
  await reseller(R2, 'R-0201');
  N.isp = await router(alpha, '127.0.0.51');
  N.r1 = await router(alpha, '127.0.0.52', R1);
  N.r1live = await router(alpha, '127.0.0.53', R1, true);
  N.r2 = await router(alpha, '127.0.0.54', R2);
  N.bravo = await router(bravo, '127.0.0.55');
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: alpha,
      email: 'admin@ls.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'lsalpha',
  );
  const u = await seedUser(h, {
    tenantId: alpha,
    email: 'r1@ls.in',
    type: 'reseller',
    roles: [await roleId(h.db, 'Reseller Owner')],
  });
  await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: R1 } });
  r1User = await signIn(h, u, 'lsalpha');
});
afterAll(async () => {
  await h?.close();
});

const q = (...ids: string[]) => `${URL_}?nasIds=${ids.join(',')}`;

describe('live speed router filter', () => {
  it('empty = every router in scope; choices say which ones have no live speed and why', async () => {
    const r = await admin.req('GET', `${URL_}?choices=1`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const choices = new Map(
      (r.body.choices as { id: string; monitored: boolean; reason: string | null }[]).map((c) => [c.id, c]),
    );
    expect([...choices.keys()].sort()).toEqual([N.isp, N.r1, N.r1live, N.r2].sort());
    expect(choices.get(N.isp)).toMatchObject({ monitored: false, reason: 'no monitored port' });
    expect(choices.get(N.r1live)).toMatchObject({ monitored: true, reason: null });
    expect(r.body.routers.map((x: { id: string }) => x.id)).toEqual([N.r1live]);
  });

  it('a pick narrows the poll to those routers', async () => {
    const none = await admin.req('GET', q(N.isp, N.r2));
    expect(none.status).toBe(200);
    expect(none.body.routers).toEqual([]);
    const one = await admin.req('GET', q(N.r1live));
    expect(one.body.routers.map((x: { id: string }) => x.id)).toEqual([N.r1live]);
  });

  it("ISP staff: any of the ISP's routers; another ISP's router is 404, never dropped", async () => {
    expect((await admin.req('GET', q(N.isp, N.r1, N.r2))).status).toBe(200);
    expect((await admin.req('GET', q(N.bravo))).status).toBe(404);
    expect((await admin.req('GET', q(N.isp, N.bravo))).status).toBe(404);
  });

  it("a reseller: its own routers only; a sibling's or the ISP's is 404", async () => {
    const own = await r1User.req('GET', `${q(N.r1, N.r1live)}&choices=1`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect((own.body.choices as { id: string }[]).map((c) => c.id).sort()).toEqual([N.r1, N.r1live].sort());
    expect((await r1User.req('GET', q(N.r2))).status).toBe(404);
    expect((await r1User.req('GET', q(N.isp))).status).toBe(404);
    expect((await r1User.req('GET', q(N.bravo))).status).toBe(404);
  });

  it('at most 50 ids, each 24 hex characters', async () => {
    const many = Array.from({ length: 51 }, () => new ObjectId().toHexString());
    expect((await admin.req('GET', q(...many))).status).toBe(400);
    expect((await admin.req('GET', q('not-an-id'))).status).toBe(400);
    expect((await admin.req('GET', `${URL_}?nasIds=`)).status).toBe(200);
  });

  it('the reseller app API mirror takes the same parameter and scope', async () => {
    const k = await createIntegrationClient(h.db, h.crypto, {
      tenantId: alpha,
      name: 'Drishyam',
      scopes: ['reseller'],
      ipAllow: [],
    });
    const call = (ids: string) =>
      h.app.inject({
        method: 'GET',
        url: `/api/v1/integrations/reseller/network/live-speed?nasIds=${ids}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${k.key}`,
          'x-reseller-id': R1.toHexString(),
          'x-actor-id': 'agent-1',
          'x-actor-name': 'Meera',
        },
      });
    expect((await call(N.r1)).statusCode).toBe(200);
    expect((await call(N.r2)).statusCode).toBe(404);
  });

  it('polls stay small: choices only with choices=1', async () => {
    const poll = await admin.req('GET', URL_);
    expect(poll.status).toBe(200);
    expect('choices' in poll.body).toBe(false);
    expect((await admin.req('GET', `${URL_}?choices=1`)).body.choices.length).toBeGreaterThan(0);
  });

  it('different picks over the same routers: one router poll per router per 2 s window', async () => {
    const x2 = await router(alpha, '127.0.0.56', undefined, true);
    const x3 = await router(alpha, '127.0.0.57', undefined, true);
    const svc = h.app.get(RouterLiveService);
    (svc as unknown as { routerSpeed: Map<string, unknown> }).routerSpeed.clear();
    const monitor = vi.spyOn(svc as unknown as { monitor: () => Promise<unknown> }, 'monitor');
    const polledIds = () =>
      monitor.mock.calls.map((c) => (c as unknown as [{ _id: ObjectId }])[0]._id.toHexString()).sort();
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const picks = [q(N.r1live, x2), q(x2, x3), URL_, q(x3, N.r1live)];
      const first = await Promise.all(picks.map((u) => admin.req('GET', u)));
      expect(first.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect(polledIds()).toEqual([N.r1live, x2, x3].sort());
      // Same window: answered from the per-router cache (a failed poll counts too).
      await Promise.all(picks.map((u) => admin.req('GET', u)));
      expect(monitor).toHaveBeenCalledTimes(3);
      // Next window: each router once more.
      now.mockReturnValue(t0 + 2_100);
      await Promise.all(picks.map((u) => admin.req('GET', u)));
      expect(monitor).toHaveBeenCalledTimes(6);
    } finally {
      now.mockRestore();
      monitor.mockRestore();
    }
  });
});
