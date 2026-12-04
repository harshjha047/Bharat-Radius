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
  if (s.completedAt ?? s.reportedAt) return 'done';
  return 'expired';
}

/**
 * The latest attempt, by evidence only (CHR-005): issued (link not used) · downloaded (fetched: not proof it ran) ·
 * ran (this attempt's mark read back from the router; no report, other sections unconfirmed) · reported · expired.
 */
export function attemptState(
  s: NasSetup | undefined,
  now = Date.now(),
): 'none' | 'issued' | 'downloaded' | 'ran' | 'reported' | 'expired' {
  if (!s?.attemptId && !s?.issuedAt) return 'none';
  if (s.reportedAt) return 'reported';
  if (s.attemptId && s.ranAttemptId === s.attemptId) return 'ran';
  if (!s.tokenHash || s.issuedAt.getTime() + ATTEMPT_MS <= now) return 'expired';
  return s.fetchedAt ? 'downloaded' : 'issued';
}

export const completedAt = (s: NasSetup | undefined) => s?.completedAt ?? s?.reportedAt ?? null;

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
