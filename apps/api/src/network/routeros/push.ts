/**
 * One-click onboarding: the panel logs in with the engineer's API user once and makes the same changes as the v6
 * guided blocks (guided-v6.ts), as API commands, on v6 and v7. The engineer's password is used for this connection
 * only: nothing here stores, logs or returns it.
 *
 * Every write first finds its target by .id (a ?name= / ?address= query, or a comment read back and matched here: the
 * API has no regex queries), so a resubmit changes the same entries instead of adding more. Reads never ask for the
 * RADIUS secret. API access itself (services, their firewall rules) is not changed: the engineer already allowed the
 * panel, which is how it got in.
 */
import { RouterOsError, type RouterOsErrorKind, type RouterOsReply, type RouterOsTarget } from './client.js';
import { GUIDED_GROUP } from './guided-v6.js';
import { API_USER, READ_POLICY, WRITE_POLICY } from './setup-script.js';

export interface PushConn {
  run(words: string[], timeoutMs?: number): Promise<RouterOsReply>;
  close(): void;
}
export type PushOpener = (t: RouterOsTarget) => Promise<PushConn>;

export interface PushAttempt {
  port: number;
  tls: boolean;
  kind: RouterOsErrorKind | 'ok';
  /** TLS was up on this port when it failed (wrong login, slow login): TLS works there. */
  tlsUp: boolean;
}

export type PushErrorCode =
  | 'transport'
  | 'version'
  | 'rights'
  | 'rights-unreadable'
  | 'own-user'
  | 'foreign-user'
  | 'foreign-group'
  | 'trap'
  | 'budget';

export class PushError extends Error {
  constructor(
    readonly code: PushErrorCode,
    message: string,
    readonly detail: {
      attempts?: PushAttempt[];
      routerOs?: string;
      missing?: string[];
      step?: PushStepKey;
    } = {},
  ) {
    super(message);
  }
}

/**
 * TLS only, never plain: the tenant requires encryption, TLS worked on this router before (tlsSince), its saved login
 * prefers TLS (today's F4 rule), or a certificate the setup created is pinned for it.
 */
export function mustUseTls(o: {
  requireEncrypted?: boolean;
  tlsSince?: Date | null;
  savedTls?: boolean;
  pinned?: boolean;
}): boolean {
  return !!(o.requireEncrypted || o.tlsSince || o.savedTls || o.pinned);
}

/**
 * TLS on the given port (8729 when blank), then plain on the same port (8728 when blank) only when no TLS session
 * could be set up there and TLS is not required. One at a time: the password goes out unencrypted only after TLS
 * failed before the login. Errors that are not RouterOS errors (e.g. a refused destination) are passed on.
 */
export async function connectForPush(
  login: { host: string; port?: number; username: string; password: string },
  policy: { requireTls: boolean; pin?: { port: number; fingerprint: string } | null },
  open: PushOpener,
): Promise<{ conn: PushConn; port: number; tls: boolean; attempts: PushAttempt[] }> {
  const attempts: PushAttempt[] = [];
  const tryOne = async (port: number, tls: boolean) => {
    const pin = tls && policy.pin && policy.pin.port === port ? policy.pin.fingerprint : undefined;
    try {
      const conn = await open({
        host: login.host,
        port,
        tls,
        username: login.username,
        password: login.password,
        ...(pin ? { pin } : {}),
      });
      attempts.push({ port, tls, kind: 'ok', tlsUp: tls });
      return conn;
    } catch (e) {
      if (!(e instanceof RouterOsError)) throw e;
      attempts.push({ port, tls, kind: e.kind, tlsUp: tls && e.tlsUp });
      return null;
    }
  };
  const tlsPort = login.port ?? 8729;
  const viaTls = await tryOne(tlsPort, true);
  if (viaTls) return { conn: viaTls, port: tlsPort, tls: true, attempts };
  const first = attempts[0]!;
  if (!policy.requireTls && !first.tlsUp && first.kind !== 'login') {
    const plainPort = login.port ?? 8728;
    const viaPlain = await tryOne(plainPort, false);
    if (viaPlain) return { conn: viaPlain, port: plainPort, tls: false, attempts };
  }
  throw new PushError('transport', 'The panel could not log in to the router API.', { attempts });
}

/** "6.49.20 (long-term)" → 6, 49; null when it is not a RouterOS version. */
export function parseRouterOs(v: string): { major: number; minor: number } | null {
  const m = /^\s*(\d+)\.(\d+)/.exec(v);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Supported: 6.43 and later v6 (the plain login), and v7. */
export function supportedMajor(v: string): '6' | '7' {
  const p = parseRouterOs(v);
  if (p && p.major === 6 && p.minor < 43) throw new PushError('version', 'older than 6.43', { routerOs: v });
  if (p && (p.major === 6 || p.major === 7)) return String(p.major) as '6' | '7';
  throw new PushError('version', 'not supported', { routerOs: v });
}

/** What the engineer's user needs: log in over the API, read, change settings, and manage users and groups. */
export const PUSH_RIGHTS = ['api', 'read', 'write', 'policy'] as const;

export interface PushParams {
  /** The engineer's user name (checked, never changed). */
  username: string;
  radiusIp: string;
  radiusSecret: string;
  authPort: number;
  acctPort: number;
  /** The router's registered IP: RADIUS source address only when it is an address on the router. */
  srcAddress: string;
  interimSeconds: number;
  coaPort: number;
  coaIps: string[];
  fallbackIp: string;
  /** Addresses the panel connects from: the panel's user accepts only these. Never empty (refused earlier). */
  apiIps: string[];
  /** The panel's own user's password (stored encrypted by the caller). */
  apiPassword: string;
  writePolicy: boolean;
  /** Marked on the RADIUS entry and the CoA rule, so the readback recognises this attempt (router-mark evidence). */
  attemptId: string;
  /** The pay page, and what expired customers may reach besides it. */
  appIp: string;
  payPort: number;
  payDomains: string[];
}

export type PushStepKey =
  | 'preflight'
  | 'radius'
  | 'ppp-aaa'
  | 'coa-listener'
  | 'coa-firewall'
  | 'pay-page'
  | 'api-group'
  | 'api-user';

export interface PushResult {
  routerOs: string;
  major: '6' | '7';
  identity: string;
  steps: { key: PushStepKey; changed: boolean; note?: string }[];
}

const isControl = (c: string) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127;
/** True when the text has a control character (rejected in user names). */
export const hasControl = (s: string) => Array.from(s).some(isControl);

/**
 * Router text made safe to show and audit: the given secrets and anything shaped like an API word (=name=value) are
 * removed, control characters dropped, length capped. Traps echo values on some RouterOS versions.
 */
export function safeText(text: string, secrets: readonly string[]): string {
  let t = text;
  for (const x of secrets) if (x) t = t.split(x).join('[redacted]');
  return Array.from(t.replace(/=[^\s=]+=\S*/g, '[redacted]'), (c) => (isControl(c) ? ' ' : c))
    .join('')
    .slice(0, 200);
}

const MARK = 'isp-radius';
const ours = (comment: string | undefined) => (comment ?? '').includes(MARK);
const rosTime = (s: number) => (s % 60 === 0 ? `${s / 60}m` : `${s}s`);
const bare = (a: string | undefined) => (a ?? '').replace(/\/32$/, '');

export async function pushSetup(conn: PushConn, p: PushParams): Promise<PushResult> {
  let step: PushStepKey = 'preflight';
  const run = async (words: string[]) => {
    try {
      return await conn.run(words);
    } catch (e) {
      if (e instanceof RouterOsError && e.kind === 'trap')
        throw new PushError('trap', safeText(e.message, [p.radiusSecret, p.apiPassword]), { step });
      throw e;
    }
  };
  const rows = async (words: string[]) => (await run(words)).re;
  const steps: PushResult['steps'] = [];

  // 0. Preflight: version, the engineer's rights, and the panel's names on this router. No writes before it passes.
  const res = (await rows(['/system/resource/print', '=.proplist=version']))[0] ?? {};
  const routerOs = (res.version ?? '').slice(0, 64);
  const major = supportedMajor(routerOs);
  const identity = ((await rows(['/system/identity/print']))[0]?.name ?? '').slice(0, 64);
  if (p.username === API_USER)
    throw new PushError('own-user', `${API_USER} is the panel's own user`, { routerOs });
  // The rights must be readable: unknown rights stop here, before any write (never a half-applied setup).
  const unreadable = () => new PushError('rights-unreadable', 'rights not readable', { routerOs });
  // A refused read counts as unreadable; a lost connection stays a connection failure.
  const readOrNone = (words: string[]) =>
    rows(words).catch((e: unknown) => {
      if (e instanceof PushError) return [];
      throw e;
    });
  const me = (await readOrNone(['/user/print', `?name=${p.username}`, '=.proplist=group']))[0];
  if (!me?.group) throw unreadable();
  const group = (await readOrNone(['/user/group/print', `?name=${me.group}`, '=.proplist=policy']))[0];
  if (group?.policy === undefined) throw unreadable();
  const has = new Set(group.policy.split(',').filter((x) => x && !x.startsWith('!')));
  const missing = PUSH_RIGHTS.filter((r) => !has.has(r));
  if (missing.length) throw new PushError('rights', 'missing rights', { routerOs, missing });
  const [apiUser] = await rows(['/user/print', `?name=${API_USER}`, '=.proplist=.id,comment']);
  if (apiUser && !ours(apiUser.comment))
    throw new PushError('foreign-user', `${API_USER} exists without the ${MARK} comment`, { routerOs });
  const [apiGroup] = await rows(['/user/group/print', `?name=${GUIDED_GROUP}`, '=.proplist=.id,comment']);
  if (apiGroup && !ours(apiGroup.comment))
    throw new PushError('foreign-group', `${GUIDED_GROUP} exists without the ${MARK} comment`, { routerOs });
  steps.push({ key: 'preflight', changed: false });

  // 1. RADIUS: ours added or updated; an operator's own entry for this server is left as it is (Verify checks it).
  step = 'radius';
  const radius = await rows(['/radius/print', `?address=${p.radiusIp}`, '=.proplist=.id,comment,service']);
  const mine = radius.filter((r) => ours(r.comment));
  if (radius.length > mine.length) {
    steps.push({ key: 'radius', changed: false, note: 'foreign-entry' });
  } else {
    const comment = `${MARK} primary a=${p.attemptId}`;
    const fields = [
      `=secret=${p.radiusSecret}`,
      `=authentication-port=${p.authPort}`,
      `=accounting-port=${p.acctPort}`,
      '=timeout=1s',
      `=comment=${comment}`,
      '=disabled=no',
    ];
    const ids = mine.length
      ? mine.map((r) => r['.id']!)
      : [(await run(['/radius/add', `=address=${p.radiusIp}`, '=service=ppp', ...fields])).done.ret!];
    if (mine.length) for (const id of ids) await run(['/radius/set', `=.id=${id}`, ...fields]);
    const addrs = await rows(['/ip/address/print', '=.proplist=address']);
    if (addrs.some((a) => (a.address ?? '').split('/')[0] === p.srcAddress))
      for (const id of ids) await run(['/radius/set', `=.id=${id}`, `=src-address=${p.srcAddress}`]);
    const notPpp = mine.some((r) => !(r.service ?? '').split(',').includes('ppp'));
    steps.push({ key: 'radius', changed: true, ...(notPpp ? { note: 'not-ppp' } : {}) });
  }

  // 2-3. PPP AAA with accounting; CoA listener on the router's saved CoA port.
  step = 'ppp-aaa';
  await run([
    '/ppp/aaa/set',
    '=use-radius=yes',
    '=accounting=yes',
    `=interim-update=${rosTime(p.interimSeconds)}`,
  ]);
  steps.push({ key: 'ppp-aaa', changed: true });
  step = 'coa-listener';
  await run(['/radius/incoming/set', '=accept=yes', `=port=${p.coaPort}`]);
  steps.push({ key: 'coa-listener', changed: true });

  // 4. CoA only from the RADIUS server (and a migration fallback): above the operator's rules, kept when unchanged.
  step = 'coa-firewall';
  const allow = [...new Set([...p.coaIps, ...(p.fallbackIp ? [p.fallbackIp] : [])])];
  const fw = await rows([
    '/ip/firewall/filter/print',
    '=.proplist=.id,comment,chain,protocol,dst-port,src-address,action,disabled,dynamic',
  ]);
  const old = fw.filter((r) => (r.comment ?? '').includes(`${MARK}: CoA`));
  const live = (r: Record<string, string>, action: string) =>
    r.chain === 'input' &&
    r.protocol === 'udp' &&
    r['dst-port'] === String(p.coaPort) &&
    r.action === action &&
    r.disabled !== 'true';
  const same =
    old.length === allow.length + 1 &&
    allow.every((a) => old.filter((r) => live(r, 'accept') && bare(r['src-address']) === a).length === 1) &&
    old.filter((r) => live(r, 'drop') && !r['src-address']).length === 1;
  if (same) steps.push({ key: 'coa-firewall', changed: false });
  else {
    const added: string[] = [];
    const rule = ['=chain=input', '=protocol=udp', `=dst-port=${p.coaPort}`];
    for (const a of allow)
      added.push(
        (
          await run([
            '/ip/firewall/filter/add',
            ...rule,
            `=src-address=${a}`,
            '=action=accept',
            `=comment=${MARK}: CoA from RADIUS a=${p.attemptId}`,
          ])
        ).done.ret!,
      );
    added.push(
      (await run(['/ip/firewall/filter/add', ...rule, '=action=drop', `=comment=${MARK}: CoA from others`]))
        .done.ret!,
    );
    // Above the first configured rule (an old CoA rule included: it goes below), keeping their order (CHR-019).
    const anchor = fw.find((r) => r.dynamic !== 'true')?.['.id'];
    if (anchor)
      for (const id of added)
        await run(['/ip/firewall/filter/move', `=numbers=${id}`, `=destination=${anchor}`]);
    // The earlier rules go only once the new ones are in place.
    for (const r of old) await run(['/ip/firewall/filter/remove', `=.id=${r['.id']!}`]);
    steps.push({ key: 'coa-firewall', changed: true });
  }

  // 5. Expired customers: the setup script's PAY_SECTION. Missing entries first, stale ones of ours last.
  step = 'pay-page';
  // The server's address first: a name that resolves to it brings it as a dynamic entry, and RouterOS then refuses ours.
  const want = [p.appIp, ...p.payDomains];
  const garden = await rows([
    '/ip/firewall/address-list/print',
    '?list=isp-pay-allow',
    '=.proplist=.id,address,comment,dynamic',
  ]);
  const missingHosts = want.filter((x) => !garden.some((r) => r.address === x));
  const stale = garden.filter(
    (r) => r.dynamic !== 'true' && ours(r.comment) && !want.includes(r.address ?? ''),
  );
  for (const x of missingHosts)
    await run(['/ip/firewall/address-list/add', '=list=isp-pay-allow', `=address=${x}`, `=comment=${MARK}`]);
  for (const r of stale) await run(['/ip/firewall/address-list/remove', `=.id=${r['.id']!}`]);
  const payRule = {
    chain: 'dstnat',
    'src-address-list': 'expired',
    protocol: 'tcp',
    'dst-port': '80',
    'dst-address-list': '!isp-pay-allow',
    action: 'dst-nat',
    'to-addresses': p.appIp,
    'to-ports': String(p.payPort),
    comment: `${MARK}: expired -> pay page`,
  };
  const nat = (
    await rows([
      '/ip/firewall/nat/print',
      `=.proplist=.id,dynamic,disabled,${Object.keys(payRule).join(',')}`,
    ])
  ).filter((r) => r.dynamic !== 'true');
  const oldPay = nat.filter((r) => ours(r.comment));
  const payKept =
    oldPay.length === 1 &&
    oldPay[0] === nat[0] &&
    oldPay[0]!.disabled !== 'true' &&
    Object.entries(payRule).every(([k, v]) => oldPay[0]![k] === v);
  if (!payKept) {
    const id = (await run(['/ip/firewall/nat/add', ...Object.entries(payRule).map(([k, v]) => `=${k}=${v}`)]))
      .done.ret!;
    // Above the first rule that is not a Hotspot's own; the earlier rule goes only once this one is in place.
    if (nat[0]) await run(['/ip/firewall/nat/move', `=numbers=${id}`, `=destination=${nat[0]['.id']!}`]);
    for (const r of oldPay) await run(['/ip/firewall/nat/remove', `=.id=${r['.id']!}`]);
  }
  steps.push({ key: 'pay-page', changed: !payKept || missingHosts.length + stale.length > 0 });

  // 6-7. The panel's group and user: write only over api-ssl (the caller decides), only from the panel's IPs.
  step = 'api-group';
  const policy = p.writePolicy ? WRITE_POLICY : READ_POLICY;
  if (apiGroup) await run(['/user/group/set', `=.id=${apiGroup['.id']!}`, `=policy=${policy}`]);
  else await run(['/user/group/add', `=name=${GUIDED_GROUP}`, `=policy=${policy}`, `=comment=${MARK}`]);
  steps.push({ key: 'api-group', changed: true });
  step = 'api-user';
  const user = [
    `=group=${GUIDED_GROUP}`,
    `=password=${p.apiPassword}`,
    `=address=${p.apiIps.map((ip) => `${ip}/32`).join(',')}`,
  ];
  if (apiUser) await run(['/user/set', `=.id=${apiUser['.id']!}`, ...user]);
  else await run(['/user/add', `=name=${API_USER}`, ...user, `=comment=${MARK}`]);
  steps.push({ key: 'api-user', changed: true });

  return { routerOs, major, identity, steps };
}

const svc = (tls: boolean) => (tls ? 'api-ssl' : 'api');

/**
 * What the engineer sees (and the audit records) for a refused push. Fixed texts: the IP and ports they entered, the
 * user name, the router's version; never a password, the RADIUS secret or a raw socket message.
 */
export function pushMessage(
  e: PushError,
  o: { username: string; panelIps: readonly string[]; port?: number | undefined; requireTls: boolean },
): string {
  const panel = o.panelIps.map((ip) => `${ip}/32`).join(', ');
  switch (e.code) {
    case 'transport': {
      const a = e.detail.attempts ?? [];
      const of = (k: PushAttempt['kind']) => a.find((x) => x.kind === k);
      const tlsOnly =
        o.requireTls && a.length === 1
          ? ' The panel did not try the unencrypted api: this router answered encrypted before, or your ISP requires encryption.'
          : '';
      const login = of('login');
      if (login)
        return `The router refused user "${o.username}" on port ${login.port}. Check the password, that the user’s group has api, read, write and policy rights, and that its Allowed Address includes ${panel}. RouterOS gives the same answer for all three, and also when it saw too many recent logins: if all three are right, wait a minute and submit again.`;
      const refused = of('refused');
      if (refused)
        return `Port ${refused.port} dropped the panel before login: add ${panel} to IP → Services → ${svc(refused.tls)} → Available From (keep the entries already there).${tlsOnly}`;
      const slow = of('timeout');
      if (slow)
        return `The router accepted the connection on port ${slow.port} but did not finish the ${slow.tlsUp ? 'login' : 'TLS handshake'} in time: it is busy, or this port is not the ${svc(slow.tls)} service. Try again.${tlsOnly}`;
      if (a.length && a.every((x) => x.kind === 'portClosed'))
        return o.port
          ? `Nothing listens on port ${o.port}${tlsOnly ? '' : ' (encrypted or plain)'}. Check the port under More.${tlsOnly}`
          : `Nothing listens on ${a.map((x) => x.port).join(' or ')}: turn on IP → Services → ${a.length > 1 ? 'api-ssl or api' : 'api-ssl'}.${tlsOnly}`;
      const badTls = of('tls');
      if (badTls && o.requireTls)
        return `The router’s encrypted API on port ${badTls.port} failed (no certificate, or not the certificate the panel saw before).${tlsOnly}`;
      return `No answer on port ${[...new Set(a.map((x) => x.port))].join(' or ')}: allow ${panel} to the API port in the router’s firewall (input chain), and check the router’s IP.${tlsOnly}`;
    }
    case 'version':
      return e.message === 'older than 6.43'
        ? `RouterOS ${e.detail.routerOs} is older than 6.43 and not supported. Upgrade to 6.49 long-term or v7, then submit again.`
        : `RouterOS ${e.detail.routerOs || '(version unknown)'} is not supported yet.`;
    case 'rights':
      return `User "${o.username}" lacks the ${(e.detail.missing ?? []).join(', ')} right${(e.detail.missing ?? []).length > 1 ? 's' : ''}. Use a user in a group with api, read, write and policy rights (System → Users → Groups).`;
    case 'rights-unreadable':
      return `The panel could not read your user’s rights on the router, so it changed nothing. Use a user in a group with api, read, write and policy rights.`;
    case 'own-user':
      return `${API_USER} is the panel’s own user. Log in with an admin API user.`;
    case 'foreign-user':
      return `A user named ${API_USER} already exists on the router and was not made by the panel (no isp-radius comment). Rename or remove it, then submit again. Nothing was changed.`;
    case 'foreign-group':
      return `A user group named ${GUIDED_GROUP} already exists on the router and was not made by the panel (no isp-radius comment). Rename or remove it, then submit again. Nothing was changed.`;
    case 'trap':
      return `The router refused a change at step “${e.detail.step}”: ${e.message}. The steps before it were applied; fix the cause and submit again (repeating is safe).`;
    case 'budget':
      return 'The router did not finish the setup in time. Submit again: what was already applied is kept and not duplicated.';
  }
}
