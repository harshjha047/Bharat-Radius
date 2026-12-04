import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { FieldCrypto } from '@isp/shared';
import { RouterSetupService } from '../src/network/router-setup.js';
import { linkWarnings } from '../src/network/setup-state.js';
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
  (body.steps as { key: string; state: string }[]).find((x) => x.key === key);
const doc = (id: string) => h.db.collection<NasDeviceDoc>('nas_devices').findOne({ _id: new ObjectId(id) });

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
    expect(script).toContain(':local coaIps {"198.51.100.5";"192.0.2.10";"192.0.2.11"}');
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
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'done', tries: 1 });
      expect(d?.setup?.autoVerify?.nextAt).toBeUndefined();
      expect(d?.coaProbe).toMatchObject({ attemptId: attempt });
      const probes = () =>
        h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true });
      expect(await probes()).toBe(1);
      // Nothing else due: no duplicate job, no second CoA test.
      expect(await svc().runDue()).toBe(0);
      expect(await probes()).toBe(1);
      expect(f.calls.filter((c) => c[0] === '/radius/print').length).toBe(1);

      const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(view).toMatchObject({ setupState: 'done', setupAttempt: 'reported', apiEnabled: true });
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(step(st, 'script')).toMatchObject({ state: 'warn' });
      expect(st.attempt).toMatchObject({ state: 'reported', verification: { state: 'done' } });
      // Configuration had errors and no RADIUS traffic: not complete.
      expect(st.done).toBe(false);

      // A new link: same managed password, a new attempt; the existing login does not prove it ran.
      const again = await admin.req('POST', `/api/v1/nas/${id}/setup`, {});
      expect(pwOf(again.body.script)).toBe(pwOf(script));
      const attempt2 = attemptOf(again.body.script)!;
      expect(attempt2).not.toBe(attempt);
      expect((await doc(id))?.setup?.autoVerify).toBeUndefined();
      const v = await admin.req('POST', `/api/v1/nas/${id}/setup/verify`);
      expect(v.status, JSON.stringify(v.body)).toBe(201);
      expect(v.body).toMatchObject({ api: { ok: true }, ran: false });
      const st2 = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(st2.attempt.state).toBe('issued');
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

  it('no report after a download: the server checks the attempt itself; its mark on the router proves it ran, not completion', async () => {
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
      const d = await doc(id);
      expect(d?.setup).toMatchObject({ ranAttemptId: attempt, ranEvidence: 'router-mark' });
      expect(d?.setup?.autoVerify).toMatchObject({ state: 'done' });
      const view = (await admin.req('GET', `/api/v1/nas/${id}`)).body;
      expect(view).toMatchObject({ setupAttempt: 'ran', setupCompletedAt: null });
      const st = (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
      expect(step(st, 'script')).toMatchObject({ state: 'warn' });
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
    expect(
      await h.db.collection('outbox').countDocuments({ entityId: new ObjectId(id), coaProbe: true }),
    ).toBe(1);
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
      expect(ok.body.check).toMatchObject({ ok: true, port: f.port, tls: false });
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
