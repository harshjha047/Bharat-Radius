'use client';
import { useQuery } from '@tanstack/react-query';
import { useDevice } from '@/components/device-mac';
import { Badge } from '@/components/ui/badge';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { connectionState, lastEvent } from '@/lib/last-activity';
import { fmtDateTime } from '@/lib/utils';

/**
 * Connection of one customer: the device lookup, plus session and login history with `sessions.read`.
 * Without that permission only a live connection can be established.
 */
function useConnection(id: string) {
  const allowed = useCan()('sessions.read');
  const device = useDevice(id);
  const history = useQuery({
    queryKey: ['subscriber', id, 'last-activity'],
    enabled: allowed,
    queryFn: async () => {
      const path = { id };
      const [sessions, logins] = await Promise.all([
        unwrap(api.GET('/api/v1/subscribers/{id}/sessions', { params: { path, query: { limit: 50 } } })),
        unwrap(api.GET('/api/v1/subscribers/{id}/auth-log', { params: { path, query: { limit: 1 } } })),
      ]);
      return { sessions: sessions.items, logins: logins.items };
    },
  });
  const data = history.isError ? undefined : history.data;
  return {
    state: connectionState(device.data?.online, data?.sessions),
    data,
    failed: allowed && (history.isError || device.isError),
    retry: () => {
      void history.refetch();
      void device.refetch();
    },
  };
}

/** Online / Offline; nothing while it is not known. */
export function ConnectionBadge({ id }: { id: string }) {
  const { state } = useConnection(id);
  if (!state) return null;
  return state === 'online' ? <Badge tone="success">Online</Badge> : <Badge tone="neutral">Offline</Badge>;
}

/** The last recorded session or login of an offline customer, or a failed lookup; otherwise no row. */
export function ConnectionDetails({ id }: { id: string }) {
  const { state, data, failed, retry } = useConnection(id);
  const offline = state === 'offline' && data;
  if (state === 'online' || (!offline && !failed)) return null;
  const event = offline ? lastEvent(data.sessions, data.logins) : null;

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-divider pt-4 text-sm">
      <span className="eyebrow tracking-[0.08em]">Connection status</span>
      {!offline ? (
        <span className="text-danger-text">
          Could not read RADIUS.{' '}
          <button type="button" className="font-medium underline" onClick={retry}>
            Try again
          </button>
        </span>
      ) : event ? (
        <span>
          <span className="font-semibold text-foreground">{event.label}:</span>{' '}
          <time dateTime={event.at}>{fmtDateTime(event.at)}</time>
          {event.detail ? <span className="text-muted-foreground"> · {event.detail}</span> : null}
        </span>
      ) : (
        <span className="text-muted-foreground">No recent session or login recorded.</span>
      )}
    </div>
  );
}
