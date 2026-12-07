'use client';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { actionLabel, AuditChanges } from '@/components/audit-changes';
import { RouterForm } from '@/components/router-form';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { ErrorState, KeyValue } from '@/components/ui/misc';
import { api, unwrap } from '@/lib/api';
import type { Nas } from '@/lib/queries';
import { toast } from '@/lib/toast';
import { fmtDateTime, relTime } from '@/lib/utils';

export const VENDOR_LABEL: Record<Nas['vendor'], string> = {
  mikrotik: 'MikroTik',
  cisco: 'Cisco',
  juniper: 'Juniper',
  huawei: 'Huawei',
  other: 'Other',
};

const when = (at: string, by: Nas['createdBy']) => (
  <span title={fmtDateTime(at)}>
    {fmtDateTime(at)}
    {by ? ` · ${by.name}` : ''}
  </span>
);

/** NAS information at a glance (what H8 showed on its NAS page), with who created and last changed it. */
export function RouterDetails({ n }: { n: Nas }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Details</CardTitle>
      </CardHeader>
      <CardContent>
        <KeyValue
          items={[
            ['Name', n.name],
            ['IP address', <span className="font-mono">{n.ip}</span>],
            ['Gateway IP', n.gatewayIp ? <span className="font-mono">{n.gatewayIp}</span> : '—'],
            ['Vendor', VENDOR_LABEL[n.vendor]],
            ['Owner', n.owner ? `${n.owner.name} · ${n.owner.code}` : 'ISP'],
            ['POP', n.location.popName ?? '—'],
            ['Status', n.status === 'disabled' ? 'Disabled' : 'Active'],
            ['Created', when(n.createdAt, n.createdBy)],
            ['Last changed', when(n.updatedAt, n.updatedBy)],
          ]}
        />
      </CardContent>
    </Card>
  );
}

export function EditRouterButton({ n }: { n: Nas }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (body: Record<string, unknown>) =>
      unwrap(api.PATCH('/api/v1/nas/{id}', { params: { path: { id: n.id } }, body: body as never })),
    onSuccess: (x) => {
      qc.setQueryData(['nas', n.id], x);
      void qc.invalidateQueries({ queryKey: ['nas'] });
      setOpen(false);
      toast.success('Saved. Our Radius server picks it up within 30 seconds.');
    },
  });
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Pencil /> Edit
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="Edit router" wide>
          {open ? (
            <RouterForm
              nas={n}
              submitting={save.isPending}
              onSubmit={(b) => save.mutateAsync(b)}
              onCancel={() => setOpen(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function RouterHistory({ id }: { id: string }) {
  const q = useInfiniteQuery({
    queryKey: ['nas', id, 'history'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/nas/{id}/history', {
          params: { path: { id }, query: { limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <DataTable
      caption="Router history"
      loading={q.isLoading}
      rows={q.data?.pages.flatMap((p) => p.items)}
      rowKey={(r) => r.id}
      hasMore={q.hasNextPage}
      loadingMore={q.isFetchingNextPage}
      onLoadMore={() => void q.fetchNextPage()}
      empty="No changes recorded."
      columns={[
        { key: 'at', header: 'When', cell: (r) => <span title={fmtDateTime(r.at)}>{relTime(r.at)}</span> },
        { key: 'who', header: 'Who', cell: (r) => r.actor.name },
        { key: 'what', header: 'What', cell: (r) => actionLabel(r.action) },
        {
          key: 'changes',
          header: 'Changes',
          hideOnMobile: true,
          cell: (r) => <AuditChanges before={r.before} after={r.after} />,
        },
      ]}
    />
  );
}
