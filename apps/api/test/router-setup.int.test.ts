import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { AUTO_VERIFY, RouterSetupService } from '../src/network/router-setup.js';
import { ATTEMPT_MS, linkWarnings } from '../src/network/setup-state.js';
import { fakeRouterOs } from './fake-routeros.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

let h: Harness;
let admin: Client;
let support: Client;
let anon: Client;

const report = {
  identity: 'POP-Setup',
  version: '7.16.2 (stable)',
  board: 'CCR2004-1G-12S+2XS',
  apiPort: '8728',
  apiDisabled: 'false',
  apiOpenToAll: 'true',
  apiSslPort: '8729',
  apiSslDisabled: 'false',
  apiSslCertificate: 'true',
  natted: 'true',
  apiEnabledByScript: 'false',
  pools: ['pppoe-pool'],
  hotspotProfiles: ['default', 'hsprof1'],
  dhcpServers: ['dhcp-static'],
  pppoeInterfaces: ['vlan100'],
  uplinks: ['sfp-sfpplus1', 'ether1'],
};

const tokenOf = (url: string) => url.split('/nas-setup/')[1]!;
const pwOf = (script: string) => /:local apiPassword "([^"]*)"/.exec(script)?.[1];
const step = (body: Record<string, any>, key: string) =>
  (body.steps as { key: string; state: string; detail: string | null }[]).find((x) => x.key === key);
const doc = (id: string) => h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });
/** The workers' answer to the queued test CoA (the workers do not run in these tests). */
const answerProbe = (id: string, result: 'ack' | 'nak' | 'timeout' = 'nak') =>
  h.db
    .collection<NasDeviceDoc>('nas_devices')
    .updateOne(
      { _id: new ObjectId(id) },
      { $set: { 'coaProbe.at': new Date(Date.now() + 1000), 'coaProbe.result': result } },
    );

beforeAll(async () => {
  h = await startHarness({
    RADIUS_PUBLIC_HOST: '198.51.100.5',
    ROUTER_API_SOURCE_IPS: '192.0.2.10,192.0.2.11',
  });
  const t = await seedTenant(h.db, 'setup', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: t,
      email: 'admin@setup.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId: t, email: 'sup@setup.in', roles: [await roleId(h.db, 'Support')] }),
  );
  anon = new Client(h, null);
});
afterAll(() => h?.close());

const attemptOf = (script: string) => /:local attempt "([0-9a-f]*)"/.exec(script)?.[1];
const svc = () => h.app.get(RouterSetupService);
const due = (id: string) =>
  h.db
    .collection<NasDeviceDoc>('nas_devices')
    .updateOne({ _id: new ObjectId(id) }, { $set: { 'setup.autoVerify.nextAt': new Date(0) } });

describe('one-line router setup', () => {
  it('report → automatic verification adopts the managed login and queues one CoA test; no admin action', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Setup', ip: '127.0.0.1' });
    const id: string = n.body.id;
    expect(n.body).toMatchObject({ setupState: 'none', setupAttempt: 'none' });
    expect((await support.req('POST', `/api/v1/nas/${id}/setup`, {})).status).toBe(403);

    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, {
      hotspotProfiles: ['hsprof1'],
      allowPlainApi: true,
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.command).toContain(
      `/tool fetch url="${issued.body.scriptUrl}" check-certificate=yes-without-crl`,
    );
    expect(issued.body.importCommand).toContain('on-error=');
    expect(issued.body.cleanupCommand).toBe('/file remove [find where name~"isp-radius-setup"]');
    // Warnings follow the panel address (public in the harness: none); wording is unit-tested.
    expect(issued.body.warnings).toEqual(linkWarnings(h.config.PUBLIC_BASE_URL));
    const secret = (await admin.req('GET', `/api/v1/nas/${id}/secret`)).body.radiusSecret as string;
    const script = issued.body.script as string;
    expect(script).toContain(`:local radiusSecret "${secret}"`);
    // CoA only from the RADIUS address (CHR-018); ROUTER_API_SOURCE_IPS are API sources only
    expect(script).toContain(':local coaIps {"198.51.100.5"}');
    expect(script).toContain(':local apiTls true');
    expect(script).toMatch(/:local certMarker "[0-9a-f]{12}"/);
    expect(script).not.toMatch(/:local \w+ \{\}/);
    const attempt = attemptOf(script)!;
    expect(attempt).toMatch(/^[0-9a-f]{8}$/);
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('issued');

    const token = tokenOf(issued.body.scriptUrl);
    expect(JSON.stringify(await doc(id))).not.toContain(token);
    const fetched = await anon.req('GET', `/api/v1/nas-setup/${token}`);
    expect(fetched.status).toBe(200);
    expect((await anon.req('GET', `/api/v1/nas-setup/${token}`)).status).toBe(410);
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('downloaded');

    const f = await fakeRouterOs({
      password: pwOf(script)!,
      radiusComments: [`isp-radius primary a=${attempt}`],
    });
    try {
      const r = await anon.req('POST', `/api/v1/nas-setup/${token}/report`, {
        ...report,
        apiPort: String(f.port),
        apiSslDisabled: 'true',
        apiSslCertificate: 'false',
        errors: 'hotspot,',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((await anon.req('POST', `/api/v1/nas-setup/${token}/report`, report)).status).toBe(410);

      // Report recorded as this attempt's proof; the login waits for a successful test before use.
      let d = await doc(id);
      expect(d?.api).toBeUndefined();
      expect(d?.setup).toMatchObject({ ranAttemptId: attempt, ranEvidence: 'report', errors: ['hotspot'] });
      expect(d?.setup?.autoVerify).toMatchObject({
        attemptId: attempt,
        reason: 'report',
        state: 'scheduled',
        tries: 0,
      });
      expect(d?.setup?.pendingApi).toBeDefined();

      expect(await svc().runDue()).toBe(1);
      d = await doc(id);
      expect(d?.api).toMatchObject({ enabled: true, port: f.port, tls: false, username: 'isp-radius-api' });
      expect(d?.setup?.pendingApi).toBeUndefined();
      // Settings confirmed; the test CoA is sent now and must be answered before the attempt is confirmed.
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'scheduled', tries: 1 });
      expect(d?.setup?.autoVerify?.message).toMatch(/test CoA sent/);
      expect(d?.setup?.completedAt).toBeUndefined();
      expect(d?.coaProbe).toMatchObject({ attemptId: attempt });
      const probes = () =>
        h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true });
      expect(await probes()).toBe(1);
      await answerProbe(id, 'nak');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      d = await doc(id);
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'done', tries: 2 });
      expect(d?.setup?.autoVerify?.nextAt).toBeUndefined();
      // Nothing else due: no duplicate job, no second CoA test.
      expect(await svc().runDue()).toBe(0);
      expect(await probes()).toBe(1);
      expect(f.calls.filter((c) => c[0] === '/radius/print').length).toBe(2);

      // Confirmed by the readback of RADIUS, PPP AAA and CoA over the API (CHR-012), on the same session.
      expect(f.calls.map((c) => c[0])).toEqual(
        expect.arrayContaining(['/radius/print', '/ppp/aaa/print', '/radius/incoming/print']),
      );
      expect(d?.setup?.configCheck).toMatchObject({ attemptId: attempt, ok: true, mismatches: [] });
      expect(d?.setup?.completedAt).toBeInstanceOf(Date);
      const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(view).toMatchObject({ setupState: 'done', setupAttempt: 'confirmed', apiEnabled: true });
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      // A non-critical section failed: confirmed, with a warning.
      expect(step(st, 'script')).toMatchObject({ state: 'warn' });
      expect(st.attempt).toMatchObject({ state: 'confirmed', verification: { state: 'done' } });
      // No RADIUS traffic yet: a passive wait, not a spinner, and not "done" (CHR-010).
      expect(step(st, 'radius')).toMatchObject({ state: 'waiting' });
      expect(st.done).toBe(false);

      // A new link: same managed password, a new attempt; the existing login does not prove it ran.
      const again = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
      expect(pwOf(again.body.script)).toBe(pwOf(script));
      const attempt2 = attemptOf(again.body.script)!;
      expect(attempt2).not.toBe(attempt);
      // The new attempt is checked from the server from the start (file upload / no report); the old job is gone.
      expect((await doc(id))?.setup?.autoVerify).toMatchObject({
        attemptId: attempt2,
        reason: 'no-report',
        state: 'scheduled',
        tries: 0,
      });
      expect((await doc(id))?.setup?.configCheck).toBeUndefined();
      // Connectivity from before this attempt is shown as such, not as this attempt's verification (CHR-017).
      const pre = step((await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body, 'api');
      expect(pre).toMatchObject({ state: 'pending' });
      expect(pre?.detail).toMatch(/^Before the current setup attempt: Connected .* api, unencrypted\./);
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      // Re-checked now: a fresh result, described from that connection.
      const post = step((await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body, 'api');
      expect(post).toMatchObject({ state: 'ok' });
      expect(post?.detail).toMatch(/^Connected .* api, unencrypted$/);
      // The old attempt's mark and the old (good) config never confirm the new attempt (CHR-005).
      expect(v.body).toMatchObject({ api: { ok: true }, ran: false, confirmed: false });
      expect((await doc(id))?.setup?.configCheck).toBeUndefined();
      const st2 = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st2.attempt.state).toBe('issued');
      expect(st2.configured).toBe(false);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({
        setupState: 'pending',
        setupAttempt: 'issued',
      });
      expect(st2.completedAt).toBe(st.completedAt);

      // A stale job of the old attempt is never claimed or written.
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            'setup.autoVerify': {
              attemptId: attempt,
              reason: 'report',
              state: 'scheduled',
              tries: 0,
              nextAt: new Date(0),
            },
          },
        },
      );
      expect(await svc().runDue()).toBe(0);
      expect((await doc(id))?.setup?.autoVerify).toMatchObject({
        attemptId: attempt,
        state: 'scheduled',
        tries: 0,
      });

      const audit = await h.db.collection('audit_logs').find({ 'entity.id': id }).toArray();
      expect(audit.filter((x) => x.action === 'nas.setup_report')).toHaveLength(1);
      expect(audit.some((x) => x.action === 'nas.setup_auto_verify' && x.actor?.type === 'system')).toBe(
        true,
      );
      expect(audit.find((x) => x.action === 'nas.setup_issue')?.after?.revealed).toContain('radiusSecret');
      const dump = JSON.stringify(audit);
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain(pwOf(script));
      expect(dump).not.toContain(token);
    } finally {
      await f.close();
    }
  });

  it('no report (callback not trusted): the server checks the attempt itself; its mark plus the config readback confirm it', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-NoReport', ip: '127.0.0.3' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    const attempt = attemptOf(issued.body.script)!;
    expect((await anon.req('GET', `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}`)).status).toBe(200);
    const job = (await doc(id))?.setup?.autoVerify;
    expect(job).toMatchObject({ attemptId: attempt, reason: 'no-report', state: 'scheduled' });
    expect(job!.nextAt!.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(await svc().runDue()).toBe(0);

    const f = await fakeRouterOs({
      host: '127.0.0.3',
      password: pwOf(issued.body.script)!,
      radiusComments: [`isp-radius primary a=${attempt}`],
    });
    try {
      await due(id);
      // No report → no discovered ports: point the check at the fake router's port.
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            api: {
              enabled: true,
              host: '127.0.0.3',
              port: f.port,
              tls: false,
              username: 'isp-radius-api',
              password: (await doc(id))!.setup!.pendingApi!.password,
            },
          },
        },
      );
      expect(await svc().runDue()).toBe(1);
      expect((await doc(id))?.setup?.autoVerify).toMatchObject({ state: 'scheduled' });
      await answerProbe(id, 'ack');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      const d = await doc(id);
      expect(d?.setup).toMatchObject({ ranAttemptId: attempt, ranEvidence: 'router-mark' });
      // Fallback without a trusted callback (CHR-013): authenticated API check + this attempt's mark + readback,
      // and the router's answer to the test CoA.
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'done' });
      expect(d?.setup?.configCheck).toMatchObject({ attemptId: attempt, ok: true });
      const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(view.setupAttempt).toBe('confirmed');
      expect(view.setupCompletedAt).not.toBeNull();
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(step(st, 'script')).toMatchObject({ state: 'ok' });
      expect(step(st, 'script')?.detail).toMatch(/No report arrived/);
      expect(st.configured).toBe(true);
      expect(st.done).toBe(false);
    } finally {
      await f.close();
    }
  });

  it('automatic verification retries with backoff and stops after its tries', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Down', ip: '127.0.0.2' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
    const token = tokenOf(issued.body.scriptUrl);
    expect((await anon.req('POST', `/api/v1/nas-setup/${token}/report`, report)).status).toBe(201);
    for (let i = 1; i <= 5; i++) {
      expect(await svc().runDue()).toBe(1);
      const j = (await doc(id))?.setup?.autoVerify;
      expect(j?.tries).toBe(i);
      if (i < 5) {
        expect(j?.state).toBe('scheduled');
        expect(j!.nextAt!.getTime()).toBeGreaterThan(Date.now());
        expect(await svc().runDue()).toBe(0);
        await due(id);
      } else expect(j).toMatchObject({ state: 'failed' });
    }
    expect((await doc(id))?.setup?.autoVerify?.nextAt).toBeUndefined();
    expect(await svc().runDue()).toBe(0);
    // No test CoA before this attempt's settings are confirmed on the router.
    expect(
      await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
    ).toBe(0);
  });

  it('two reports at once: one is applied and audited, the other gets 410 (F9)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Race', ip: '203.0.113.93' });
    const issued = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
    const token = tokenOf(issued.body.scriptUrl);
    const rs = await Promise.all([
      anon.req('POST', `/api/v1/nas-setup/${token}/report`, report),
      anon.req('POST', `/api/v1/nas-setup/${token}/report`, report),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 410]);
    expect(
      await h.db
        .collection('audit_logs')
        .countDocuments({ 'entity.id': n.body.id, action: 'nas.setup_report' }),
    ).toBe(1);
  });

  it('status is read-only for everyone; re-test is write-only, rate limited, never enables or downgrades (F1, F4)', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Auto', ip: '203.0.113.91' });
      const id: string = n.body.id;
      const put = (body: object) =>
        admin.req('PUT', `/api/v1/nas/${id}/api`, {
          enabled: true,
          auto: true,
          host: '127.0.0.1',
          port: f.port,
          username: 'api',
          monitorPorts: [],
          ...body,
        });

      // Plain only because the admin allows it (tls:false); the login error names the step.
      const bad = await put({ tls: false, password: 'wrong' });
      expect(bad.status).toBe(200);
      expect(bad.body.check).toMatchObject({ ok: false, step: 'login' });
      const ok = await put({ tls: false, password: 'secret' });
      expect(ok.body.check).toMatchObject({ ok: true, port: f.port, tls: false, pinned: false });
      // What the connection verified is recorded and described the same way everywhere (CHR-017).
      expect(ok.body.health).toMatchObject({
        ok: true,
        tls: false,
        pinned: false,
        security: 'api, unencrypted',
      });
      expect((await admin.req('GET', `/api/v1/nas/${id}/api`)).body.health).toMatchObject({
        tls: false,
        pinned: false,
        security: 'api, unencrypted',
      });
      expect((await doc(id))?.apiHealth).toMatchObject({ ok: true, tls: false, pinned: false, port: f.port });
      // Requiring TLS never falls back to plain: the router only speaks plain, so it fails and tls stays true.
      const tlsOnly = await put({ tls: true, password: 'secret' });
      expect(tlsOnly.body.check.ok).toBe(false);
      expect(tlsOnly.body.check.attempts.every((a: { tls: boolean }) => a.tls)).toBe(true);
      expect((await doc(id))?.api).toMatchObject({ tls: true, port: f.port });

      // Disabled login: status (Admin and Support) and re-test change nothing.
      await put({ tls: false, password: 'secret', enabled: false, auto: false });
      // Let the fire-and-forget health write of the earlier test land before taking the snapshot.
      await new Promise((r) => setTimeout(r, 300));
      const before = JSON.stringify(await doc(id));
      for (const c of [admin, support]) {
        const st = await c.req('GET', `/api/v1/nas/${id}/setup/status`);
        expect(st.status, JSON.stringify(st.body)).toBe(200);
        expect(step(st.body, 'api')).toMatchObject({ state: 'skip' });
      }
      expect(JSON.stringify(await doc(id))).toBe(before);
      expect((await support.req('POST', `/api/v1/nas/${id}/setup/verify`)).status).toBe(403);
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      expect(v.body).toMatchObject({ api: null, coaProbe: 'queued' });
      expect(v.body.apiSkipped).toMatch(/turned off/);
      const afterVerify = await doc(id);
      expect(afterVerify?.api?.enabled).toBe(false);
      expect(afterVerify?.coaProbe?.requestedAt).toBeInstanceOf(Date);
      expect(
        await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
      ).toBe(1);
      expect((await admin.req('POST', `/api/v1/nas/${id}/setup/verify`)).status).toBe(429);
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st.coa.probe).toBe('queued');
      expect(st.waiting).toBe(true);

      // Enabled plain login on a non-standard port: re-test keeps it (no downgrade, nothing to change).
      await put({ tls: false, password: 'secret' });
      await h.db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: new ObjectId(id) }, { $unset: { verifyAt: '' } });
      const v2 = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v2.body.api).toMatchObject({ ok: true, saved: false });
      expect((await doc(id))?.api).toMatchObject({ enabled: true, tls: false, port: f.port });
      expect(
        await h.db.collection('audit_logs').countDocuments({ 'entity.id': id, action: 'nas.setup_verify' }),
      ).toBe(2);

      const rm = await admin.req('GET', `/api/v1/nas/${id}/setup/remove-script`);
      expect(rm.body.script).toContain('/user remove [find where name="isp-radius-api"]');
    } finally {
      await f.close();
    }
  });

  it('re-test takes the script-made login into use when its report never arrived (F5)', async () => {
    const f = await fakeRouterOs();
    try {
      const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-File', ip: '203.0.113.94' });
      const id: string = n.body.id;
      await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
      // The fake router accepts user "api" / "secret": stand in for what the script created.
      const d = await doc(id);
      const fc = new FieldCrypto(h.config.FIELD_ENCRYPTION_KEY);
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            'setup.pendingApi': { username: 'api', password: fc.encrypt('secret', `nas.api:${id}`) },
            api: {
              enabled: true,
              host: '127.0.0.1',
              port: f.port,
              tls: false,
              username: 'isp-radius-api',
              password: d!.setup!.pendingApi!.password,
            },
          },
        },
      );
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.body.api, JSON.stringify(v.body)).toMatchObject({ ok: true, promoted: true });
      expect((await doc(id))?.api).toMatchObject({ username: 'api', enabled: true });
      expect((await doc(id))?.setup?.pendingApi).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it('router API destinations: reserved addresses refused; private ones only in approved networks (F7)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Dest', ip: '203.0.113.95' });
    const id: string = n.body.id;
    const put = (host: string) =>
      admin.req('PUT', `/api/v1/nas/${id}/api`, {
        enabled: true,
        host,
        port: 8729,
        tls: true,
        username: 'api',
        password: 'pw-123456',
        monitorPorts: [],
      });
    expect((await put('169.254.169.254')).status).toBe(403);
    expect((await put('0.0.0.0')).status).toBe(403);
    // ISP's own router, no approved list: private stays allowed (existing deployments).
    expect((await put('10.20.1.1')).status).toBe(200);
    const t = await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: ['10.30.0.0/16'] });
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    expect(t.body.routerApiNetworks).toEqual(['10.30.0.0/16']);
    expect((await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: ['nope'] })).status).toBe(400);
    const n2 = await admin.req('POST', '/api/v1/nas', { name: 'POP-Dest2', ip: '203.0.113.96' });
    const put2 = (host: string) =>
      admin.req('PUT', `/api/v1/nas/${n2.body.id}/api`, {
        enabled: true,
        host,
        port: 8729,
        tls: true,
        username: 'api',
        password: 'pw-123456',
        monitorPorts: [],
      });
    expect((await put2('10.30.4.4')).status).toBe(200);
    // Once the ISP lists its networks, other private ranges are refused, also for its own routers.
    expect((await put2('10.20.1.1')).status).toBe(403);
    await admin.req('PATCH', '/api/v1/tenant', { routerApiNetworks: [] });
  });

  it('fallback IP change needs its secret; expired, unknown and malformed links are refused (F11)', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Old', ip: '203.0.113.92' });
    const first = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {
      fallback: { ip: '198.51.100.20', secret: 'Old-Secret-1' },
    });
    expect(first.status).toBe(201);
    expect(
      (await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, { fallback: { ip: '198.51.100.21' } }))
        .status,
    ).toBe(400);
    const same = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {
      fallback: { ip: '198.51.100.20' },
    });
    expect(same.status).toBe(201);
    expect(same.body.script).toContain(':local fallbackSecret "Old-Secret-1"');
    expect(same.body.script).toContain(':local fallbackAuthPort 1812');

    // Non-standard fallback ports are kept, shown back and written into the script.
    const ports = await admin.req('POST', `/api/v1/nas/${n.body.id}/setup`, {
      fallback: { ip: '198.51.100.20', authPort: 11812, acctPort: 11813 },
    });
    expect(ports.status).toBe(201);
    expect(ports.body.script).toContain(':local fallbackAuthPort 11812');
    expect(ports.body.script).toContain(':local fallbackAcctPort 11813');
    expect((await admin.req('GET', `/api/v1/nas/${n.body.id}/setup/status`)).body.options).toMatchObject({
      fallbackIp: '198.51.100.20',
      fallbackAuthPort: 11812,
      fallbackAcctPort: 11813,
    });

    const token = tokenOf(same.body.scriptUrl);
    await h.db
      .collection<NasDeviceDoc>('nas_devices')
      .updateOne(
        { _id: new ObjectId(n.body.id) },
        { $set: { 'setup.expiresAt': new Date(Date.now() - 1000) } },
      );
    expect((await anon.req('GET', `/api/v1/nas-setup/${token}`)).status).toBe(410);
    expect((await anon.req('GET', `/api/v1/nas-setup/${'A'.repeat(43)}`)).status).toBe(410);
    expect((await anon.req('GET', '/api/v1/nas-setup/short')).status).toBe(400);
    const st = await admin.req('GET', `/api/v1/nas/${n.body.id}/setup/status`);
    expect(st.body.attempt).toMatchObject({ state: 'issued', link: 'expired' });
  });

  it('a RADIUS host that is not an IPv4 address never produces a script (F3)', async () => {
    const h2 = await startHarness({
      RADIUS_PUBLIC_HOST: 'radius.example.test',
      ROUTER_APP_IP: '198.51.100.5',
    });
    try {
      const t = await seedTenant(h2.db, 'setup2', HOST);
      const a = await signIn(
        h2,
        await seedUser(h2, {
          tenantId: t,
          email: 'a@setup2.in',
          roles: [await roleId(h2.db, 'ISP Admin')],
          totp: true,
        }),
      );
      const n = await a.req('POST', '/api/v1/nas', { name: 'POP-Host', ip: '203.0.113.97' });
      const r = await a.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
      expect(r.status).toBe(409);
      expect(r.body.error.message).toMatch(/IPv4/);
      expect(
        (await h2.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(n.body.id) }))
          ?.setup,
      ).toBeUndefined();
    } finally {
      await h2.close();
    }
  });
});

const clean = (port: number) => ({
  ...report,
  apiPort: String(port),
  apiSslDisabled: 'true',
  apiSslCertificate: 'false',
  natted: 'false',
});

/** Earlier tests leave due jobs on their routers: keep only this router's, so runDue counts are about it. */
const only = (id: string) =>
  h.db
    .collection<NasDeviceDoc>('nas_devices')
    .updateMany({ _id: { $ne: new ObjectId(id) } }, { $unset: { 'setup.autoVerify': '' } });

describe('CHR round 3', () => {
  it('CHR-012: a clean report is not trusted when the router reads back different PPP AAA values', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Revert', ip: '127.0.0.5' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    const attempt = attemptOf(issued.body.script)!;
    const f = await fakeRouterOs({
      host: '127.0.0.5',
      password: pwOf(issued.body.script)!,
      radiusComments: [`isp-radius primary a=${attempt}`],
      // what the lab saw on v6 after the import
      pppAaa: { 'use-radius': 'false', accounting: 'true', 'interim-update': '0s' },
    });
    try {
      const r = await anon.req(
        'POST',
        `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}/report`,
        clean(f.port),
      );
      expect(r.status).toBe(201);
      await only(id);
      expect(await svc().runDue()).toBe(1);
      const d = await doc(id);
      expect(d?.setup?.completedAt).toBeUndefined();
      expect(d?.setup?.configCheck).toMatchObject({
        attemptId: attempt,
        ok: false,
        mismatches: ['ppp-use-radius=false', 'ppp-interim-update=0s'],
      });
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'failed' });
      expect(d?.setup?.autoVerify?.message).toMatch(/ppp-use-radius=false/);
      // actionable, and no claim about the cause
      expect(d?.setup?.autoVerify?.message).toMatch(
        /\/ppp aaa set use-radius=yes accounting=yes interim-update=5m, then Re-test/,
      );
      expect(d?.setup?.autoVerify?.message).toMatch(/cause unknown/);
      // a definite result: not retried
      expect(await svc().runDue()).toBe(0);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body).toMatchObject({
        setupAttempt: 'failed',
        setupCompletedAt: null,
      });
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(step(st, 'script')).toMatchObject({ state: 'fail' });
      expect(step(st, 'script')?.detail).toMatch(/do not match: ppp-use-radius=false/);
      expect(st).toMatchObject({ done: false, configured: false });
      expect(st.attempt.configCheck).toMatchObject({ ok: false });
      const audit = await h.db
        .collection('audit_logs')
        .find({ 'entity.id': id, action: 'nas.setup_auto_verify' })
        .toArray();
      expect(audit.some((a) => a.after?.outcome === 'failed')).toBe(true);
      // Re-test reads it again: fixed on the router → confirmed.
      f.setPppAaa({ 'use-radius': 'true', accounting: 'true', 'interim-update': '00:05:00' });
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      // settings match; the Re-test's test CoA is answered after the call, so an automatic check finishes it
      expect(v.body).toMatchObject({ config: { ok: true }, confirmed: false, coaProbe: 'queued' });
      expect((await doc(id))?.setup?.autoVerify).toMatchObject({
        reason: 'report',
        state: 'scheduled',
        tries: 0,
      });
      await answerProbe(id, 'nak');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('confirmed');
    } finally {
      await f.close();
    }
  });

  it('a previous success never certifies a new attempt with a critical failure; old CoA results do not count', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Twice', ip: '127.0.0.6' });
    const id: string = n.body.id;
    const first = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    const marks = [`isp-radius primary a=${attemptOf(first.body.script)!}`];
    const f = await fakeRouterOs({
      host: '127.0.0.6',
      password: pwOf(first.body.script)!,
      radiusComments: marks,
    });
    try {
      await anon.req('POST', `/api/v1/nas-setup/${tokenOf(first.body.scriptUrl)}/report`, clean(f.port));
      await only(id);
      expect(await svc().runDue()).toBe(1);
      await answerProbe(id, 'nak');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      const done1 = (await doc(id))!.setup!.completedAt!;
      expect(done1).toBeInstanceOf(Date);
      // the first attempt's test CoA "answered"
      await h.db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne(
          { _id: new ObjectId(id) },
          { $set: { 'coaProbe.at': new Date(), 'coaProbe.result': 'ack' } },
        );
      expect((await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body.coa.probe).toBe('ack');

      const second = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
      const attempt2 = attemptOf(second.body.script)!;
      // the first attempt's CoA answer says nothing about the second
      expect((await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body.coa).toMatchObject({
        probe: 'none',
        connectivity: 'unknown',
      });
      marks.push(`isp-radius primary a=${attempt2}`);
      const r = await anon.req('POST', `/api/v1/nas-setup/${tokenOf(second.body.scriptUrl)}/report`, {
        ...clean(f.port),
        errors: 'final-ppp,',
      });
      expect(r.status).toBe(201);
      await only(id);
      expect(await svc().runDue()).toBe(1);
      const d = await doc(id);
      expect(d?.setup?.autoVerify).toMatchObject({ attemptId: attempt2, state: 'failed' });
      expect(d?.setup?.autoVerify?.message).toMatch(/final-ppp/);
      expect(d?.setup?.completedAt).toEqual(done1);
      const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(view.setupAttempt).toBe('failed');
      expect(view.setupCompletedAt).toBe(done1.toISOString());
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(step(st, 'script')).toMatchObject({ state: 'fail' });
      expect(step(st, 'script')?.detail).toMatch(/Failed on the router in: final-ppp/);
      expect(st).toMatchObject({ done: false, configured: false });
    } finally {
      await f.close();
    }
  });

  it('no API login: a clean report confirms (report only); a critical section fails; restrict option is kept', async () => {
    const mk = async (name: string, ip: string, errors: string) => {
      const n = await admin.req('POST', '/api/v1/nas', { name, ip });
      const id: string = n.body.id;
      const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, {
        createApiUser: false,
        restrictApiService: true,
      });
      expect(issued.body.script).toContain(':local restrictApi true');
      expect(issued.body.script).toContain(':local apiUser ""');
      const r = await anon.req('POST', `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}/report`, {
        ...report,
        errors,
      });
      expect(r.status).toBe(201);
      await only(id);
      expect(await svc().runDue()).toBe(1);
      if ((await doc(id))?.setup?.autoVerify?.state === 'scheduled') {
        await answerProbe(id, 'nak');
        await due(id);
        expect(await svc().runDue()).toBe(1);
      }
      return id;
    };
    const ok = await mk('POP-NoApi', '203.0.113.110', 'hotspot,');
    let st = (await admin.req('GET', `/api/v1/nas/${ok}/setup/status`)).body;
    expect(st.attempt.state).toBe('confirmed');
    expect(step(st, 'script')?.detail).toMatch(/by the report \(no API login/);
    expect((await doc(ok))?.setup?.autoVerify?.message).toMatch(/report and its answer to the test CoA/);
    expect(st.options.restrictApiService).toBe(true);
    // the api open-to-all warning is not shown once the admin chose to restrict
    expect(st.warnings.join(' ')).not.toMatch(/open to every address/);
    // kept for the next link when not sent
    const again = await admin.req('POST', `/api/v1/nas/${ok}/setup`, {});
    expect(again.body.script).toContain(':local restrictApi true');
    const issueAudit = await h.db
      .collection('audit_logs')
      .findOne({ 'entity.id': ok, action: 'nas.setup_issue' });
    expect(issueAudit?.after?.setup?.restrictApiService).toBe(true);

    const bad = await mk('POP-NoApi2', '203.0.113.111', 'radius,');
    st = (await admin.req('GET', `/api/v1/nas/${bad}/setup/status`)).body;
    expect(st.attempt.state).toBe('failed');
    expect((await doc(bad))?.setup?.completedAt).toBeUndefined();
  });

  it('CHR-009: the forwarded client (trusted proxy) and the TCP peer are kept apart; neither changes the NAS address', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Proxy', ip: '203.0.113.112' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { createApiUser: false });
    const r = await anon.req(
      'POST',
      `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}/report`,
      { ...report, natted: 'false' },
      { 'x-forwarded-for': '198.51.100.77' },
    );
    expect(r.status).toBe(201);
    const d = (await doc(id))!.discovered!;
    expect(d.seenFrom).toBe('198.51.100.77');
    expect(d.httpPeer).toMatch(/127\.0\.0\.1$/);
    expect(d.proxyUntrusted).toBeUndefined();
    const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
    expect(st.discovered).toMatchObject({ seenFrom: '198.51.100.77', proxyUntrusted: false });
    expect(JSON.stringify(st)).not.toMatch(/address to register|Edit the router’s IP/);
    expect((await doc(id))?.ip).toBe('203.0.113.112');
  });

  it('automatic verification without a report is bounded and ends inside the attempt window', async () => {
    const total =
      AUTO_VERIFY.firstDelayMs +
      Array.from({ length: AUTO_VERIFY.tries['no-report'] - 1 }, (_, i) => {
        const b = AUTO_VERIFY.backoffMs['no-report'];
        return b[Math.min(i, b.length - 1)]!;
      }).reduce((a, b) => a + b, 0);
    expect(total).toBeLessThan(ATTEMPT_MS);
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Silent', ip: '127.0.0.4' });
    const id: string = n.body.id;
    await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    await only(id);
    expect(await svc().runDue()).toBe(0);
    for (let i = 1; i <= AUTO_VERIFY.tries['no-report']; i++) {
      await due(id);
      expect(await svc().runDue()).toBe(1);
      expect((await doc(id))?.setup?.autoVerify?.tries).toBe(i);
    }
    expect((await doc(id))?.setup?.autoVerify).toMatchObject({ state: 'failed' });
    expect((await doc(id))?.setup?.autoVerify?.nextAt).toBeUndefined();
    await due(id);
    expect(await svc().runDue()).toBe(0);
    // no test CoA while the attempt never showed up on the router
    expect(
      await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
    ).toBe(0);
    expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('issued');
  });
});

describe('CHR-009: reports through a proxy that is not trusted', () => {
  it('warns to set TRUST_PROXY and never offers the proxy address as the router’s', async () => {
    const h3 = await startHarness({
      RADIUS_PUBLIC_HOST: '198.51.100.5',
      ROUTER_APP_IP: '198.51.100.5',
      TRUST_PROXY: '10.255.255.0/24',
    });
    try {
      const t = await seedTenant(h3.db, 'setup3', HOST);
      const a = await signIn(
        h3,
        await seedUser(h3, {
          tenantId: t,
          email: 'a@setup3.in',
          roles: [await roleId(h3.db, 'ISP Admin')],
          totp: true,
        }),
      );
      const n = await a.req('POST', '/api/v1/nas', { name: 'POP-Caddy', ip: '203.0.113.120' });
      const issued = await a.req('POST', `/api/v1/nas/${n.body.id}/setup`, { createApiUser: false });
      const r = await new Client(h3, null).req(
        'POST',
        `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}/report`,
        { ...report, natted: 'false' },
        { 'x-forwarded-for': '198.51.100.77' },
      );
      expect(r.status).toBe(201);
      const st = (await a.req('GET', `/api/v1/nas/${n.body.id}/setup/status`)).body;
      expect(st.discovered.proxyUntrusted).toBe(true);
      expect(st.warnings.join(' ')).toMatch(/not in TRUST_PROXY/);
      expect(JSON.stringify(st)).not.toMatch(/address to register|Edit the router’s IP/);
    } finally {
      await h3.close();
    }
  });
});

describe('CHR-018: CoA only from the RADIUS server', () => {
  it('no CoA-only entries: the script allows CoA from the RADIUS address only; leftovers fail; the test CoA decides', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-CoA', ip: '127.0.0.7' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    expect(issued.status).toBe(201);
    // ROUTER_API_SOURCE_IPS are API sources, not CoA sources
    expect(issued.body.script).toContain(':local coaIps {"198.51.100.5"}');
    expect(issued.body.script).not.toContain('service=""');
    const attempt = attemptOf(issued.body.script)!;
    const f = await fakeRouterOs({
      host: '127.0.0.7',
      password: pwOf(issued.body.script)!,
      radiusComments: [`isp-radius primary a=${attempt}`],
      // left by the previous version: also used for authentication when the primary is down
      radiusRows: [
        { address: '192.0.2.10', comment: 'isp-radius coa a=old', service: '', disabled: 'false' },
      ],
    });
    try {
      const r = await anon.req(
        'POST',
        `/api/v1/nas-setup/${tokenOf(issued.body.scriptUrl)}/report`,
        clean(f.port),
      );
      expect(r.status).toBe(201);
      await only(id);
      expect(await svc().runDue()).toBe(1);
      expect((await doc(id))?.setup?.configCheck).toMatchObject({
        ok: false,
        mismatches: ['coa-only-entry=192.0.2.10'],
      });
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('failed');

      // removed (a re-run removes it with the other isp-radius entries); the router does not answer the test CoA
      f.setRadiusRows([]);
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.body).toMatchObject({ config: { ok: true }, confirmed: false });
      await answerProbe(id, 'timeout');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      const av = (await doc(id))?.setup?.autoVerify;
      expect(av).toMatchObject({ state: 'failed' });
      expect(av?.message).toMatch(/did not answer the test CoA \(timeout\)/);
      expect(av?.message).toMatch(/only from its RADIUS server \(198\.51\.100\.5\)/);
      expect((await doc(id))?.setup?.completedAt).toBeUndefined();
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st.configured).toBe(false);

      // an authenticated answer (NAK is enough: path and secret work) confirms
      await h.db
        .collection<NasDeviceDoc>('nas_devices')
        .updateOne({ _id: new ObjectId(id) }, { $unset: { verifyAt: '' } });
      await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      await answerProbe(id, 'nak');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('confirmed');
      const secret = /:local radiusSecret "([^"]+)"/.exec(issued.body.script)![1]!;
      const audit = await h.db.collection('audit_logs').find({ 'entity.id': id }).toArray();
      expect(JSON.stringify(audit)).not.toContain(secret);
    } finally {
      await f.close();
    }
  });
});

describe('CHR-018: a CoA source other than RADIUS_PUBLIC_HOST', () => {
  it('is refused with what to change; status says why', async () => {
    const h4 = await startHarness({
      RADIUS_PUBLIC_HOST: '198.51.100.5',
      ROUTER_APP_IP: '198.51.100.5',
      ROUTER_COA_SOURCE_IPS: '198.51.100.5,192.168.77.1',
    });
    try {
      const t = await seedTenant(h4.db, 'setup4', HOST);
      const a = await signIn(
        h4,
        await seedUser(h4, {
          tenantId: t,
          email: 'a@setup4.in',
          roles: [await roleId(h4.db, 'ISP Admin')],
          totp: true,
        }),
      );
      const n = await a.req('POST', '/api/v1/nas', { name: 'POP-Split', ip: '203.0.113.140' });
      const r = await a.req('POST', `/api/v1/nas/${n.body.id}/setup`, {});
      expect(r.status).toBe(409);
      expect(r.body.error.message).toMatch(
        /ROUTER_COA_SOURCE_IPS has 192\.168\.77\.1, not the RADIUS address 198\.51\.100\.5/,
      );
      expect(r.body.error.message).toMatch(/leave from 198\.51\.100\.5/);
      const st = (await a.req('GET', `/api/v1/nas/${n.body.id}/setup/status`)).body;
      expect(st.warnings.join(' ')).toMatch(/Routers answer CoA only from their RADIUS server/);
    } finally {
      await h4.close();
    }
  });
});

describe('CHR-020: re-run with unchanged RADIUS entries', () => {
  it('the attempt mark on the CoA firewall rule is evidence when the RADIUS entries were kept with an older mark', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Rerun', ip: '127.0.0.8' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    const attempt = attemptOf(issued.body.script)!;
    const f = await fakeRouterOs({
      host: '127.0.0.8',
      password: pwOf(issued.body.script)!,
      // kept from an earlier attempt: the re-run did not touch it
      radiusComments: ['isp-radius primary a=earlier1'],
      firewallComments: ['isp-radius: CoA from others', `isp-radius: CoA from app server a=${attempt}`],
    });
    try {
      // no report (callback not trusted): the server's own check finds the mark on the firewall rule
      await only(id);
      await due(id);
      // No report → no discovered ports: point the check at the fake router's port.
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            api: {
              enabled: true,
              host: '127.0.0.8',
              port: f.port,
              tls: false,
              username: 'isp-radius-api',
              password: (await doc(id))!.setup!.pendingApi!.password,
            },
          },
        },
      );
      expect(await svc().runDue()).toBe(1);
      expect((await doc(id))?.setup).toMatchObject({ ranAttemptId: attempt, ranEvidence: 'router-mark' });
      await answerProbe(id, 'nak');
      await due(id);
      expect(await svc().runDue()).toBe(1);
      expect((await admin.req('GET', `/api/v1/nas/${id}`)).body.setupAttempt).toBe('confirmed');
      expect(f.calls.map((c) => c[0])).toContain('/ip/firewall/filter/print');
    } finally {
      await f.close();
    }
  });

  it('an older mark alone (RADIUS or firewall) never confirms the new attempt', async () => {
    const n = await admin.req('POST', '/api/v1/nas', { name: 'POP-Rerun2', ip: '127.0.0.9' });
    const id: string = n.body.id;
    const issued = await admin.req('POST', `/api/v1/nas/${id}/setup`, { allowPlainApi: true });
    const f = await fakeRouterOs({
      host: '127.0.0.9',
      password: pwOf(issued.body.script)!,
      radiusComments: ['isp-radius primary a=earlier1'],
      firewallComments: ['isp-radius: CoA from app server a=earlier1'],
    });
    try {
      await only(id);
      await due(id);
      // No report → no discovered ports: point the check at the fake router's port.
      await h.db.collection<NasDeviceDoc>('nas_devices').updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            api: {
              enabled: true,
              host: '127.0.0.9',
              port: f.port,
              tls: false,
              username: 'isp-radius-api',
              password: (await doc(id))!.setup!.pendingApi!.password,
            },
          },
        },
      );
      expect(await svc().runDue()).toBe(1);
      const d = await doc(id);
      expect(d?.setup?.ranAttemptId).toBeUndefined();
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'scheduled' });
      expect(d?.setup?.completedAt).toBeUndefined();
    } finally {
      await f.close();
    }
  });
});
