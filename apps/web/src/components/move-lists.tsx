'use client';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { ErrorState } from '@/components/ui/misc';
import { api, download, unwrap } from '@/lib/api';
import { toast } from '@/lib/toast';
import { fmtNum } from '@/lib/utils';

const LISTS = { ready: 'Ready', waiting: 'Still waiting', unknown: 'Not here' } as const;
type List = keyof typeof LISTS;
const SHOWN = 200;

const Customer = ({ id, username }: { id: string | null; username: string }) =>
  id ? (
    <Link href={`/admin/subscribers/${id}`} className="font-semibold hover:underline">
      {username}
    </Link>
  ) : (
    username
  );

/** Which customers of a reseller can log in here, which not yet and why, and usernames its routers ask for in vain. */
export function MoveReadyCard({ resellerId }: { resellerId: string }) {
  const [list, setList] = useState<List>('waiting');
  const [busy, setBusy] = useState(false);
  const q = useQuery({
    queryKey: ['move', resellerId, list],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/resellers/{id}/ready-to-move', {
          params: { path: { id: resellerId }, query: { list } },
        }),
      ),
    placeholderData: (prev) => prev,
  });
  const n = q.data?.counts;
  const excel = async () => {
    setBusy(true);
    try {
      await download(
        `/api/v1/resellers/${resellerId}/ready-to-move/export?list=${list}`,
        `move-${list}.xlsx`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Download failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ready to move</CardTitle>
        <CardDescription>
          Ready: their password works here. Still waiting: correct the reason shown before the old RADIUS is
          switched off. Not here: usernames this reseller’s routers asked for in the last 30 days that do not
          exist here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="List">
              {(Object.keys(LISTS) as List[]).map((l) => (
                <Button
                  key={l}
                  size="sm"
                  variant={list === l ? 'default' : 'outline'}
                  aria-pressed={list === l}
                  onClick={() => setList(l)}
                >
                  {LISTS[l]}
                  {n ? ` (${fmtNum(n[l])})` : ''}
                </Button>
              ))}
              <Button size="sm" variant="outline" loading={busy} onClick={() => void excel()}>
                <Download /> Excel
              </Button>
            </div>
            <DataTable
              caption={LISTS[list]}
              loading={q.isLoading}
              rows={q.data?.items}
              rowKey={(r) => r.id ?? r.username}
              empty="Nobody in this list."
              columns={[
                { key: 'u', header: 'Username', cell: (r) => <Customer id={r.id} username={r.username} /> },
                { key: 'n', header: 'Name', cell: (r) => r.name ?? '—' },
                { key: 'w', header: list === 'unknown' ? 'Seen' : 'Reason', cell: (r) => r.note },
              ]}
            />
            {n && n[list] > SHOWN ? (
              <p className="text-xs text-muted-foreground">
                Showing the first {SHOWN}. The Excel file has all of them.
              </p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Phones and addresses to correct after an import. Nobody goes offline because of it. */
export function CheckListCard({ resellerId }: { resellerId: string }) {
  const q = useQuery({
    queryKey: ['check-list', resellerId],
    queryFn: () =>
      unwrap(api.GET('/api/v1/resellers/{id}/check-list', { params: { path: { id: resellerId } } })),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Check list{q.data ? ` (${fmtNum(q.data.count)})` : ''}</CardTitle>
        <CardDescription>
          Phone numbers used by more than 5 customers, and addresses that are empty or only the town. Open a
          customer to correct it. Nobody goes offline because of this list.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <DataTable
            caption="Check list"
            loading={q.isLoading}
            rows={q.data?.items}
            rowKey={(r) => r.id}
            empty="Nothing to correct."
            columns={[
              { key: 'u', header: 'Username', cell: (r) => <Customer id={r.id} username={r.username} /> },
              { key: 'n', header: 'Name', cell: (r) => r.name },
              { key: 'p', header: 'Phone', cell: (r) => r.phone },
              { key: 'a', header: 'Address', cell: (r) => r.address },
              { key: 'w', header: 'To correct', cell: (r) => r.problems.join('; ') },
            ]}
          />
        )}
        {q.data && q.data.count > SHOWN ? (
          <p className="text-xs text-muted-foreground">
            Showing the first {SHOWN}. Corrected customers leave the list and the next ones appear.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
