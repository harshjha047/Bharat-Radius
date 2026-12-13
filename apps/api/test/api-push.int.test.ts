import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NasDeviceDoc } from '@isp/db-mongo';
import { RouterSetupService } from '../src/network/router-setup.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';
import { MemRouter } from './mem-routeros.js';

// Synthetic values only.
const RADIUS_IP = '198.51.100.5';
const PANEL_IP = '192.0.2.10';
const ENGINEER = 'noc-eng';
const ENGINEER_PW = 'Canary-Engineer-Pw-91x';

let h: Harness;
let admin: Client;
let support: Client;
let otherAdmin: Client;
let tenantId: ObjectId;
const closers: (() => Promise<void>)[] = [];
const col = () => h.db.collection<NasDeviceDoc>('nas_devices');
const doc = (id: string) => col().findOne({ _id: new ObjectId(id) });
const svc = () => h.app.get(RouterSetupService);
let nextIp = 20;

/** A new router in the panel and its RouterOS (with the engineer's admin user) on its own loopback address. */
async function router(opts: { version?: string; group?: string } = {}) {
  const ip = `127.0.0.${nextIp++}`;
  const r = new MemRouter({ version: opts.version });
  r.user(ENGINEER, ENGINEER_PW, opts.group ?? 'full');
  r.add('/ip/firewall/filter', { chain: 'input', action: 'drop', comment: 'operator: drop rest' });
  const s = await r.serve({ host: ip });
  closers.push(s.close);
  const n = await admin.req('POST', '/api/v1/nas', { name: `push-${ip}`, ip });
  expect(n.status, JSON.stringify(n.body)).toBe(201);
  return { r, port: s.port, id: n.body.id as string, secret: n.body.radiusSecret as string };
}
const push = (c: Client, id: string, body: Record<string, unknown>) =>
  c.req('POST', `/api/v1/nas/${id}/setup/push`, body);
const status = async (id: string) => (await admin.req('GET', `/api/v1/nas/${id}/setup/status`)).body;
/** Everything the panel stored or logged for this router: never the engineer's password. */
async function stored(id: string) {
  const audit = await h.db.collection('audit_logs').find({ 'entity.id': id }).toArray();
  const limits = await h.db.collection('rate_limits').find({}).toArray();
  return JSON.stringify([await doc(id), audit, limits]);
}

beforeAll(async () => {
  h = await startHarness({
    RADIUS_PUBLIC_HOST: RADIUS_IP,
    ROUTER_API_SOURCE_IPS: PANEL_IP,
    ROUTER_PUSH_LOGIN_FAILS: '2',
  });
  tenantId = await seedTenant(h.db, 'push', HOST);
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId,
      email: 'admin@push.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  support = await signIn(
    h,
    await seedUser(h, { tenantId, email: 'sup@push.in', roles: [await roleId(h.db, 'Support')] }),
  );
  const o = await seedTenant(h.db, 'otherpush');
  otherAdmin = await signIn(
    h,
    await seedUser(h, {
      tenantId: o,
      email: 'admin@otherpush.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
    'otherpush',
  );
});
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await h.db.collection('rate_limits').deleteMany({});
});
afterAll(() => h?.close());

describe('one-click setup (API push)', () => {
  it('plain-only router: TLS tried first, plain used; configured, verified, confirmed → operational; no credential kept', async () => {
    const { r, port, id, secret } = await router();
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      state: 'configured',
      username: ENGINEER,
      routerOs: '6.49.20 (long-term)',
      transport: { port, tls: false },
      tlsTried: { port },
      plainUsed: true,
      operational: false,
    });
    expect(res.body.warnings[0]).toMatch(/^Unencrypted: .*Delete or disable the temporary admin API user/);
    expect(JSON.stringify(res.body)).not.toContain(ENGINEER_PW);

    // The router: RADIUS (with this push's mark), PPP AAA, CoA, the panel's address-limited user.
    expect(r.t('/radius')).toEqual([
      expect.objectContaining({
        address: RADIUS_IP,
        secret,
        comment: `isp-radius primary a=${res.body.id}`,
      }),
    ]);
    expect(r.t('/user').find((u) => u.name === 'isp-radius-api')).toMatchObject({
      address: `${PANEL_IP}/32`,
      group: 'isp-radius-api',
    });

    // The panel keeps only its own user (encrypted), never the engineer's login.
    const n = (await doc(id))!;
    expect(n.api).toMatchObject({ enabled: true, port, tls: false, username: 'isp-radius-api' });
    expect(n.routerOsVersion).toBe('6');
    expect(n.apiTlsSince).toBeUndefined();
    expect(await stored(id)).not.toContain(ENGINEER_PW);

    // Audit: version, transport, TLS tried and how it ended, plain used.
    const audited = JSON.stringify(
      await h.db.collection('audit_logs').find({ action: 'nas.setup_push', 'entity.id': id }).toArray(),
    );
    expect(audited).toContain('"plainUsed":true');
    expect(audited).toContain('"routerOs":"6.49.20 (long-term)"');
    expect(audited).toMatch(/"tlsTried":\{"port":\d+,"kind":"(tls|timeout|refused|closed)"\}/);

    // Logins: the engineer once, then the panel's user once (its check also did Verify's reads; plain fallback adds a
    // TLS handshake, not a login).
    expect(r.logins).toEqual([ENGINEER, 'isp-radius-api']);
    // Verification ran right away over the panel's user; the router answers the test CoA (workers are not running).
    let st = await status(id);
    expect(st.manual).toMatchObject({ source: 'api-push', state: 'checking' });
    await col().updateOne(
      { _id: new ObjectId(id) },
      { $set: { 'coaProbe.at': new Date(Date.now() + 1000), 'coaProbe.result': 'nak' } },
    );
    st = await status(id);
    expect(st.manual.state).toBe('verified');
    expect(st.push).toMatchObject({ operational: false, confirm: { state: 'scheduled' } });
    expect(st.waiting).toBe(true);

    // ~60 s later: the second readback (due now) over the panel's user.
    await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'apiPush.confirm.nextAt': new Date() } });
    const engineerCalls = r.calls.filter((c) => c.user === ENGINEER).length;
    expect(await svc().runPushConfirms()).toBe(1);
    expect(r.calls.filter((c) => c.user === ENGINEER)).toHaveLength(engineerCalls);
    st = await status(id);
    expect(st.push).toMatchObject({ operational: true, confirm: { state: 'ok' } });
    // The second readback is the third and last login of the setup.
    expect(r.logins).toEqual([ENGINEER, 'isp-radius-api', 'isp-radius-api']);
  });

  it('resubmit is idempotent; the panel password stays the same', async () => {
    const { r, port, id } = await router();
    expect((await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port })).status).toBe(201);
    const pw = r.t('/user').find((u) => u.name === 'isp-radius-api')!.password;
    // Within the minute: the push's own Verify still runs.
    const again = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.steps.find((s: { key: string }) => s.key === 'coa-firewall')).toMatchObject({
      changed: false,
    });
    expect(r.t('/radius')).toHaveLength(1);
    expect(r.t('/user').filter((u) => u.name === 'isp-radius-api')).toEqual([
      expect.objectContaining({ password: pw }),
    ]);
    expect(r.t('/ip/firewall/filter')).toHaveLength(3);
    expect((await status(id)).manual).toMatchObject({ source: 'api-push', state: 'checking' });
    expect((await doc(id))!.manualConfig!.requestedAt.getTime()).toBeGreaterThanOrEqual(
      (await doc(id))!.apiPush!.requestedAt.getTime(),
    );
  });

  it('a second readback that finds the settings reverted fails the confirmation (not operational)', async () => {
    const { r, port, id } = await router();
    expect((await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port })).status).toBe(201);
    r.t('/ppp/aaa')[0]!['use-radius'] = 'false';
    await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'apiPush.confirm.nextAt': new Date() } });
    await svc().runPushConfirms();
    const st = await status(id);
    expect(st.push).toMatchObject({ operational: false, confirm: { state: 'failed' } });
    expect(st.push.confirm.message).toMatch(/no longer match/);
  });

  it('C-1: Retry verify after a failed second readback runs Verify and the readback again', async () => {
    const { r, port, id } = await router();
    expect((await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port })).status).toBe(201);
    r.t('/ppp/aaa')[0]!['use-radius'] = 'false';
    await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'apiPush.confirm.nextAt': new Date() } });
    await svc().runPushConfirms();
    expect((await status(id)).push.outcome).toBe('failed');
    // Fixed on the router, then Retry verify (the panel's own user; the engineer's login is not needed).
    r.t('/ppp/aaa')[0]!['use-radius'] = 'true';
    await col().updateOne({ _id: new ObjectId(id) }, { $unset: { verifyAt: '' } });
    const v = await admin.req('POST', `/api/v1/nas/${id}/setup/manual-verify`);
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect((await doc(id))!.apiPush!.confirm).toMatchObject({ state: 'scheduled', tries: 0 });
    await col().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          'coaProbe.at': new Date(Date.now() + 1000),
          'coaProbe.result': 'nak',
          'apiPush.confirm.nextAt': new Date(),
        },
      },
    );
    await svc().runPushConfirms();
    expect((await status(id)).push).toMatchObject({ outcome: 'operational', operational: true });
  });

  it.each([
    ['/radius/print', 'radius', 'Could not read /radius.'],
    ['/ppp/aaa/print', 'ppp-aaa', 'Could not read /ppp aaa.'],
    ['/radius/incoming/print', 'coa-config', 'Could not read /radius incoming.'],
  ])(
    'a failed read (%s) on the panel user’s shared connection fails Verify and never passes it',
    async (cmd, key, detail) => {
      const { r, port, id } = await router();
      // Refused only in the panel user's first session: the push's check, whose reads Verify uses.
      r.trapOn = (w, user) =>
        user === 'isp-radius-api' && r.logins.filter((u) => u === user).length === 1 && w[0] === cmd
          ? 'not enough permissions (9)'
          : null;
      const before = (await doc(id))!.coaProbe;
      const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      let st = await status(id);
      expect(st.manual).toMatchObject({ source: 'api-push', state: 'failed' });
      expect(st.manual.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key, state: 'fail', detail }),
          expect.objectContaining({ key: 'coa', state: 'skip' }),
        ]),
      );
      // No test CoA was queued for a failed readback.
      expect((await doc(id))!.coaProbe).toEqual(before);
      expect(st.push).toMatchObject({ outcome: 'failed', operational: false });
      // The second readback (a new session, reads fine) cannot turn it operational.
      r.trapOn = null;
      await col().updateOne({ _id: new ObjectId(id) }, { $set: { 'apiPush.confirm.nextAt': new Date() } });
      await svc().runPushConfirms();
      st = await status(id);
      expect(st.push.confirm.state).toBe('ok');
      expect(st.push).toMatchObject({ outcome: 'failed', operational: false });
      expect(st.manual.state).toBe('failed');
    },
  );

  it('wrong password: 424 with the login text, audited, counted; the limit stops the next try before connecting', async () => {
    const { r, port, id } = await router();
    const bad = await push(admin, id, { username: ENGINEER, password: 'Wrong-Canary-Pw-1', port });
    expect(bad.status).toBe(424);
    expect(bad.body.error.message).toMatch(/refused user "noc-eng"/);
    expect(JSON.stringify(bad.body)).not.toContain('Wrong-Canary-Pw-1');
    expect(await stored(id)).not.toContain('Wrong-Canary-Pw-1');
    expect((await doc(id))!.apiPush).toMatchObject({ state: 'failed', username: ENGINEER });
    expect((await push(admin, id, { username: ENGINEER, password: 'Wrong-Canary-Pw-2', port })).status).toBe(
      424,
    );
    const calls = r.calls.length;
    const limited = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(limited.status).toBe(429);
    expect(r.calls.length).toBe(calls);
  });

  it('TLS required (ISP setting) or TLS seen before: the plain api is never tried', async () => {
    const a = await router();
    await h.db
      .collection('tenants')
      .updateOne({ _id: tenantId }, { $set: { requireEncryptedRouterApi: true } });
    try {
      const res = await push(admin, a.id, { username: ENGINEER, password: ENGINEER_PW, port: a.port });
      expect(res.status).toBe(424);
      expect(res.body.error.message).toMatch(/did not try the unencrypted api/);
      expect(a.r.calls).toEqual([]);
      expect((await doc(a.id))!.apiPush!.attempts).toEqual([expect.objectContaining({ tls: true })]);
    } finally {
      await h.db
        .collection('tenants')
        .updateOne({ _id: tenantId }, { $unset: { requireEncryptedRouterApi: '' } });
    }
    const b = await router();
    await col().updateOne({ _id: new ObjectId(b.id) }, { $set: { apiTlsSince: new Date() } });
    const res = await push(admin, b.id, { username: ENGINEER, password: ENGINEER_PW, port: b.port });
    expect(res.status).toBe(424);
    expect(b.r.calls).toEqual([]);
  });

  it('API login page: a router where TLS worked cannot be saved as plain', async () => {
    const { id, port } = await router();
    await col().updateOne({ _id: new ObjectId(id) }, { $set: { apiTlsSince: new Date() } });
    const put = await admin.req('PUT', `/api/v1/nas/${id}/api`, {
      enabled: true,
      port,
      tls: false,
      username: 'panel',
      password: 'x-fake-pw',
      monitorPorts: [],
    });
    expect(put.status).toBe(409);
    expect(put.body.error.message).toMatch(/answered encrypted/);
  });

  it('missing rights: 409, nothing written', async () => {
    const { r, port, id } = await router({ group: 'read' });
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/lacks the write, policy rights/);
    expect(r.calls.filter((c) => !c.words[0]!.endsWith('/print'))).toEqual([]);
  });

  it('old RouterOS: 409 with the upgrade text, nothing written', async () => {
    const { r, port, id } = await router({ version: '6.40.8 (bugfix)' });
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      'RouterOS 6.40.8 (bugfix) is older than 6.43 and not supported. Upgrade to 6.49 long-term or v7, then submit again.',
    );
    expect(r.calls.filter((c) => !c.words[0]!.endsWith('/print'))).toEqual([]);
  });

  it('a refused change: 424 naming the step; no command words, secret or password in the response or audit', async () => {
    const { r, port, id, secret } = await router();
    r.trapOn = (w) =>
      w[0] === '/ppp/aaa/set'
        ? `failure: =use-radius=yes ${secret} ${ENGINEER_PW} input does not match`
        : null;
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(424);
    expect(res.body.error.message).toMatch(/step “ppp-aaa”/);
    const out = JSON.stringify(res.body) + (await stored(id));
    for (const bad of [secret, ENGINEER_PW, '=use-radius='])
      expect(out.includes(bad), `leaked ${bad.slice(0, 3)}…`).toBe(false);
  });

  it('input checks: user name with control characters → 400 without echo; other ISP → 404; no nas.write → 403', async () => {
    const { id, port } = await router();
    const bad = await push(admin, id, { username: 'eng\u0007', password: ENGINEER_PW, port });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain(ENGINEER_PW);
    expect((await push(admin, id, { username: 'x'.repeat(65), password: ENGINEER_PW })).status).toBe(400);
    expect((await push(otherAdmin, id, { username: ENGINEER, password: ENGINEER_PW, port })).status).toBe(
      404,
    );
    expect((await push(support, id, { username: ENGINEER, password: ENGINEER_PW, port })).status).toBe(403);
  });

  it('per-ISP limit: 429 once the hour’s pushes are used up', async () => {
    const { id, port } = await router();
    await h.db.collection<{ _id: string; count: number; expiresAt: Date }>('rate_limits').insertOne({
      _id: `router-push:${tenantId.toHexString()}`,
      count: 20,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(429);
    expect(res.body.error.message).toMatch(/limited to 20 runs per hour/);
  });

  it('B-1 B-4: failed logins are counted per ISP and router IP; a failed push writes one audit entry', async () => {
    const { port, id } = await router();
    const ip = (await doc(id))!.ip;
    expect((await push(admin, id, { username: ENGINEER, password: 'Wrong-Canary-Pw-3', port })).status).toBe(
      424,
    );
    const keys = (await h.db.collection('rate_limits').find({}).toArray()).map((x) => String(x._id));
    expect(keys).toContain(`router-push-login:${tenantId.toHexString()}:${ip}`);
    expect(keys.some((k) => k === `router-push-login:${ip}`)).toBe(false);
    expect(
      await h.db.collection('audit_logs').countDocuments({ action: 'nas.setup_push', 'entity.id': id }),
    ).toBe(1);
  });

  it('B-2: a submit refused because a push is running uses no quota', async () => {
    const { port, id } = await router();
    await col().updateOne(
      { _id: new ObjectId(id) },
      { $set: { apiPushLockUntil: new Date(Date.now() + 60_000) } },
    );
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already running/);
    expect(
      await h.db
        .collection('rate_limits')
        .countDocuments({ _id: `router-push:${tenantId.toHexString()}` } as never),
    ).toBe(0);
  });

  it('B-3: a short password echoed by the router is redacted too', async () => {
    const short = 'Zq!7';
    const { r, port, id } = await router();
    r.t('/user').find((u) => u.name === ENGINEER)!.password = short;
    r.trapOn = (w) => (w[0] === '/radius/incoming/set' ? `failure: got ${short} here` : null);
    const res = await push(admin, id, { username: ENGINEER, password: short, port });
    expect(res.status).toBe(424);
    expect(res.body.error.message).toMatch(/step “coa-listener”/);
    expect(JSON.stringify(res.body)).not.toContain(short);
    expect(await stored(id)).not.toContain(short);
  });

  it('an isp-radius-api user not made by the panel: 409, untouched (D5)', async () => {
    const { r, port, id } = await router();
    r.user('isp-radius-api', 'someone-elses-fake', 'read', { comment: 'monitoring' });
    const res = await push(admin, id, { username: ENGINEER, password: ENGINEER_PW, port });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not made by the panel/);
    expect(r.t('/user').find((u) => u.name === 'isp-radius-api')!.password).toBe('someone-elses-fake');
  });
});
