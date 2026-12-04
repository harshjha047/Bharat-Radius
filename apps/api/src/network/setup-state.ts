import type { NasSetup } from '@isp/db-mongo';

/** A setup attempt accepts its report this long after the link was issued (a downloaded file runs later). */
export const ATTEMPT_MS = 2 * 3_600_000;

/**
 * The router's setup history, separate from whether it works (F6):
 * pending: an attempt is running · done: set up from the panel at least once (a new, unused link does not change
 * that) · expired: the only attempt(s) ended without a report · none: never set up from the panel.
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

export const completedAt = (s: NasSetup | undefined) => s?.completedAt ?? s?.reportedAt ?? null;
