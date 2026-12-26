import { isIP } from 'node:net';
import type { NasApiPush, NasCoaProbe, NasManualConfig, NasSetup } from '@isp/db-mongo';

/** A test CoA the workers have not answered by then is reported as not run. */
export const COA_PROBE_STALE_MS = 2 * 60_000;

/** A setup attempt accepts its report this long after the link was issued (a downloaded file runs later). */
export const ATTEMPT_MS = 2 * 3_600_000;

/**
 * The router's setup history, separate from whether it works (F6):
 * pending: an attempt is open · done: set up from the panel at least once (report received; a new, unused link does
 * not change that) · expired: the only attempt(s) ended without a report · none: never set up from the panel.
 */
export function setupState(
  s: NasSetup | undefined,
  now = Date.now(),
): 'none' | 'pending' | 'done' | 'expired' {
  if (!s) return 'none';
  if (s.tokenHash && s.issuedAt.getTime() + ATTEMPT_MS > now) return 'pending';
  if (completedAt(s)) return 'done';
  return 'expired';
}

/**
 * Script sections whose failure leaves the router without working RADIUS service (CHR-012): a report naming one never
 * confirms the attempt.
 */
export const CRITICAL_SECTIONS: ReadonlySet<string> = new Set([
  'radius',
  'ppp-aaa',
  'ppp-aaa-mismatch',
  'coa',
  'final-ppp',
  'final-radius',
  'final-coa',
  'final-coa-leftover',
  'final-check',
]);
export const criticalErrors = (errors: readonly string[] | undefined) =>
  (errors ?? []).filter((e) => CRITICAL_SECTIONS.has(e));

/** This attempt was confirmed (completedAt is per router and kept across attempts: only a newer one counts). */
export const confirmedThis = (s: NasSetup | undefined) =>
  !!s?.completedAt && s.completedAt.getTime() >= s.issuedAt.getTime();

/**
 * The latest attempt, by evidence only (CHR-005): issued (link not used) · downloaded (fetched: not proof it ran) ·
 * ran (this attempt's mark read back from the router; no report) · reported (not yet confirmed) · confirmed (its
 * config read back over the API, or a clean report when there is no API login) · failed (a critical section failed,
 * or the readback does not match) · expired.
 */
export function attemptState(
  s: NasSetup | undefined,
  now = Date.now(),
): 'none' | 'issued' | 'downloaded' | 'ran' | 'reported' | 'confirmed' | 'failed' | 'expired' | 'cancelled' {
  if (!s?.attemptId && !s?.issuedAt) return 'none';
  if (cancelledThis(s)) return 'cancelled';
  const check = s.attemptId && s.configCheck?.attemptId === s.attemptId ? s.configCheck : null;
  if ((check && !check.ok) || (s.reportedAt && criticalErrors(s.errors).length)) return 'failed';
  if (confirmedThis(s) && (s.reportedAt || (s.attemptId && s.ranAttemptId === s.attemptId)))
    return 'confirmed';
  if (s.reportedAt) return 'reported';
  if (s.attemptId && s.ranAttemptId === s.attemptId) return 'ran';
  if (!s.tokenHash || s.issuedAt.getTime() + ATTEMPT_MS <= now) return 'expired';
  return s.fetchedAt ? 'downloaded' : 'issued';
}

/** The admin cancelled the current attempt as obsolete (kept as history; no longer verified). */
export const cancelledThis = (s: NasSetup | undefined) =>
  !!s?.cancelledAt && s.cancelledAt.getTime() >= s.issuedAt.getTime();

/**
 * The current attempt no longer decides anything: cancelled, or issued before a manual verification started (that
 * run is the newer decision). Automatic verification never writes for it (CHR-005 stale guard).
 */
export const supersededAttempt = (
  s: NasSetup | undefined,
  m: Pick<NasManualConfig, 'requestedAt'> | undefined,
) => !!s && (cancelledThis(s) || (!!m && m.requestedAt.getTime() >= s.issuedAt.getTime()));

/** Records written before attempts existed counted a report as completion; attempt-based ones need confirmation. */
export const completedAt = (s: NasSetup | undefined) =>
  s?.completedAt ?? (s && !s.attemptId ? s.reportedAt : undefined) ?? null;

/** RouterOS durations as the API prints them ("5m", "1h30s", "00:05:00") in seconds; null when unreadable. */
export function durationSeconds(v: string | undefined): number | null {
  if (!v) return null;
  const hms = /^(?:(\d+)d)?\s*(\d+):(\d{2}):(\d{2})$/.exec(v.trim());
  if (hms) return Number(hms[1] ?? 0) * 86_400 + Number(hms[2]) * 3600 + Number(hms[3]) * 60 + Number(hms[4]);
  const m = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(v.trim());
  if (!m || !m.slice(1).some(Boolean)) return null;
  const [w, d, h, mi, se] = m.slice(1).map((x) => Number(x ?? 0)) as [number, number, number, number, number];
  return (((w * 7 + d) * 24 + h) * 60 + mi) * 60 + se;
}

export interface ConfigReads {
  radius: Record<string, string>[] | null;
  pppAaa: Record<string, string>[] | null;
  incoming: Record<string, string>[] | null;
}

/**
 * Compares what the router actually has with what the setup sets for RADIUS service (CHR-012). `mismatches` are
 * values read and wrong; `unreadable` are menus that could not be read (never counted as matching). Whether this
 * attempt ran (its mark) is evidence, decided apart: before it runs, the old config is not this attempt's result.
 */
export function configCheck(
  r: ConfigReads,
  want: { radiusIp: string },
): { mismatches: string[]; unreadable: string[] } {
  const mismatches: string[] = [];
  const unreadable: string[] = [];
  if (!r.radius) unreadable.push('radius');
  else if (
    !r.radius.some(
      (x) => (x.comment ?? '').includes('isp-radius') && x.address === want.radiusIp && x.disabled !== 'true',
    )
  )
    mismatches.push('radius-entry');
  // CoA comes only from the RADIUS server (CHR-018): a CoA-only entry left by an earlier version would also be sent
  // authentication and accounting when the primary is down.
  for (const x of r.radius ?? [])
    if ((x.comment ?? '').includes('isp-radius coa')) mismatches.push(`coa-only-entry=${x.address ?? '?'}`);
  const p = r.pppAaa?.[0];
  if (!p) unreadable.push('ppp-aaa');
  else {
    if (p['use-radius'] !== 'true') mismatches.push(`ppp-use-radius=${p['use-radius'] ?? '?'}`);
    if (p.accounting !== 'true') mismatches.push(`ppp-accounting=${p.accounting ?? '?'}`);
    if (durationSeconds(p['interim-update']) !== 300)
      mismatches.push(`ppp-interim-update=${p['interim-update'] ?? '?'}`);
  }
  const i = r.incoming?.[0];
  if (!i) unreadable.push('radius-incoming');
  else if (i.accept !== 'true') mismatches.push(`radius-incoming-accept=${i.accept ?? '?'}`);
  return { mismatches: mismatches.map((x) => x.slice(0, 60)), unreadable };
}

/**
 * What a successful router API connection actually verified (CHR-017), from the recorded health of that connection,
 * never from configuration: TLS or not, and whether the certificate matched the setup's pinned fingerprint.
 */
export function connectionSecurity(
  h: { tls?: boolean; pinned?: boolean } | null | undefined,
  savedTls: boolean,
): string {
  if (h?.tls === undefined)
    return savedTls
      ? 'api-ssl, encrypted; certificate check not recorded for this connection (Re-test to check)'
      : 'api, unencrypted';
  if (!h.tls) return 'api, unencrypted';
  return h.pinned
    ? 'api-ssl, encrypted; the router’s certificate matched the one its setup created (pinned)'
    : 'api-ssl, encrypted; router identity not verified (no pinned certificate)';
}

/** Loopback is the router itself; a private address needs a route from the router (VPN, LAN) (CHR-005). */
export function linkWarnings(base: string): string[] {
  const host = new URL(base).hostname.replace(/^\[|\]$/g, '');
  const loop = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1';
  if (loop)
    return [
      `The link uses ${host}: on the router that means the router itself, so it can neither download the setup nor report back. Use Get the file, and set PUBLIC_BASE_URL to an address routers reach.`,
    ];
  const priv =
    (isIP(host) === 4 &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) ||
    (isIP(host) === 6 && /^f[cd]/i.test(host)) ||
    (!isIP(host) && (!host.includes('.') || /\.(local|lan|internal|home\.arpa)$/.test(host)));
  return priv
    ? [
        `The link uses ${host}: the router needs a route to it (VPN or LAN) to download the setup and report back.`,
      ]
    : [];
}

/** Test CoA id of a manual verification run (kept apart from setup attempt ids). */
export const manualProbeId = (m: Pick<NasManualConfig, 'id'>) => `manual:${m.id}`;

export const yes = (v: string | undefined) => v === 'true' || v === 'yes';
export const services = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export interface ManualWant {
  radiusIp: string;
  authPort: number;
  acctPort: number;
  coaPort: number;
  interimMax: number;
}
/** A /radius entry for this server, on its ports. */
export const isOurs = (x: Record<string, string>, want: ManualWant) =>
  x.address === want.radiusIp &&
  (!x['authentication-port'] || Number(x['authentication-port']) === want.authPort) &&
  (!x['accounting-port'] || Number(x['accounting-port']) === want.acctPort);

export type ManualCheck = { key: string; state: 'ok' | 'fail' | 'skip'; detail: string };

/**
 * Read-only check of a router configured by hand (no isp-radius comments or setup marks needed): an enabled /radius
 * entry for this server with its ports and a service RADIUS is used for; PPP AAA with accounting and an interim
 * update no longer than the ISP's interval where the entry serves PPP; /radius incoming accepting CoA on the router's
 * CoA port. Unreadable menus fail (never counted as matching). Secrets are not read or compared: the test CoA proves
 * the secret.
 */
export function manualConfigCheck(r: ConfigReads, want: ManualWant): { ok: boolean; checks: ManualCheck[] } {
  const checks: ManualCheck[] = [];
  let svc: string[] = [];
  if (!r.radius) checks.push({ key: 'radius', state: 'fail', detail: 'Could not read /radius.' });
  else {
    const forUs = r.radius.filter((x) => x.address === want.radiusIp);
    const on = forUs.filter((x) => !yes(x.disabled));
    const good = on.filter((x) => isOurs(x, want));
    if (good.length) {
      svc = [...new Set(good.flatMap((x) => services(x.service)))];
      checks.push({
        key: 'radius',
        state: 'ok',
        detail: `Enabled RADIUS entry for ${want.radiusIp} (ports ${want.authPort}/${want.acctPort}).`,
      });
    } else
      checks.push({
        key: 'radius',
        state: 'fail',
        detail: on.length
          ? `The RADIUS entry for ${want.radiusIp} uses ports ${on[0]!['authentication-port'] ?? '?'}/${on[0]!['accounting-port'] ?? '?'}; this server listens on ${want.authPort}/${want.acctPort}.`
          : forUs.length
            ? `The RADIUS entry for ${want.radiusIp} is disabled.`
            : `No RADIUS entry for ${want.radiusIp} on the router.`,
      });
  }
  const used = svc.filter((x) => x === 'ppp' || x === 'hotspot' || x === 'dhcp' || x === 'login');
  const subscriber = used.filter((x) => x !== 'login');
  if (checks[0]?.state === 'ok')
    checks.push(
      subscriber.length
        ? { key: 'services', state: 'ok', detail: `RADIUS is used for ${svc.join(', ')}.` }
        : {
            key: 'services',
            state: 'fail',
            detail: `The RADIUS entry is not used for customers (service: ${svc.join(', ') || 'none'}); set service=ppp (and hotspot / dhcp where used).`,
          },
    );
  else checks.push({ key: 'services', state: 'skip', detail: 'Needs the RADIUS entry.' });
  if (!svc.includes('ppp'))
    checks.push({ key: 'ppp-aaa', state: 'skip', detail: 'Not applicable: RADIUS is not used for PPP.' });
  else {
    const p = r.pppAaa?.[0];
    if (!p) checks.push({ key: 'ppp-aaa', state: 'fail', detail: 'Could not read /ppp aaa.' });
    else {
      const bad: string[] = [];
      if (!yes(p['use-radius'])) bad.push(`use-radius=${p['use-radius'] ?? '?'}`);
      if (!yes(p.accounting)) bad.push(`accounting=${p.accounting ?? '?'}`);
      const iv = durationSeconds(p['interim-update']);
      if (!iv || iv > want.interimMax) bad.push(`interim-update=${p['interim-update'] ?? '?'}`);
      checks.push(
        bad.length
          ? {
              key: 'ppp-aaa',
              state: 'fail',
              detail: `PPP AAA: ${bad.join(', ')}. Needs use-radius=yes accounting=yes and interim-update of at most ${want.interimMax} s.`,
            }
          : {
              key: 'ppp-aaa',
              state: 'ok',
              detail: `PPP uses RADIUS with accounting every ${iv} s.`,
            },
      );
    }
  }
  const i = r.incoming?.[0];
  if (!i) checks.push({ key: 'coa-config', state: 'fail', detail: 'Could not read /radius incoming.' });
  else if (!yes(i.accept))
    checks.push({ key: 'coa-config', state: 'fail', detail: 'RADIUS incoming (CoA) is not accepted.' });
  else if (i.port && Number(i.port) !== want.coaPort)
    checks.push({
      key: 'coa-config',
      state: 'fail',
      detail: `RADIUS incoming listens on ${i.port}; this router is saved with CoA port ${want.coaPort}.`,
    });
  else checks.push({ key: 'coa-config', state: 'ok', detail: `CoA accepted on port ${want.coaPort}.` });
  return { ok: checks.every((c) => c.state !== 'fail'), checks };
}

/**
 * A manual verification run as it stands: final states are stored; a run waiting for its test CoA is decided by that
 * CoA's answer (an authenticated ACK/NAK proves path and secret), and fails when the test was replaced by a newer
 * one or the workers did not answer in time.
 */
export function manualOutcome(
  m: NasManualConfig | undefined,
  p: NasCoaProbe | undefined,
  now = Date.now(),
  staleMs = COA_PROBE_STALE_MS,
): { state: 'none' | 'checking' | 'verified' | 'failed'; coa: 'ok' | 'fail' | 'pending'; message: string } {
  if (!m) return { state: 'none', coa: 'pending', message: '' };
  if (m.state !== 'checking')
    return {
      state: m.state,
      coa: m.checks.find((c) => c.key === 'coa')?.state === 'ok' ? 'ok' : 'fail',
      message: m.message ?? '',
    };
  const mine =
    !!p &&
    p.attemptId === manualProbeId(m) &&
    !!m.probeRequestedAt &&
    p.requestedAt.getTime() === m.probeRequestedAt.getTime();
  if (!mine)
    return {
      state: 'failed',
      coa: 'fail',
      message: 'The test CoA was replaced by a newer test before it was answered. Verify again.',
    };
  if (p.at && p.at >= p.requestedAt) {
    if (p.result === 'ack' || p.result === 'nak')
      return {
        state: 'verified',
        coa: 'ok',
        message:
          'Configuration read back and the router answered the test CoA (authenticated reply: path and secret work).',
      };
    return {
      state: 'failed',
      coa: 'fail',
      message: `The router did not answer the test CoA (${p.result ?? 'error'}${p.message ? `: ${p.message}` : ''}).`,
    };
  }
  if (now - p.requestedAt.getTime() > staleMs)
    return {
      state: 'failed',
      coa: 'fail',
      message: 'The workers did not run the test CoA. Check that isp-workers is up, then verify again.',
    };
  return { state: 'checking', coa: 'pending', message: 'Waiting for the router to answer the test CoA.' };
}

/**
 * How the router was configured, apart from attempts, verification and health: manual once a manual verification has
 * passed (kept when a later run fails: that is its verification status), unless an automatic attempt issued after it
 * was confirmed; automatic once an attempt was confirmed; else none.
 */
export function configMethod(
  s: NasSetup | undefined,
  m: NasManualConfig | undefined,
  manual: 'none' | 'checking' | 'verified' | 'failed',
): 'automatic' | 'manual' | 'none' {
  const verifiedAt = manual === 'verified' ? m!.requestedAt : m?.lastVerifiedAt;
  if (verifiedAt && !(s && confirmedThis(s) && s.issuedAt.getTime() > verifiedAt.getTime())) return 'manual';
  if (completedAt(s)) return 'automatic';
  return 'none';
}

/** How long a one-click setup may stay unconfirmed after the push (or a Retry verify) before it is reported. */
export const PUSH_CONFIRM_CAP_MS = 5 * 60_000;

/**
 * One-click setup, end to end: operational once the push configured the router, a Verify run after the push
 * (readback and test CoA) passed, and the second readback ~60 s later confirmed it. A failure at any of them fails
 * it. After that, not_ready while the last look at the router says it is not ready for customers. Still open 5 minutes
 * after the push or the last Verify: unconfirmed (never "confirming" for ever).
 */
export function pushOutcome(
  p: NasApiPush | undefined,
  m: NasManualConfig | undefined,
  probe: NasCoaProbe | undefined,
  /** The last look at the router (ready.ts); null before the first one. */
  ready: { ok: boolean } | null = null,
  now = Date.now(),
): 'none' | 'confirming' | 'operational' | 'not_ready' | 'failed' | 'unconfirmed' {
  if (!p) return 'none';
  if (p.state === 'failed' || p.confirm?.state === 'failed') return 'failed';
  // The push's own Verify, or a Retry verify by an admin after it.
  const after = m && m.requestedAt >= p.requestedAt ? m : undefined;
  const own = after ? manualOutcome(after, probe, now).state : null;
  if (own === 'failed') return 'failed';
  if (own === 'verified' && p.confirm?.state === 'ok')
    return ready?.ok === false ? 'not_ready' : 'operational';
  const since = Math.max(p.requestedAt.getTime(), after?.requestedAt.getTime() ?? 0);
  return now - since > PUSH_CONFIRM_CAP_MS ? 'unconfirmed' : 'confirming';
}
