import { isIP } from 'node:net';
import type { NasSetup } from '@isp/db-mongo';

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
  'coa-sender',
  'coa-overlap',
  'final-ppp',
  'final-radius',
  'final-coa',
  'final-coa-sender',
  'final-check',
]);

/**
 * CoA senders that need their own /radius entry on the router (CHR-018): every CoA source that is not the primary
 * or fallback RADIUS address, once. Mirrors the script's coaSenders.
 */
export function coaSenderList(
  coaIps: readonly string[],
  radiusIp: string,
  fallbackIp: string | null,
): string[] {
  return [...new Set(coaIps)].filter((ip) => ip !== radiusIp && ip !== (fallbackIp ?? ''));
}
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
): 'none' | 'issued' | 'downloaded' | 'ran' | 'reported' | 'confirmed' | 'failed' | 'expired' {
  if (!s?.attemptId && !s?.issuedAt) return 'none';
  const check = s.attemptId && s.configCheck?.attemptId === s.attemptId ? s.configCheck : null;
  if ((check && !check.ok) || (s.reportedAt && criticalErrors(s.errors).length)) return 'failed';
  if (confirmedThis(s) && (s.reportedAt || (s.attemptId && s.ranAttemptId === s.attemptId)))
    return 'confirmed';
  if (s.reportedAt) return 'reported';
  if (s.attemptId && s.ranAttemptId === s.attemptId) return 'ran';
  if (!s.tokenHash || s.issuedAt.getTime() + ATTEMPT_MS <= now) return 'expired';
  return s.fetchedAt ? 'downloaded' : 'issued';
}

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
  want: { radiusIp: string; coaSenders?: readonly string[] },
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
  // CoA senders (CHR-018): our entry, enabled, with no service (else RouterOS would also send it authentication /
  // accounting). An operator's own entry for the address is theirs: its secret cannot be read, so it is not judged.
  if (r.radius)
    for (const ip of want.coaSenders ?? []) {
      const at = r.radius.filter((x) => x.address === ip);
      const ours = at.filter((x) => (x.comment ?? '').includes('isp-radius'));
      if (!at.length) mismatches.push(`coa-sender-missing=${ip}`);
      else if (ours.length && !ours.some((x) => x.disabled !== 'true'))
        mismatches.push(`coa-sender-disabled=${ip}`);
      else if (ours.some((x) => (x.service ?? '').trim() !== '')) mismatches.push(`coa-sender-service=${ip}`);
    }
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
