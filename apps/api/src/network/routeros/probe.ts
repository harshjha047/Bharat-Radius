import {
  CONNECT_TIMEOUT_MS,
  RouterOsConnection,
  RouterOsError,
  type RouterOsErrorKind,
  type RouterOsTarget,
} from './client.js';

export interface Transport {
  port: number;
  tls: boolean;
  /** TLS: expected certificate fingerprint (see RouterOsTarget.pin). */
  pin?: string;
}

/** Puts the pin on the TLS candidates for the pinned port. */
export function withPin(list: Transport[], pin: { port: number; fingerprint: string } | null): Transport[] {
  return pin ? list.map((t) => (t.tls && t.port === pin.port ? { ...t, pin: pin.fingerprint } : t)) : list;
}

export interface Attempt extends Transport {
  kind: RouterOsErrorKind | 'ok';
  message: string;
}

/** Setup checklist step a failure points at (shown highlighted in the panel). */
export type ApiStep = 'service' | 'allowList' | 'firewall' | 'login';

export interface Diagnosis {
  step: ApiStep;
  /** Error kind of the attempt the diagnosis rests on. */
  kind: RouterOsErrorKind;
  message: string;
}

/**
 * Encrypted first. tls: true (or unset) = api-ssl only: the given port and 8729, never plain (F4). tls: false = the
 * admin allows plain: TLS candidates still come first, then the given port and 8728 plain.
 */
export function candidates(preferred?: Partial<Transport>): Transport[] {
  const out: Transport[] = [];
  const add = (t: Transport) => {
    if (!out.some((x) => x.port === t.port && x.tls === t.tls)) out.push(t);
  };
  const port = preferred?.port;
  const custom = port && port !== 8728 && port !== 8729 ? port : null;
  if (port === 8729 || custom || preferred?.tls !== false) add({ port: custom ?? 8729, tls: true });
  add({ port: 8729, tls: true });
  if (preferred?.tls === false) {
    if (custom) add({ port: custom, tls: false });
    add({ port: 8728, tls: false });
  }
  return out;
}

type Opener = (t: RouterOsTarget, connectTimeoutMs?: number) => Promise<RouterOsConnection>;

export interface ProbeResult {
  ok: (Transport & { conn: RouterOsConnection }) | null;
  attempts: Attempt[];
}

/** Tries every transport at once; the first in priority order that logs in wins, the others are closed. */
export async function probe(
  host: string,
  username: string,
  password: string,
  list: Transport[],
  open: Opener = (t, ms) => RouterOsConnection.open(t, ms),
): Promise<ProbeResult> {
  const settled = await Promise.allSettled(
    list.map((t) => open({ host, username, password, ...t }, CONNECT_TIMEOUT_MS)),
  );
  let ok: ProbeResult['ok'] = null;
  const attempts = settled.map((r, i): Attempt => {
    const t = list[i]!;
    const tp = { port: t.port, tls: t.tls };
    if (r.status === 'fulfilled') {
      if (ok) r.value.close();
      else ok = { ...t, conn: r.value };
      return { ...tp, kind: 'ok', message: 'connected' };
    }
    const e = r.reason as unknown;
    return e instanceof RouterOsError
      ? { ...tp, kind: e.kind, message: e.message }
      : { ...tp, kind: 'offline', message: e instanceof Error ? e.message : String(e) };
  });
  return { ok, attempts };
}

const allow = (ips: readonly string[]) =>
  ips.length ? ips.map((ip) => `${ip}/32`).join(', ') : 'this server’s outbound IP';

/**
 * What to check after a refused login, managed or hand-made user alike. RouterOS answers every cause the same way
 * ("invalid user name or password"), so no single cause is claimed.
 */
export function loginHelp(sourceIps: readonly string[] = []): string {
  return `RouterOS gives the same answer for each of these, so check all: the user name and password saved in the panel; that the user’s group has the api and read policies (System → Users → Groups); and that the user’s Allowed Address (System → Users) is empty or includes this server’s IPs (${allow(sourceIps)}): a user limited to other addresses is refused even with the right password. The router also refuses a right password after too many recent logins: if all of this is right, wait a minute and try again.`;
}

/** One reason (and the checklist step) for a probe where nothing logged in. */
export function diagnose(
  attempts: Attempt[],
  sourceIps: readonly string[] = [],
  username?: string,
): Diagnosis {
  const has = (k: Attempt['kind']) => attempts.filter((a) => a.kind === k);
  const svc = (a: Transport) => (a.tls ? 'api-ssl' : 'api');
  const login = has('login');
  if (login.length)
    return {
      step: 'login',
      kind: 'login',
      message: `The router answered on port ${login[0]!.port} (${svc(login[0]!)}) but refused the login${username ? ` for user "${username}"` : ''}. ${loginHelp(sourceIps)}`,
    };
  const refused = has('refused');
  if (refused.length)
    return {
      step: 'allowList',
      kind: 'refused',
      message: `The router’s ${svc(refused[0]!)} service on port ${refused[0]!.port} does not allow this server. Add ${allow(sourceIps)} to IP → Services → ${svc(refused[0]!)} → Available From (keep the entries already there).`,
    };
  const tls = has('tls');
  const closed = has('portClosed');
  if (tls.length)
    return {
      step: 'service',
      kind: 'tls',
      message: `api-ssl answers on port ${tls[0]!.port} but has no usable certificate. Turn on the plain api service (IP → Services → api) or give api-ssl a certificate.`,
    };
  // Reached but too slow (TLS handshake or login): the firewall let this server through.
  const slow = has('timeout');
  if (slow.length)
    return {
      step: 'service',
      kind: 'timeout',
      message: `${slow[0]!.message}. The router was reached on port ${slow[0]!.port} (${svc(slow[0]!)}), so its firewall lets this server through. Try again; if it repeats, check the router’s CPU load (System → Resources) and that port ${slow[0]!.port} is its ${svc(slow[0]!)} service.`,
    };
  if (closed.length)
    return {
      step: 'service',
      kind: 'portClosed',
      message: `Nothing listens on port ${closed.map((a) => a.port).join(' or ')}: ${
        closed.some((a) => !a.tls)
          ? 'turn on IP → Services → api-ssl (8729, with a certificate) or api (8728)'
          : 'turn on IP → Services → api-ssl (port 8729, with a certificate), or allow the unencrypted api'
      }, or enter the port your router uses under Advanced.`,
    };
  return {
    step: 'firewall',
    kind: 'offline',
    message: `No answer on port ${[...new Set(attempts.map((a) => a.port))].join(' or ')}. The router’s firewall drops this server (allow ${allow(sourceIps)} to the API port in IP → Firewall → Filter, input chain), the address is wrong, or the router is offline.`,
  };
}

/** Checklist step for one failed call on a saved transport. */
export function stepOf(kind: RouterOsErrorKind): ApiStep | null {
  switch (kind) {
    case 'login':
      return 'login';
    case 'refused':
      return 'allowList';
    case 'portClosed':
    case 'tls':
      return 'service';
    case 'offline':
      return 'firewall';
    default:
      return null;
  }
}
