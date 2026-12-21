'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { ErrorState } from '@/components/ui/misc';
import { api, unwrap } from '@/lib/api';

/** Read-only report: static IPs typed by hand that lie inside one of the ISP's IP pools (pool and router). */
export function StaticIpReport() {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ['ip-pools', 'static-ips'],
    queryFn: () => unwrap(api.GET('/api/v1/ip-pools/static-ips')),
    enabled: open,
  });
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Static IPs in pools
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          wide
          title="Static IPs inside IP pools"
          description="Typed by hand before the pool existed. Inside a public or fixed pool the router or the panel may give the same address to someone else: move these customers to a free address. Nothing here changes anything."
        >
          {q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : (
            <DataTable
              caption="Static IPs inside IP pools"
              loading={q.isLoading}
              rows={q.data?.items}
              rowKey={(r) => `${r.subscriberId}-${r.pool}-${r.router}`}
              empty="No static IP lies inside an IP pool."
              columns={[
                {
                  key: 'customer',
                  header: 'Customer',
                  cell: (r) => (
                    <Link className="underline" href={`/admin/subscribers/${r.subscriberId}`}>
                      {r.customerNo}
                      {r.username ? ` · ${r.username}` : ''}
                    </Link>
                  ),
                },
                {
                  key: 'ip',
                  header: 'Static IP',
                  cell: (r) => <span className="font-mono">{r.staticIp}</span>,
                },
                {
                  key: 'pool',
                  header: 'Pool',
                  cell: (r) => (
                    <span className="flex flex-wrap items-center gap-1.5">
                      {r.pool}
                      <Badge tone={r.tag === 'public' ? 'info' : 'neutral'}>
                        {r.use === 'fixed' ? 'Fixed' : r.tag === 'public' ? 'Public' : 'Private'}
                      </Badge>
                    </span>
                  ),
                },
                { key: 'router', header: 'Router', cell: (r) => r.router },
              ]}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
