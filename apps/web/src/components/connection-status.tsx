'use client';
import { useQuery } from '@tanstack/react-query';
import { useDevice } from '@/components/device-mac';
import { Badge } from '@/components/ui/badge';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { isOnline, lastEvent } from '@/lib/last-activity';
import { fmtDateTime } from '@/lib/utils';

/**
 * Connection status of one customer, apart from the account status. Offline, with the last recorded session or
 * login, needs `sessions.read`; without it only a live connection is shown (from the device lookup).
 */
export function ConnectionStatus({ id }: { id: string }) {
  const history = useCan()('sessions.read');
  const device = useDevice(id);
  const q = useQuery({
    queryKey: ['subscriber', id, 'last-activity'],
    enabled: history,
    queryFn: async () => {
      const path = { id };
      const [sessions, logins] = await Promise.all([
        unwrap(api.GET('/api/v1/subscribers/{id}/sessions', { params: { path, query: { limit: 50 } } })),
        unwrap(api.GET('/api/v1/subscribers/{id}/auth-log', { params: { path, query: { limit: 1 } } })),
      ]);
      return { sessions: sessions.items, logins: logins.items };
    },
  });

  const online = device.data?.online || (q.data ? isOnline(q.data.sessions) : false);
  if (!history && !online) return null;
  const event = !online && q.data ? lastEvent(q.data.sessions, q.data.logins) : null;

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-divider pt-4 text-sm">
      <span className="eyebrow tracking-[0.08em]">Connection status</span>
      {online ? (
        <Badge tone="success">Online</Badge>
      ) : q.isError ? (
        <span className="text-danger-text">
          Could not read RADIUS.{' '}
          <button type="button" className="font-medium underline" onClick={() => void q.refetch()}>
            Try again
          </button>
        </span>
      ) : !q.data || device.isLoading ? (
        <span className="text-muted-foreground">Checking…</span>
      ) : (
        <>
          <Badge tone="neutral">Offline</Badge>
          {event ? (
            <span>
              <span className="font-semibold text-foreground">{event.label}:</span>{' '}
              <time dateTime={event.at}>{fmtDateTime(event.at)}</time>
              {event.detail ? <span className="text-muted-foreground"> · {event.detail}</span> : null}
            </span>
          ) : (
            <span className="text-muted-foreground">No recent session or login recorded.</span>
          )}
        </>
      )}
    </div>
  );
}
