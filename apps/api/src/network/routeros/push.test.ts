import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MemRouter } from '../../../test/mem-routeros.js';
import { RouterOsConnection, RouterOsError, type RouterOsTarget } from './client.js';
import {
  connectForPush,
  mustUseTls,
  parseRouterOs,
  pushMessage,
  pushSetup,
  PushError,
  safeText,
  supportedMajor,
  type PushAttempt,
  type PushConn,
  type PushParams,
} from './push.js';
import { PAY_SECTION } from './setup-script.js';

// Synthetic values only (documentation ranges, fake passwords).
const ENGINEER = 'noc-eng';
const ENGINEER_PW = 'fake-engineer-pw-7Qx';
const PANEL_PW = 'fake-panel-pw-3Kd';
const params = (p: Partial<PushParams> = {}): PushParams => ({
  username: ENGINEER,
  radiusIp: '198.51.100.7',
  radiusSecret: 'fake-radius-secret',
  authPort: 11812,
  acctPort: 11813,
  srcAddress: '203.0.113.20',
  interimSeconds: 300,
  coaPort: 3799,
  coaIps: ['198.51.100.7'],
  fallbackIp: '',
  apiIps: ['198.51.100.9'],
  apiPassword: PANEL_PW,
  writePolicy: false,
  attemptId: 'a1b2c3d4',
  appIp: '198.51.100.7',
  payPort: 8089,
  payDomains: ['pay.example.net'],
  ...p,
});

function router(opts: { version?: string; group?: string } = {}) {
  const r = new MemRouter({ version: opts.version });
  r.user(ENGINEER, ENGINEER_PW, opts.group ?? 'full');
  r.add('/ip/address', { address: '203.0.113.20/24', interface: 'ether1' });
  // The operator's own rules: the CoA rules go above them, in order.
  r.add('/ip/firewall/filter', { chain: 'input', action: 'accept', comment: 'operator: established' });
  r.add('/ip/firewall/filter', { chain: 'input', action: 'drop', comment: 'operator: drop rest' });
  return r;
}
const msgOpts = {
  username: ENGINEER,
  panelIps: ['198.51.100.9'],
  requireTls: false,
  port: undefined as number | undefined,
};
const writes = (r: MemRouter) => r.calls.filter((c) => !c.words[0]!.endsWith('/print'));
const fwComments = (r: MemRouter) => r.t('/ip/firewall/filter').map((x) => x.comment);

describe('API push: the setup commands', () => {
  it('fresh v6: RADIUS, PPP AAA, CoA listener and rules, the panel group and user', async () => {
    const r = router();
    const out = await pushSetup(r.as(ENGINEER), params());
    expect(out).toMatchObject({ routerOs: '6.49.20 (long-term)', major: '6', identity: 'lab-chr' });
    expect(out.steps.map((s) => s.key)).toEqual([
      'preflight',
      'radius',
      'ppp-aaa',
      'coa-listener',
      'coa-firewall',
      'pay-page',
      'api-group',
      'api-user',
    ]);
    expect(r.t('/radius')).toEqual([
      expect.objectContaining({
        address: '198.51.100.7',
        service: 'ppp',
        secret: 'fake-radius-secret',
        'authentication-port': '11812',
        'accounting-port': '11813',
        timeout: '1s',
        'src-address': '203.0.113.20',
        comment: 'isp-radius primary a=a1b2c3d4',
      }),
    ]);
    expect(r.t('/ppp/aaa')[0]).toEqual({ 'use-radius': 'true', accounting: 'true', 'interim-update': '5m' });
    expect(r.t('/radius/incoming')[0]).toEqual({ accept: 'true', port: '3799' });
    expect(fwComments(r)).toEqual([
      'isp-radius: CoA from RADIUS a=a1b2c3d4',
      'isp-radius: CoA from others',
      'operator: established',
      'operator: drop rest',
    ]);
    expect(r.t('/user/group').find((g) => g.name === 'isp-radius-api')).toMatchObject({
      policy: 'api,read,test',
      comment: 'isp-radius',
    });
    expect(r.t('/user').find((u) => u.name === 'isp-radius-api')).toMatchObject({
      group: 'isp-radius-api',
      password: PANEL_PW,
      address: '198.51.100.9/32',
      comment: 'isp-radius',
    });
    // The engineer's own user is never changed; no API service or API firewall rule is touched (D6).
    expect(r.t('/user').find((u) => u.name === ENGINEER)).toEqual(
      expect.objectContaining({ group: 'full', password: ENGINEER_PW }),
    );
    expect(writes(r).some((c) => /^\/ip\/service\//.test(c.words[0]!))).toBe(false);
    expect(fwComments(r).filter((c) => /api/i.test(c ?? ''))).toEqual([]);
  });

  it('v7 is detected and configured the same way', async () => {
    const r = router({ version: '7.25.3 (stable)' });
    const out = await pushSetup(r.as(ENGINEER), params());
    expect(out.major).toBe('7');
    expect(r.t('/radius')).toHaveLength(1);
    expect(r.t('/user').filter((u) => u.name === 'isp-radius-api')).toHaveLength(1);
  });

  it('resubmit is idempotent: nothing is duplicated, unchanged CoA rules are kept, the new attempt is marked', async () => {
    const r = router();
    await pushSetup(r.as(ENGINEER), params());
    const before = JSON.stringify([...r.tables]);
    r.calls.length = 0;
    const out = await pushSetup(r.as(ENGINEER), params({ attemptId: 'e5f6a7b8' }));
    expect(out.steps.find((s) => s.key === 'coa-firewall')).toEqual({ key: 'coa-firewall', changed: false });
    expect(r.t('/radius')).toHaveLength(1);
    expect(r.t('/radius')[0]!.comment).toBe('isp-radius primary a=e5f6a7b8');
    expect(r.t('/ip/firewall/filter')).toHaveLength(4);
    expect(r.t('/user/group').filter((g) => g.name === 'isp-radius-api')).toHaveLength(1);
    expect(r.t('/user').filter((u) => u.name === 'isp-radius-api')).toHaveLength(1);
    expect(writes(r).filter((c) => /\/(add|remove|move)$/.test(c.words[0]!))).toEqual([]);
    // Same state apart from the RADIUS entry's attempt mark.
    expect(JSON.stringify([...r.tables]).replace('e5f6a7b8', 'a1b2c3d4')).toBe(before);
  });

  it('changed CoA sources: new rules above, in order, then the old ones removed', async () => {
    const r = router();
    await pushSetup(r.as(ENGINEER), params());
    await pushSetup(r.as(ENGINEER), params({ fallbackIp: '192.0.2.44', attemptId: 'c0ffee00' }));
    const rules = r.t('/ip/firewall/filter');
    expect(rules.map((x) => [x.comment, x['src-address'] ?? ''])).toEqual([
      ['isp-radius: CoA from RADIUS a=c0ffee00', '198.51.100.7'],
      ['isp-radius: CoA from RADIUS a=c0ffee00', '192.0.2.44'],
      ['isp-radius: CoA from others', ''],
      ['operator: established', ''],
      ['operator: drop rest', ''],
    ]);
  });

  it('expired → pay page: the setup script’s rule, above the operator’s, exactly once however often it runs', async () => {
    const r = router();
    const theirs = [
      { chain: 'srcnat', action: 'masquerade', 'out-interface': 'ether1', comment: 'operator: nat' },
      { chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', 'dst-port': '80', comment: 'operator: web' },
    ];
    // A Hotspot's own rules stay on top; nothing can go above them.
    r.add('/ip/firewall/nat', { chain: 'dstnat', action: 'jump', dynamic: 'true' });
    for (const x of theirs) r.add('/ip/firewall/nat', x);
    r.add('/ip/firewall/address-list', {
      list: 'isp-pay-allow',
      address: 'old.example.net',
      comment: 'isp-radius',
    });
    r.add('/ip/firewall/address-list', { list: 'isp-pay-allow', address: '192.0.2.80', comment: 'operator' });
    const nat = () => r.t('/ip/firewall/nat').map(({ '.id': _id, ...x }) => x);
    // The rule as the one-line setup writes it.
    const line = /nat add (chain=.*) comment="\$tag(.*?)"/.exec(PAY_SECTION)!;
    const rule = (appIp: string) => ({
      ...Object.fromEntries(
        line[1]!
          .replace('$appIp', appIp)
          .replace('$payPort', '8089')
          .split(' ')
          .map((x) => x.split('=') as [string, string]),
      ),
      comment: `isp-radius${line[2]}`,
    });
    for (const [appIp, changed] of [
      ['198.51.100.7', true],
      ['198.51.100.7', false],
      ['198.51.100.8', true],
    ] as const) {
      const out = await pushSetup(r.as(ENGINEER), params({ appIp }));
      expect(out.steps.find((s) => s.key === 'pay-page')).toEqual({ key: 'pay-page', changed });
      expect(nat()).toEqual([expect.objectContaining({ dynamic: 'true' }), rule(appIp), ...theirs]);
      expect(
        r
          .t('/ip/firewall/address-list')
          .map((x) => `${x.address} ${x.comment}`)
          .sort(),
      ).toEqual(['192.0.2.80 operator', `${appIp} isp-radius`, 'pay.example.net isp-radius']);
    }
    // Switched off, or below a rule the operator put above it: right again after the next setup.
    r.t('/ip/firewall/nat')[1]!.disabled = 'true';
    r.t('/ip/firewall/nat').splice(1, 0, ...r.t('/ip/firewall/nat').splice(3, 1));
    await pushSetup(r.as(ENGINEER), params({ appIp: '198.51.100.8' }));
    expect(nat()).toEqual([
      expect.objectContaining({ dynamic: 'true' }),
      rule('198.51.100.8'),
      theirs[1],
      theirs[0],
    ]);
  });

  it('expired → pay page: the panel’s name may resolve to the server’s own address', async () => {
    const list = (r: MemRouter) =>
      r.t('/ip/firewall/address-list').map((x) => [x.address, x.dynamic === 'true']);
    const r = router();
    r.dns['pay.example.net'] = '198.51.100.7';
    await pushSetup(r.as(ENGINEER), params());
    expect(list(r)).toEqual([
      ['198.51.100.7', false],
      ['pay.example.net', false],
    ]);
    // A list that already has the address only through the name (an earlier setup stopped there).
    const half = router();
    half.dns['pay.example.net'] = '198.51.100.7';
    await half
      .as(ENGINEER)
      .run([
        '/ip/firewall/address-list/add',
        '=list=isp-pay-allow',
        '=address=pay.example.net',
        '=comment=isp-radius',
      ]);
    await pushSetup(half.as(ENGINEER), params());
    expect(list(half)).toEqual([
      ['pay.example.net', false],
      ['198.51.100.7', true],
    ]);
    expect(half.t('/ip/firewall/nat')).toHaveLength(1);
  });

  it('an operator’s own RADIUS entry for this server is left as it is', async () => {
    const r = router();
    r.add('/radius', { address: '198.51.100.7', service: 'ppp,login', secret: 'theirs', comment: 'noc' });
    const out = await pushSetup(r.as(ENGINEER), params());
    expect(out.steps.find((s) => s.key === 'radius')).toEqual({
      key: 'radius',
      changed: false,
      note: 'foreign-entry',
    });
    expect(r.t('/radius')).toEqual([expect.objectContaining({ secret: 'theirs', comment: 'noc' })]);
  });

  it('read-only takes an earlier write right away (RouterOS merges policies)', async () => {
    const r = router();
    const policy = () => r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy;
    await pushSetup(r.as(ENGINEER), params({ writePolicy: true }));
    expect(policy()).toBe('api,read,write,test');
    await pushSetup(r.as(ENGINEER), params());
    expect(policy()).toBe('api,read,test');
  });

  it('src-address only when the router owns the registered IP', async () => {
    const r = router();
    await pushSetup(r.as(ENGINEER), params({ srcAddress: '203.0.113.99' }));
    expect(r.t('/radius')[0]!['src-address']).toBeUndefined();
  });

  it('never reads the RADIUS secret back; the engineer’s password is never sent after the login', async () => {
    const r = router();
    await pushSetup(r.as(ENGINEER), params());
    await pushSetup(r.as(ENGINEER), params());
    for (const c of r.calls.filter((x) => x.words[0] === '/radius/print'))
      expect(c.words.find((w) => w.startsWith('=.proplist='))).not.toMatch(/secret/);
    expect(JSON.stringify(r.calls)).not.toContain(ENGINEER_PW);
  });

  it('an existing isp-radius-api user and group with the isp-radius marker are updated, not duplicated', async () => {
    const r = router();
    r.add('/user/group', { name: 'isp-radius-api', policy: 'api,read', comment: 'isp-radius' });
    r.user('isp-radius-api', 'old-fake-pw', 'isp-radius-api', { comment: 'isp-radius' });
    await pushSetup(r.as(ENGINEER), params());
    expect(r.t('/user').filter((u) => u.name === 'isp-radius-api')).toEqual([
      expect.objectContaining({ password: PANEL_PW, address: '198.51.100.9/32' }),
    ]);
    expect(r.t('/user/group').find((g) => g.name === 'isp-radius-api')!.policy).toBe('api,read,test');
  });
});

describe('API push: stops before any write', () => {
  const refused = async (r: MemRouter, p: Partial<PushParams>, code: PushError['code']) => {
    const e = await pushSetup(r.as(p.username ?? ENGINEER), params(p)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PushError);
    expect((e as PushError).code).toBe(code);
    expect(writes(r)).toEqual([]);
    return e as PushError;
  };

  it.each([
    ['6.40.8 (bugfix)', 'older than 6.43'],
    ['6.42.12', 'older than 6.43'],
    ['5.26', 'not supported'],
    ['8.0', 'not supported'],
    ['', 'not supported'],
  ])('RouterOS %s: %s', async (version, message) => {
    const e = await refused(router({ version }), {}, 'version');
    expect(e.message).toBe(message);
    expect(e.detail.routerOs).toBe(version);
  });

  it('the engineer’s group lacks write or policy', async () => {
    const r = router({ group: 'read' });
    const e = await refused(r, {}, 'rights');
    expect(e.detail.missing).toEqual(['write', 'policy']);
  });

  it('the engineer logs in as the panel’s own user', async () => {
    const r = router();
    r.user('isp-radius-api', 'x-fake', 'full', { comment: 'isp-radius' });
    await refused(r, { username: 'isp-radius-api' }, 'own-user');
  });

  it('an isp-radius-api user without the isp-radius marker (D5)', async () => {
    const r = router();
    r.user('isp-radius-api', 'someone-elses-fake', 'read', { comment: 'monitoring' });
    await refused(r, {}, 'foreign-user');
    expect(r.t('/user').find((u) => u.name === 'isp-radius-api')!.password).toBe('someone-elses-fake');
  });

  it('an isp-radius-api group without the marker', async () => {
    const r = router();
    r.add('/user/group', { name: 'isp-radius-api', policy: 'read,api' });
    await refused(r, {}, 'foreign-group');
  });
});

describe('API push: unreadable rights stop before any write', () => {
  it.each([
    [
      'the engineer’s user cannot be read',
      (w: string[]) => w[0] === '/user/print' && w[1] === `?name=${ENGINEER}`,
    ],
    [
      'the engineer’s group cannot be read',
      (w: string[]) => w[0] === '/user/group/print' && w[1] === '?name=full',
    ],
  ])('%s', async (_, hide) => {
    const r = router();
    const conn = r.as(ENGINEER);
    const hidden: PushConn = {
      run: (w) =>
        hide(w) ? Promise.reject(new RouterOsError('trap', 'not enough permissions (9)')) : conn.run(w),
      close: () => {},
    };
    const e = (await pushSetup(hidden, params()).catch((x: unknown) => x)) as PushError;
    expect(e).toMatchObject({ code: 'rights-unreadable' });
    expect(writes(r)).toEqual([]);
    expect(pushMessage(e, msgOpts)).toMatch(/could not read your user’s rights.*changed nothing/);
  });

  it('a group listed without its policy is unreadable too; a lost connection stays a connection error', async () => {
    const r = router();
    const conn = r.as(ENGINEER);
    const noPolicy: PushConn = {
      run: (w) =>
        w[0] === '/user/group/print' && w[1] === '?name=full'
          ? Promise.resolve({ re: [{}], done: {} })
          : conn.run(w),
      close: () => {},
    };
    expect(await pushSetup(noPolicy, params()).catch((x: unknown) => (x as PushError).code)).toBe(
      'rights-unreadable',
    );
    const lost: PushConn = {
      run: (w) =>
        w[0] === '/user/print'
          ? Promise.reject(new RouterOsError('closed', 'Router closed the API connection'))
          : conn.run(w),
      close: () => {},
    };
    const e = await pushSetup(lost, params()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RouterOsError);
    expect(writes(r)).toEqual([]);
  });
});

describe('API push: a refused command mid-way', () => {
  it('names the step, never echoes words, secrets or passwords; a resubmit completes without duplicates', async () => {
    const r = router();
    const conn = r.as(ENGINEER);
    // A trap that echoes what it was given (some RouterOS versions do).
    const echo = `failure: =interim-update=5m fake-radius-secret ${PANEL_PW} ${ENGINEER_PW} bad\x07value`;
    const refusing: PushConn = {
      run: (w) => (w[0] === '/ppp/aaa/set' ? Promise.reject(new RouterOsError('trap', echo)) : conn.run(w)),
      close: () => {},
    };
    const e = (await pushSetup(refusing, params()).catch((x: unknown) => x)) as PushError;
    expect(e).toMatchObject({ code: 'trap', detail: { step: 'ppp-aaa' } });
    // The engineer's password is redacted by the caller (it never reaches pushSetup).
    const shown = pushMessage(new PushError('trap', safeText(e.message, [ENGINEER_PW]), e.detail), msgOpts);
    for (const bad of ['fake-radius-secret', PANEL_PW, ENGINEER_PW, '=interim-update=', '\x07'])
      expect(shown).not.toContain(bad);
    expect(shown).toContain('step “ppp-aaa”');
    expect(r.t('/radius')).toHaveLength(1);
    await pushSetup(r.as(ENGINEER), params({ attemptId: 'f00dfeed' }));
    expect(r.t('/radius')).toHaveLength(1);
    expect(r.t('/ip/firewall/filter')).toHaveLength(4);
    expect(r.t('/user').filter((u) => u.name === 'isp-radius-api')).toHaveLength(1);
  });

  it('safeText: secrets, API words and control characters out; capped', () => {
    expect(safeText('no =secret=abc here s3cr3t\r\n', ['s3cr3t'])).toBe('no [redacted] here [redacted]  ');
    expect(safeText('x'.repeat(500), [])).toHaveLength(200);
    expect(safeText('a', ['', 'a'])).toBe('[redacted]');
  });
});

describe('API push: messages for the engineer', () => {
  const at = (kind: PushAttempt['kind'], port = 8729, tls = true, tlsUp = false): PushAttempt => ({
    port,
    tls,
    kind,
    tlsUp,
  });
  const t = (attempts: PushAttempt[], o: Partial<typeof msgOpts> = {}) =>
    pushMessage(new PushError('transport', 'x', { attempts }), { ...msgOpts, ...o });

  it('wrong password, IP not allowed, service off, port closed, firewall drop, slow, TLS-only', () => {
    expect(t([at('login', 8729, true, true)])).toContain(
      'and also when it saw too many recent logins: if all three are right, wait a minute and submit again.',
    );
    expect(t([at('login', 8729, true, true)])).toMatch(
      /refused user "noc-eng" on port 8729.*198\.51\.100\.9\/32/,
    );
    expect(t([at('portClosed'), at('refused', 8728, false)])).toMatch(
      /Port 8728 dropped.*IP → Services → api → Available From/,
    );
    expect(t([at('portClosed'), at('portClosed', 8728, false)])).toBe(
      'Nothing listens on 8729 or 8728: turn on IP → Services → api-ssl or api.',
    );
    expect(t([at('portClosed', 2001), at('portClosed', 2001, false)], { port: 2001 })).toBe(
      'Nothing listens on port 2001 (encrypted or plain). Check the port under More.',
    );
    expect(t([at('offline'), at('offline', 8728, false)])).toMatch(
      /No answer on port 8729 or 8728: allow 198\.51\.100\.9\/32/,
    );
    expect(t([at('timeout', 8729, true, true)])).toMatch(/did not finish the login in time/);
    expect(t([at('portClosed')], { requireTls: true })).toMatch(/did not try the unencrypted api/);
  });

  it('version, rights, own and foreign users', () => {
    const m = (e: PushError) => pushMessage(e, msgOpts);
    expect(m(new PushError('version', 'older than 6.43', { routerOs: '6.40.8' }))).toBe(
      'RouterOS 6.40.8 is older than 6.43 and not supported. Upgrade to 6.49 long-term or v7, then submit again.',
    );
    expect(m(new PushError('version', 'not supported', { routerOs: '' }))).toMatch(/version unknown/);
    expect(m(new PushError('rights', 'x', { missing: ['write', 'policy'] }))).toMatch(
      /lacks the write, policy rights/,
    );
    expect(m(new PushError('own-user', 'x'))).toMatch(/panel’s own user/);
    expect(m(new PushError('foreign-user', 'x'))).toMatch(/not made by the panel.*Nothing was changed/);
    expect(m(new PushError('budget', 'x'))).toMatch(/not duplicated/);
  });
});

describe('API push: version parsing', () => {
  it('reads major and minor', () => {
    expect(parseRouterOs('6.49.20 (long-term)')).toEqual({ major: 6, minor: 49 });
    expect(parseRouterOs('7.25.3 (stable)')).toEqual({ major: 7, minor: 25 });
    expect(parseRouterOs('garbage')).toBeNull();
    expect(supportedMajor('6.43')).toBe('6');
    expect(supportedMajor('7.1rc4')).toBe('7');
  });
});

describe('API push: transport', () => {
  type Behaviour = 'ok' | RouterOsError;
  const err = (kind: RouterOsError['kind'], tlsUp = false) =>
    Object.assign(new RouterOsError(kind, kind), { tlsUp });
  const opener = (b: Record<string, Behaviour>) => {
    const tried: RouterOsTarget[] = [];
    const open = (t: RouterOsTarget): Promise<PushConn> => {
      tried.push(t);
      const x = b[`${t.tls ? 'tls' : 'plain'}:${t.port}`] ?? err('portClosed');
      return x === 'ok'
        ? Promise.resolve({ run: () => Promise.reject(new Error('unused')), close: () => {} })
        : Promise.reject(x);
    };
    return { open, tried };
  };
  const login = { host: '203.0.113.20', username: ENGINEER, password: ENGINEER_PW };
  const free = { requireTls: false };
  const route = (t: RouterOsTarget[]) => t.map((x) => `${x.tls ? 'tls' : 'plain'}:${x.port}`);

  it('TLS on 8729 first; plain is not tried when it works', async () => {
    const o = opener({ 'tls:8729': 'ok' });
    const c = await connectForPush(login, free, o.open);
    expect([c.tls, c.port]).toEqual([true, 8729]);
    expect(route(o.tried)).toEqual(['tls:8729']);
  });

  it('blank port: TLS 8729 fails before TLS is up → plain 8728', async () => {
    for (const kind of ['portClosed', 'tls', 'offline', 'refused', 'timeout'] as const) {
      const o = opener({ 'tls:8729': err(kind), 'plain:8728': 'ok' });
      const c = await connectForPush(login, free, o.open);
      expect([c.tls, c.port, route(o.tried)]).toEqual([false, 8728, ['tls:8729', 'plain:8728']]);
      expect(c.attempts.map((a) => a.kind)).toEqual([kind, 'ok']);
    }
  });

  it('a given port: TLS then plain on that same port', async () => {
    const o = opener({ 'tls:2001': err('tls'), 'plain:2001': 'ok' });
    const c = await connectForPush({ ...login, port: 2001 }, free, o.open);
    expect(route(o.tried)).toEqual(['tls:2001', 'plain:2001']);
    expect(c.tls).toBe(false);
  });

  it('TLS was up (wrong password, slow login): the password is never sent unencrypted', async () => {
    for (const e of [err('login', true), err('timeout', true), err('refused', true)]) {
      const o = opener({ 'tls:8729': e, 'plain:8728': 'ok' });
      const x = (await connectForPush(login, free, o.open).catch((y: unknown) => y)) as PushError;
      expect(x).toMatchObject({ code: 'transport' });
      expect(route(o.tried)).toEqual(['tls:8729']);
    }
  });

  it('sticky TLS / required encryption: never plain (no downgrade)', async () => {
    for (const why of [
      { tlsSince: new Date() },
      { requireEncrypted: true },
      { savedTls: true },
      { pinned: true },
    ]) {
      expect(mustUseTls(why)).toBe(true);
      const o = opener({ 'tls:8729': err('portClosed'), 'plain:8728': 'ok' });
      const x = (await connectForPush(login, { requireTls: mustUseTls(why) }, o.open).catch(
        (y: unknown) => y,
      )) as PushError;
      expect(x.code).toBe('transport');
      expect(x.detail.attempts).toEqual([{ port: 8729, tls: true, kind: 'portClosed', tlsUp: false }]);
      expect(route(o.tried)).toEqual(['tls:8729']);
    }
    expect(mustUseTls({ tlsSince: null, savedTls: false })).toBe(false);
  });

  it('the pin goes on the TLS attempt for the pinned port only', async () => {
    const o = opener({ 'tls:8729': 'ok' });
    await connectForPush(
      login,
      { requireTls: true, pin: { port: 8729, fingerprint: 'ab'.repeat(32) } },
      o.open,
    );
    expect(o.tried[0]!.pin).toBe('ab'.repeat(32));
    const o2 = opener({ 'tls:2001': 'ok' });
    await connectForPush(
      { ...login, port: 2001 },
      { requireTls: true, pin: { port: 8729, fingerprint: 'ab'.repeat(32) } },
      o2.open,
    );
    expect(o2.tried[0]!.pin).toBeUndefined();
  });

  it('both fail: every attempt is reported; other errors (destination) pass through', async () => {
    const o = opener({ 'tls:8729': err('offline'), 'plain:8728': err('refused') });
    const x = (await connectForPush(login, free, o.open).catch((y: unknown) => y)) as PushError;
    expect(x.detail.attempts!.map((a) => [a.tls, a.port, a.kind])).toEqual([
      [true, 8729, 'offline'],
      [false, 8728, 'refused'],
    ]);
    const boom = new Error('destination refused');
    await expect(connectForPush(login, free, () => Promise.reject(boom))).rejects.toBe(boom);
  });
});

describe('API push over real sockets', () => {
  let dir = '';
  let key = '';
  let cert = '';
  let haveOpenssl = true;
  const closers: (() => Promise<void>)[] = [];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'push-'));
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=push.test',
          '-keyout',
          join(dir, 'k.pem'),
          '-out',
          join(dir, 'c.pem'),
        ],
        { stdio: 'ignore' },
      );
      key = readFileSync(join(dir, 'k.pem'), 'utf8');
      cert = readFileSync(join(dir, 'c.pem'), 'utf8');
    } catch {
      haveOpenssl = false;
    }
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const open = (t: RouterOsTarget) => RouterOsConnection.open({ ...t, host: '127.0.0.1' });

  // The TLS hello is no API sentence: the handshake fails or times out before any login (which kind depends on timing).
  it('plain api port: TLS fails before login, plain on the same port logs in and the push completes', async () => {
    const r = router();
    const s = await r.serve();
    closers.push(s.close);
    const c = await connectForPush(
      { host: '127.0.0.1', port: s.port, username: ENGINEER, password: ENGINEER_PW },
      { requireTls: false },
      open,
    );
    try {
      expect(c.tls).toBe(false);
      expect(c.attempts).toEqual([
        {
          port: s.port,
          tls: true,
          kind: expect.stringMatching(/^(tls|timeout|refused|closed)$/),
          tlsUp: false,
        },
        { port: s.port, tls: false, kind: 'ok', tlsUp: false },
      ]);
      await pushSetup(c.conn, params());
    } finally {
      c.conn.close();
    }
    expect(r.t('/user').some((u) => u.name === 'isp-radius-api')).toBe(true);
  }, 15_000);

  it('api-ssl: logs in over TLS; a wrong password over TLS never falls back to plain', async ({ skip }) => {
    if (!haveOpenssl) skip();
    const r = router();
    const s = await r.serve({ tls: { key, cert } });
    closers.push(s.close);
    const ok = await connectForPush(
      { host: '127.0.0.1', port: s.port, username: ENGINEER, password: ENGINEER_PW },
      { requireTls: false },
      open,
    );
    ok.conn.close();
    expect(ok.tls).toBe(true);
    const bad = (await connectForPush(
      { host: '127.0.0.1', port: s.port, username: ENGINEER, password: 'wrong-fake' },
      { requireTls: false },
      open,
    ).catch((y: unknown) => y)) as PushError;
    expect(bad.detail.attempts).toEqual([{ port: s.port, tls: true, kind: 'login', tlsUp: true }]);
  });

  it('a pinned certificate that changed: refused, and plain is not tried (pinned → TLS only)', async ({
    skip,
  }) => {
    if (!haveOpenssl) skip();
    const r = router();
    const s = await r.serve({ tls: { key, cert } });
    closers.push(s.close);
    const x = (await connectForPush(
      { host: '127.0.0.1', port: s.port, username: ENGINEER, password: ENGINEER_PW },
      { requireTls: mustUseTls({ pinned: true }), pin: { port: s.port, fingerprint: '00'.repeat(32) } },
      open,
    ).catch((y: unknown) => y)) as PushError;
    expect(x.detail.attempts).toEqual([{ port: s.port, tls: true, kind: 'tls', tlsUp: false }]);
  });
});
