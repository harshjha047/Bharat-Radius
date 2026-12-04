import { RouterOsConnection, RouterOsError, type RouterOsErrorKind, type RouterOsTarget } from './client.js';

export interface Transport {
  port: number;
  tls: boolean;
}

export interface Attempt extends Transport {
  kind: RouterOsErrorKind | 'ok';
  message: string;
}

/** Setup checklist step a failure points at (shown highlighted in the panel). */
export type ApiStep = 'service' | 'allowList' | 'firewall' | 'login';

export interface Diagnosis {
  step: ApiStep;
  message: string;
}

const DEFAULTS: Transport[] = [
  { port: 8728, tls: false },
  { port: 8729, tls: true },
];

/** The saved/typed transport first, then both standard ports; a custom port is tried plain and TLS. */
export function candidates(preferred?: Partial<Transport>): Transport[] {
  const out: Transport[] = [];
  const add = (t: Transport) => {
    if (!out.some((x) => x.port === t.port && x.tls === t.tls)) out.push(t);
  };
  if (preferred?.port) {
    if (preferred.tls !== undefined) add({ port: preferred.port, tls: preferred.tls });
    if (preferred.port !== 8728 && preferred.port !== 8729) {
      add({ port: preferred.port, tls: false });
      add({ port: preferred.port, tls: true });
    }
  }
  DEFAULTS.forEach(add);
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
  const settled = await Promise.allSettled(list.map((t) => open({ host, username, password, ...t }, 3000)));
  let ok: ProbeResult['ok'] = null;
  const attempts = settled.map((r, i): Attempt => {
    const t = list[i]!;
    if (r.status === 'fulfilled') {
      if (ok) r.value.close();
      else ok = { ...t, conn: r.value };
      return { ...t, kind: 'ok', message: 'connected' };
    }
    const e = r.reason as unknown;
    return e instanceof RouterOsError
      ? { ...t, kind: e.kind, message: e.message }
      : { ...t, kind: 'offline', message: e instanceof Error ? e.message : String(e) };
  });
  return { ok, attempts };
}

const allow = (ips: readonly string[]) =>
  ips.length ? ips.map((ip) => `${ip}/32`).join(', ') : 'this server’s outbound IP';

/** One reason (and the checklist step) for a probe where nothing logged in. */
export function diagnose(attempts: Attempt[], sourceIps: readonly string[] = []): Diagnosis {
  const has = (k: Attempt['kind']) => attempts.filter((a) => a.kind === k);
  const svc = (a: Transport) => (a.tls ? 'api-ssl' : 'api');
  const login = has('login');
  if (login.length)
    return {
      step: 'login',
      message: `The router answered on port ${login[0]!.port} (${svc(login[0]!)}) but refused the login: check the user name and password, and that the user’s group has the api and read policies.`,
    };
  const refused = has('refused');
  if (refused.length)
    return {
      step: 'allowList',
      message: `The router’s ${svc(refused[0]!)} service on port ${refused[0]!.port} does not allow this server. Add ${allow(sourceIps)} to IP → Services → ${svc(refused[0]!)} → Available From (keep the entries already there).`,
    };
  const tls = has('tls');
  const closed = has('portClosed');
  if (tls.length)
    return {
      step: 'service',
      message: `api-ssl answers on port ${tls[0]!.port} but has no usable certificate. Turn on the plain api service (IP → Services → api) or give api-ssl a certificate.`,
    };
  if (closed.length)
    return {
      step: 'service',
      message: `Nothing listens on port ${closed.map((a) => a.port).join(' or ')}: turn on IP → Services → api (port 8728), or enter the port your router uses under Advanced.`,
    };
  return {
    step: 'firewall',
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
