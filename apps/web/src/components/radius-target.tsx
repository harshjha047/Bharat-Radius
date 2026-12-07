'use client';
import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { CopyButton } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap } from '@/lib/api';

export function useRadiusTarget() {
  return useQuery({
    queryKey: ['radius-target'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/radius-target')),
    staleTime: Infinity,
  });
}

function Row({ label, value, hint }: { label: string; value: string | null; hint?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex items-center gap-1">
        {value ? (
          <>
            <span className="truncate font-mono text-sm">{value}</span>
            <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
          </>
        ) : (
          <span className="text-sm text-muted-foreground">Not set</span>
        )}
      </dd>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/**
 * What a router needs typed in by hand (any vendor): where to send RADIUS, and which address the panel's CoA and
 * API calls come from. With `router`, also that router's own address and CoA port.
 */
export function RadiusTarget({ router }: { router?: { ip: string; coaPort: number } }) {
  const t = useRadiusTarget().data;
  if (!t) return <Skeleton className="h-16 w-full rounded-xl" />;
  const from = t.egress.ip ?? t.apiSourceIps[0] ?? null;
  return (
    <section aria-label="Radius host and ports" className="rounded-xl border bg-subtle p-3">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">Radius host & ports</h2>
        <Badge tone={t.instance === 'production' ? 'success' : 'warning'}>
          {t.instance === 'production' ? 'Production' : 'Staging'}
        </Badge>
      </div>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Row
          label="Radius host"
          value={t.host ?? from}
          {...(t.host ? {} : { hint: 'This server’s public IP (RADIUS_PUBLIC_HOST not set)' })}
        />
        <Row label="Auth port" value={`${t.authPort}`} hint="UDP" />
        <Row label="Accounting port" value={`${t.acctPort}`} hint="UDP" />
        <Row label="Panel connects from" value={from} hint="Allow it for CoA and the router API" />
        {router ? (
          <>
            <Row label="This router’s IP" value={router.ip} hint="Radius packets must come from it" />
            <Row
              label="Its CoA port"
              value={`${router.coaPort}`}
              hint="UDP · disconnects and speed changes"
            />
          </>
        ) : null}
      </dl>
    </section>
  );
}
