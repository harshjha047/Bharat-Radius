import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { RouterSetupService } from '../src/network/router-setup.js';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;

const RADIUS_IP = '198.51.100.5';
/** A router configured by hand: no isp-radius comments, no setup marks. */
const manualRadius = [
  {
    address: RADIUS_IP,
    service: 'ppp',
    'authentication-port': '1812',
    'accounting-port': '1813',
    disabled: 'false',
  },
];
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const doc = (id: string) => col().findOne({ _id: new ObjectId(id) });
const svc = () => h.app.get(RouterSetupService);
const step = (body: Record<string, any>, key: string) =>
  (body.steps as { key: string; state: string; detail: string | null }[]).find((x) => x.key === key);
const check = (body: Record<string, any>, key: string) =>
  (body.checks as { key: string; state: string; detail: string }[]).find((x) => x.key === key);
/** The workers' answer to the queued test CoA (the workers do not run in these tests). */
const answerProbe = (id: string, result: 'ack' | 'nak' | 'timeout') =>
  col().updateOne(
    { _id: new ObjectId(id) },
    { $set: { 'coaProbe.at': new Date(Date.now() + 1000), 'coaProbe.result': result } },
  );
const unlimit = (id: string) => col().updateOne({ _id: new ObjectId(id) }, { $unset: { verifyAt: '' } });

/** A router with the saved API login an admin entered by hand (plain api, custom port), as in production. */
async function manualRouter(name: string, ip: string, port: number, password = 'secret') {
  const n = await admin.req('POST', '/api/v1/nas', { name, ip });
  expect(n.status, JSON.stringify(n.body)).toBe(201);
  const id: string = n.body.id;
  const put = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
    enabled: true,
    host: '127.0.0.1',
    port,
    tls: false,
    username: 'panel',
    password,
    monitorPorts: [],
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return { id, secret: n.body.radiusSecret as string };
}

/** An automatic attempt that failed: the router could not verify the panel's HTTPS certificate (expired, no report). */
async function failedAttempt(id: string, autoVerify = false) {
  const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  const attemptId = (await doc(id))!.setup!.attemptId!;
  const past = new Date(Date.now() - 3 * 3_600_000);
  await col().updateOne(
    { _id: new ObjectId(id) },
    {
      $set: {
        'setup.issuedAt': past,
        'setup.expiresAt': new Date(past.getTime() + 15 * 60_000),
        ...(autoVerify
          ? {
              'setup.issuedAt': new Date(Date.now() - 60_000),
              'setup.autoVerify': {
                attemptId,
                reason: 'no-report',
                state: 'scheduled',
                tries: 0,
                nextAt: new Date(Date.now() + 3_600_000),
              },
            }
          : {}),
      },
      ...(autoVerify ? {} : { $unset: { 'setup.tokenHash': '', 'setup.autoVerify': '' } }),
    },
  );
  return attemptId;
}

beforeAll(async () => {
  h = await startHarness({ RADIUS_PUBLIC_HOST: RADIUS_IP, ROUTER_API_SOURCE_IPS: '192.0.2.10' });
  const t = await seedTenant(h.db, 'manual', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: t,
      email: 'admin@manual.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 'sup@manual.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const o = await seedTenant(h.db, 'othermanual');
  otherAdmin = await signIn(
    h,
    await seedUser(h, {
      tenantId: o,
      email: 'admin@othermanual.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'othermanual',
  );
});
afterAll(() => h?.close());

describe('manual router configuration verification', () => {
  it('v6 router on plain api with a custom port passes after a failed automatic attempt; read-only; no secrets out', async () => {
    const f = await fakeRouterOs({ radiusRows: manualRadius });
    try {
      const { id, secret } = await manualRouter('CCR1036-Manual', '203.0.113.130', f.port);
      const attemptId = await failedAttempt(id);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({
        setupAttempt: 'expired',
        configMethod: 'none',
        manualVerification: 'none',
      });
      expect((await support.req('POST', `/api/v1/nas/${id}/setup/manual-verify`)).status).toBe(403);

      const before = await doc(id);
      f.calls.length = 0;
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      expect(v.body).toMatchObject({ state: 'checking', routerOs: '6.49.20 (long-term)' });
      for (const k of ['api', 'radius', 'services', 'ppp-aaa', 'coa-config'])
        expect(check(v.body, k)?.state, k).toBe('ok');
      expect(check(v.body, 'coa')?.state).toBe('pending');
      // Unencrypted is described as such, never as secure.
      expect(v.body.connection).toEqual({ port: f.port, tls: false, security: 'api, unencrypted' });
      // Read-only on the router: login and print commands only; the secret column is not requested.
      expect(f.calls.every((c) => c[0] === '/login' || c[0]!.endsWith('/print'))).toBe(true);
      expect(f.calls.find((c) => c[0] === '/radius/print')?.join(' ')).not.toContain('secret');
      // The saved login and setup history are untouched; a test CoA for this run is queued.
      const after = await doc(id);
      expect(after?.api).toEqual(before?.api);
      expect(after?.setup?.attemptId).toBe(attemptId);
      expect(after?.coaProbe?.attemptId).toBe(`manual:${after?.manualConfig?.id}`);
      expect(
        await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
      ).toBe(1);

      let st = await admin.req('GET', `/api/v1/nas/${id}/setup/status`);
      expect(st.body).toMatchObject({ waiting: true, manual: { state: 'checking' } });
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.manualVerification).toBe('checking');

      await answerProbe(id, 'nak');
      st = await admin.req('GET', `/api/v1/nas/${id}/setup/status`);
      expect(st.body.method).toBe('manual');
      expect(st.body.manual).toMatchObject({ state: 'verified', method: 'manual' });
      expect(st.body.manual.checks.find((c: { key: string }) => c.key === 'coa').state).toBe('ok');
      // The automatic attempt keeps its own (expired) status, kept as history; it no longer judges the router.
      expect(st.body.attempt).toMatchObject({ state: 'expired', superseded: true });
      expect(step(st.body, 'script')).toMatchObject({ state: 'skip' });
      expect(step(st.body, 'coa')).toMatchObject({ state: 'ok' });
      // Never presented as having passed automatic onboarding.
      expect(st.body.configured).toBe(false);
      expect(st.body.completedAt).toBeNull();
      expect((await doc(id))?.setup?.completedAt).toBeUndefined();
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({
        configMethod: 'manual',
        manualVerification: 'verified',
        setupAttempt: 'expired',
        setupAttemptSuperseded: true,
      });
      expect((await doc(id))?.manualConfig).toMatchObject({ state: 'verified' });

      const audit = await h.db.collection('audit_logs').find({ 'entity.id': id }).toArray();
      expect(audit.some((a) => a.action === 'nas.manual_verify')).toBe(true);
      expect(audit.filter((a) => a.action === 'nas.manual_verify_result')).toHaveLength(1);
      const out = JSON.stringify([v.body, st.body, audit]);
      expect(out).not.toContain(secret);
      expect(out).not.toContain('"secret"');

      // A later run that fails keeps the method; its verification status is failed.
      await unlimit(id);
      f.setPppAaa({ 'use-radius': 'true', accounting: 'false', 'interim-update': '5m' });
      const bad = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(bad.body).toMatchObject({ state: 'failed', method: 'manual' });
      expect(bad.body.lastVerifiedAt).not.toBeNull();
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({
        configMethod: 'manual',
        manualVerification: 'failed',
      });
    } finally {
      await f.close();
    }
  });

  it('incorrect configuration is never verified, and no test CoA is sent', async () => {
    const f = await fakeRouterOs({
      radiusRows: [{ ...manualRadius[0]!, address: '203.0.113.250' }],
      pppAaa: { 'use-radius': 'false', accounting: 'true', 'interim-update': '5m' },
      coaAccept: false,
    });
    try {
      const { id } = await manualRouter('Manual-Wrong', '203.0.113.131', f.port);
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(v.body.state).toBe('failed');
      expect(check(v.body, 'radius')?.state).toBe('fail');
      expect(check(v.body, 'coa-config')?.state).toBe('fail');
      expect(check(v.body, 'coa')?.state).toBe('skip');
      expect((await doc(id))?.coaProbe).toBeUndefined();
      // Wrong PPP AAA with a correct RADIUS entry fails too.
      await unlimit(id);
      f.setRadiusRows(manualRadius);
      const v2 = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
      expect(v2.body.state).toBe('failed');
      expect(check(v2.body, 'ppp-aaa')?.state).toBe('fail');
      const n = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(n).toMatchObject({ configMethod: 'none', manualVerification: 'failed' });
    } finally {
      await f.close();
    }
  });

  it('reports an unreachable API and a CoA that is not answered', async () => {
    const f = await fakeRouterOs({ radiusRows: manualRadius });
    const closed = f.port;
    await f.close();
    const { id } = await manualRouter('Manual-Offline', '203.0.113.132', closed);
    const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
    expect(v.status).toBe(201);
    expect(v.body.state).toBe('failed');
    expect(check(v.body, 'api')?.state).toBe('fail');
    expect(check(v.body, 'radius')?.state).toBe('skip');
    expect(v.body.message).toMatch(/could not log in/);
    expect((await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`)).status).toBe(429);

    const g = await fakeRouterOs({ radiusRows: manualRadius });
    try {
      const { id: id2 } = await manualRouter('Manual-NoCoa', '203.0.113.133', g.port);
      expect((await admin.req('POST', `/api/v1/nas/${id2}/setup/manual-verify`)).body.state).toBe('checking');
      await answerProbe(id2, 'timeout');
      const st = (await admin.req('GET', `/api/v1/nas/${id2}/setup/status`)).body;
      expect(st.manual.state).toBe('failed');
      expect(st.manual.message).toMatch(/did not answer the test CoA/);
      expect(st.method).toBe('none');
    } finally {
      await g.close();
    }
  });

  it('a delayed automatic verification cannot overwrite a manual result', async () => {
    const f = await fakeRouterOs({ radiusRows: manualRadius });
    try {
      const { id } = await manualRouter('Manual-Race', '203.0.113.134', f.port);
      const attemptId = await failedAttempt(id, true);
      // The router even carries this attempt's mark, so automatic verification would otherwise confirm it.
      f.setRadiusRows([{ ...manualRadius[0]!, comment: `isp-radius primary a=${attemptId}` }]);
      expect((await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`)).body.state).toBe('checking');
      const probe = (await doc(id))!.coaProbe!;
      expect((await doc(id))?.setup?.autoVerify).toMatchObject({ state: 'failed' });

      // Due again (e.g. a stale schedule): never claimed, nothing written.
      await col().updateOne(
        { _id: new ObjectId(id) },
        { $set: { 'setup.autoVerify.state': 'scheduled', 'setup.autoVerify.nextAt': new Date(0) } },
      );
      await svc().runDue();
      let d = await doc(id);
      expect(d?.setup?.autoVerify?.tries).toBe(0);
      expect(d?.setup?.completedAt).toBeUndefined();
      expect(d?.coaProbe).toEqual(probe);

      // A job claimed before the manual run started: its writes are dropped.
      await col().updateOne(
        { _id: new ObjectId(id) },
        { $set: { 'setup.autoVerify.state': 'running', 'setup.autoVerify.claimId': 'old' } },
      );
      // The snapshot it claimed predates the manual run.
      const stale = (await doc(id))!;
      delete stale.manualConfig;
      await (svc() as unknown as { autoOne(n: NasDeviceDoc, claimId: string): Promise<void> }).autoOne(
        stale,
        'old',
      );
      d = await doc(id);
      expect(d?.setup?.completedAt).toBeUndefined();
      expect(d?.setup?.configCheck).toBeUndefined();
      expect(d?.setup?.autoVerify?.state).toBe('running');
      expect(d?.coaProbe).toEqual(probe);

      await answerProbe(id, 'nak');
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st).toMatchObject({ method: 'manual', manual: { state: 'verified' }, completedAt: null });
      expect(st.attempt.superseded).toBe(true);
      // Re-test does not confirm the superseded attempt either.
      await unlimit(id);
      const rt = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(rt.body.confirmed).toBe(false);
      expect((await doc(id))?.setup?.completedAt).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it('an obsolete automatic attempt can be cancelled; its history is kept; a confirmed one cannot', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'Manual-Cancel', ip: '203.0.113.135' });
    const id: string = n.body.id;
    expect((await admin.req('POST', `/api/v1/nas/${id}/setup/cancel`)).status).toBe(409);
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
    const token = (issued.body.scriptUrl as string).split('/nas-setup/')[1]!;
    expect((await support.req('POST', `/api/v1/nas/${id}/setup/cancel`)).status).toBe(403);
    const c = await admin.req('POST', `/api/v1/nas/${id}/setup/cancel`);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body).toEqual({ attempt: 'cancelled' });
    expect((await admin.req('POST', `/api/v1/nas/${id}/setup/cancel`)).status).toBe(201);
    const d = await doc(id);
    expect(d?.setup).toMatchObject({ attemptId: expect.any(String), issuedBy: expect.any(String) });
    expect(d?.setup?.cancelledAt).toBeInstanceOf(Date);
    expect(d?.setup?.tokenHash).toBeUndefined();
    expect(d?.setup?.autoVerify?.state).toBe('failed');
    // The link is dead; the automatic job is never claimed.
    expect((await new Client(h, null).req('GET', `/api/v1/nas-setup/${token}`)).status).toBe(410);
    await col().updateOne(
      { _id: new ObjectId(id) },
      { $set: { 'setup.autoVerify.state': 'scheduled', 'setup.autoVerify.nextAt': new Date(0) } },
    );
    await svc().runDue();
    expect((await doc(id))?.setup?.autoVerify?.tries).toBe(0);
    const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(st.attempt).toMatchObject({ state: 'cancelled', superseded: true });
    expect(step(st, 'script')?.detail).toMatch(/cancelled/);
    const actions = (await h.db.collection('audit_logs').find({ 'entity.id': id }).toArray()).map(
      (a) => a.action,
    );
    expect(actions).toEqual(expect.arrayContaining(['nas.setup_issue', 'nas.setup_cancel']));

    // A new link starts a fresh attempt (not cancelled).
    await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('issued');
    // A confirmed attempt is history, not cancellable.
    const current = (await doc(id))!.setup!.attemptId!;
    await col().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          'setup.completedAt': new Date(Date.now() + 1000),
          'setup.ranAttemptId': current,
          'setup.reportedAt': new Date(),
        },
      },
    );
    expect((await admin.req('POST', `/api/v1/nas/${id}/setup/cancel`)).status).toBe(409);
  });

  it('rejects cross-tenant verification and cancellation', async () => {
    const f = await fakeRouterOs({ radiusRows: manualRadius });
    try {
      const { id } = await manualRouter('Manual-Tenant', '203.0.113.136', f.port);
      await failedAttempt(id);
      const before = JSON.stringify(await doc(id));
      f.calls.length = 0;
      expect((await otherAdmin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`)).status).toBe(404);
      expect((await otherAdmin.req('POST', `/api/v1/nas/${id}/setup/cancel`)).status).toBe(404);
      expect(f.calls).toHaveLength(0);
      expect(JSON.stringify(await doc(id))).toBe(before);
    } finally {
      await f.close();
    }
  });
});
