/** The fields read from `/subscribers/{id}/sessions` and `/subscribers/{id}/auth-log`. */
export interface SessionEntry {
  stoppedAt: string | null;
  updatedAt: string;
  stale: boolean;
  terminateCause: string | null;
}
export interface LoginEntry {
  at: string;
  accepted: boolean;
  reason: string | null;
}

export interface LastEvent {
  label: string;
  at: string;
  detail: string | null;
}

export const isOnline = (sessions: readonly SessionEntry[]) => sessions.some((s) => !s.stoppedAt && !s.stale);

/**
 * Online when either source shows a live session; offline only when both have answered and neither does.
 * `undefined` means that source has no answer (loading, failed or not permitted), so the result may be unknown.
 */
export function connectionState(
  deviceOnline: boolean | undefined,
  sessions: readonly SessionEntry[] | undefined,
): 'online' | 'offline' | null {
  if (deviceOnline || (sessions && isOnline(sessions))) return 'online';
  return deviceOnline === false && sessions ? 'offline' : null;
}

/**
 * The newest thing RADIUS recorded for an offline customer: a session ending (or going quiet), or a login attempt.
 * `logins` is newest first. Sessions are ordered by start, so every one is compared by when it ended.
 * A rejection is history only: nothing here shows it is why the customer is offline now.
 */
export function lastEvent(
  sessions: readonly SessionEntry[],
  logins: readonly LoginEntry[],
): LastEvent | null {
  const events: LastEvent[] = sessions.map((s) =>
    s.stoppedAt
      ? {
          label: 'Last session ended',
          at: s.stoppedAt,
          detail: s.terminateCause ? `Ended by: ${s.terminateCause}` : null,
        }
      : { label: 'Last session update received', at: s.updatedAt, detail: 'No stop was recorded.' },
  );
  const login = logins[0];
  if (login)
    events.push({
      label: login.accepted ? 'Last login accepted' : 'Last login rejected',
      at: login.at,
      detail: !login.accepted && login.reason ? `Reason recorded then: ${login.reason}` : null,
    });
  return events.reduce<LastEvent | null>(
    (best, e) => (!best || Date.parse(e.at) > Date.parse(best.at) ? e : best),
    null,
  );
}
