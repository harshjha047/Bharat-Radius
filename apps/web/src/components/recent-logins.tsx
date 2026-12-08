'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card, CardBar } from '@/components/ui/card';
import { ErrorState } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { fmtDateTime } from '@/lib/utils';

const SHOWN = 8;

/** Newest RADIUS login attempts of the last 24 h; the API limits them to what the user may see. */
export function RecentLogins() {
  const can = useCan();
  const q = useQuery({
    queryKey: ['radius', 'auth-log', 'recent'],
    queryFn: () => unwrap(api.GET('/api/v1/radius/auth-log', { params: { query: { limit: SHOWN } } })),
    refetchInterval: 60_000,
  });

  return (
    <Card className="overflow-hidden" aria-labelledby="recent-logins-h">
      <CardBar>
        <h2 id="recent-logins-h" className="mr-auto text-base font-bold">
          Recent RADIUS Logins
        </h2>
        <span className="text-[13px] text-muted-foreground">Last 24 h</span>
        <Link href="/admin/radius-log" className="text-[13px] font-bold">
          Full log
        </Link>
      </CardBar>
      {q.isError ? (
        <div className="p-4">
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        </div>
      ) : !q.data ? (
        <div className="space-y-2.5 px-5 py-4" aria-busy>
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-9" />
          ))}
        </div>
      ) : q.data.items.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          No Radius logins in the last 24 hours.
        </p>
      ) : (
        <ul className="divide-y divide-divider">
          {q.data.items.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5">
              <Badge tone={e.accepted ? 'success' : 'danger'}>{e.accepted ? 'Accepted' : 'Rejected'}</Badge>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                {e.subscriberId && can('subscribers.read') ? (
                  <Link href={`/admin/subscribers/${e.subscriberId}`}>{e.username}</Link>
                ) : (
                  e.username
                )}
              </span>
              <time dateTime={e.at} className="w-full text-xs text-muted-foreground tabular-nums sm:w-auto">
                {fmtDateTime(e.at)}
              </time>
              {e.reason ? <p className="w-full text-xs break-words text-body">{e.reason}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
