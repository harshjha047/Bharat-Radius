'use client';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { actionLabel } from '@/components/audit-changes';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { ErrorState, KeyValue, Stat } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import type { ResellerDetail } from '@/lib/queries';
import { fmtDateTime, fmtNum, fmtRupees, relTime } from '@/lib/utils';

type Tab = 'children' | 'customers' | 'wallet' | 'rates' | 'account' | 'history';

/** First day of the current IST month, as YYYY-MM-DD. */
const istMonthStart = () => `${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7)}-01`;
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Everything about one reseller on one page: customers by status, account details, wallet this month, routers,
 * sign-ins and what its branch did. Staff see it as the first tab of a reseller; a reseller sees its own as
 * My business. Each part loads on its own and shows only with the permission it needs.
 */
export function ResellerOverview({ d, onTab }: { d: ResellerDetail; onTab?: (t: Tab) => void }) {
  const can = useCan();
  return (
    <div className="space-y-5">
      {can('subscribers.read') ? <Customers id={d.id} onTab={onTab} /> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Account d={d} onTab={onTab} />
        {can('billing.read') && d.walletId ? <WalletMonth walletId={d.walletId} onTab={onTab} /> : null}
        {can('nas.read') ? <Routers id={d.id} /> : null}
        {can('users.read') ? <SignIns id={d.id} onTab={onTab} /> : null}
      </div>
      <Activity id={d.id} />
    </div>
  );
}

function More({ onClick, children }: { onClick?: () => void; children: string }) {
  if (!onClick) return null;
  return (
    <Button variant="ghost" size="sm" className="ml-auto" onClick={onClick}>
      {children}
    </Button>
  );
}

function Customers({ id, onTab }: { id: string; onTab?: (t: Tab) => void }) {
  const can = useCan();
  const s = useQuery({
    queryKey: ['subscribers', 'summary', { resellerId: id }],
    queryFn: () => unwrap(api.GET('/api/v1/subscribers/summary', { params: { query: { resellerId: id } } })),
    refetchInterval: 60_000,
  });
  const online = useQuery({
    queryKey: ['sessions', 'summary', { resellerId: id }],
    queryFn: () => unwrap(api.GET('/api/v1/sessions/summary', { params: { query: { resellerId: id } } })),
    enabled: can('sessions.read'),
    refetchInterval: 30_000,
  });
  if (s.isError) return <ErrorState error={s.error} onRetry={() => void s.refetch()} />;
  const v = s.data;
  const n = (x: number | undefined) => (x === undefined ? <Skeleton className="h-7 w-12" /> : fmtNum(x));
  return (
    <section aria-label="Customers in this branch">
      <div className="mb-2 flex items-center">
        <h2 className="text-sm font-semibold">Customers (whole branch)</h2>
        <More onClick={onTab ? () => onTab('customers') : undefined}>Open customers</More>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        <Stat label="Total" value={n(v?.total)} />
        <Stat label="Active" value={n(v?.active)} dot="success" />
        {can('sessions.read') ? (
          <Stat label="Online now" value={online.isError ? '—' : n(online.data?.onlineUsers)} dot="teal" />
        ) : null}
        <Stat label="Expired" value={n(v?.expired)} dot="danger" />
        <Stat label="Expiring in 7 days" value={n(v?.expiring7d)} dot="warning" />
        <Stat label="Suspended" value={n(v?.suspended)} />
        <Stat label="Disabled" value={n(v?.disabled)} />
      </div>
    </section>
  );
}

function Account({ d, onTab }: { d: ResellerDetail; onTab?: (t: Tab) => void }) {
  const parent = d.path.at(-1);
  const a = d.address;
  const address = a ? [a.line1, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ') : '';
  return (
    <Card>
      <CardHeader className="flex flex-row items-center">
        <CardTitle>Account details</CardTitle>
        <More onClick={onTab ? () => onTab('account') : undefined}>Edit & sign-ins</More>
      </CardHeader>
      <CardContent>
        <KeyValue
          items={[
            ['Code', <span className="font-mono">{d.code}</span>],
            [
              'Status',
              d.status === 'active' ? (
                d.blockedBy ? (
                  <Badge tone="warning">Blocked by {d.blockedBy.name}</Badge>
                ) : (
                  <Badge tone="success">Active</Badge>
                )
              ) : (
                <Badge tone="danger">
                  {d.suspendReason ? `Suspended · ${d.suspendReason}` : 'Suspended'}
                </Badge>
              ),
            ],
            ['Owner', d.ownerName],
            ['Mobile', d.phone ?? '—'],
            ['Email', d.email ?? '—'],
            ['GSTIN', d.gstin ? <span className="font-mono">{d.gstin}</span> : '—'],
            ['Address', address || '—'],
            [
              'Under',
              parent ? (
                <Link href={`/admin/resellers/${parent.id}`} className="hover:underline">
                  {parent.name} · {parent.code}
                </Link>
              ) : (
                'The ISP'
              ),
            ],
            ['Level', `${d.level}`],
            ['Credit limit', fmtRupees(d.creditLimitPaise)],
            [
              'Sub-resellers',
              d.canCreateSubResellers ? `Can add · ${fmtNum(d.counts.subResellers)} now` : 'Cannot add',
            ],
            [
              'Permissions',
              d.permissionsSet
                ? `${d.permissions.length} granted`
                : `All of its parent’s (${d.permissions.length})`,
            ],
            ['Last changed', <span title={fmtDateTime(d.updatedAt)}>{relTime(d.updatedAt)}</span>],
          ]}
        />
      </CardContent>
    </Card>
  );
}

function WalletMonth({ walletId, onTab }: { walletId: string; onTab?: (t: Tab) => void }) {
  const from = istMonthStart();
  const to = istToday();
  const w = useQuery({
    queryKey: ['wallet', walletId],
    queryFn: () => unwrap(api.GET('/api/v1/wallets/{id}', { params: { path: { id: walletId } } })),
  });
  const rep = useQuery({
    queryKey: ['wallet-report', walletId, from, to],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/wallets/{id}/report', { params: { path: { id: walletId }, query: { from, to } } }),
      ),
    staleTime: 5 * 60_000,
  });
  const rows = rep.data?.rows ?? [];
  const sum = (k: 'creditsPaise' | 'debitsPaise' | 'count') => rows.reduce((n, r) => n + r[k], 0);
  const busy = (x: unknown) => (x === undefined ? <Skeleton className="h-5 w-20" /> : null);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center">
        <CardTitle>Wallet</CardTitle>
        <More onClick={onTab ? () => onTab('wallet') : undefined}>Open wallet</More>
      </CardHeader>
      <CardContent>
        {w.isError || rep.isError ? (
          <p className="text-sm text-muted-foreground">Wallet details are not available.</p>
        ) : (
          <KeyValue
            items={[
              ['Balance', busy(w.data) ?? fmtRupees(w.data!.balancePaise)],
              ['Credit limit', busy(w.data) ?? fmtRupees(w.data!.creditLimitPaise)],
              ['Added this month', busy(rep.data) ?? fmtRupees(sum('creditsPaise'))],
              ['Spent this month', busy(rep.data) ?? fmtRupees(sum('debitsPaise'))],
              ['Entries this month', busy(rep.data) ?? fmtNum(sum('count'))],
            ]}
          />
        )}
      </CardContent>
    </Card>
  );
}

function Routers({ id }: { id: string }) {
  const can = useCan();
  const nas = useQuery({
    queryKey: ['nas', 'reseller', id],
    queryFn: () => unwrap(api.GET('/api/v1/nas', { params: { query: { resellerId: id, limit: 50 } } })),
  });
  const online = useQuery({
    queryKey: ['sessions', 'summary', { resellerId: id }],
    queryFn: () => unwrap(api.GET('/api/v1/sessions/summary', { params: { query: { resellerId: id } } })),
    enabled: can('sessions.read'),
    refetchInterval: 30_000,
  });
  const by = new Map(online.data?.byNas.map((x) => [x.nasIp, x.online]) ?? []);
  const items = nas.data?.items ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Routers</CardTitle>
      </CardHeader>
      <CardContent>
        {nas.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : nas.isError ? (
          <p className="text-sm text-muted-foreground">Routers are not available.</p>
        ) : !items.length ? (
          <p className="text-sm text-muted-foreground">No routers of its own; its customers use the ISP’s.</p>
        ) : (
          <ul className="divide-y text-sm">
            {items.slice(0, 6).map((n) => (
              <li key={n.id} className="flex items-center gap-2 py-2">
                <Link
                  href={`/admin/routers/${n.id}`}
                  className="min-w-0 flex-1 truncate font-medium hover:underline"
                >
                  {n.name}
                </Link>
                <span className="font-mono text-xs text-muted-foreground">{n.ip}</span>
                {n.status === 'disabled' ? <Badge tone="neutral">Disabled</Badge> : null}
                {can('sessions.read') ? (
                  <Link
                    href={`/admin/sessions?nas=${encodeURIComponent(n.ip)}`}
                    className="w-10 text-right tabular-nums hover:underline"
                    aria-label={`${by.get(n.ip) ?? 0} online on ${n.name}`}
                  >
                    {by.get(n.ip) ?? 0}
                  </Link>
                ) : null}
              </li>
            ))}
            {items.length > 6 ? (
              <li className="pt-2 text-xs text-muted-foreground">+{items.length - 6} more on Routers</li>
            ) : null}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function SignIns({ id, onTab }: { id: string; onTab?: (t: Tab) => void }) {
  const users = useQuery({
    queryKey: ['users', { resellerId: id }],
    queryFn: () => unwrap(api.GET('/api/v1/users', { params: { query: { resellerId: id, limit: 100 } } })),
  });
  const items = (users.data?.items ?? []).filter((u) => u.resellerId === id);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center">
        <CardTitle>Sign-ins</CardTitle>
        <More onClick={onTab ? () => onTab('account') : undefined}>Manage</More>
      </CardHeader>
      <CardContent>
        {users.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : users.isError ? (
          <p className="text-sm text-muted-foreground">Sign-ins are not available.</p>
        ) : !items.length ? (
          <p className="text-sm text-muted-foreground">No sign-ins yet.</p>
        ) : (
          <ul className="divide-y text-sm">
            {items.map((u) => (
              <li key={u.id} className="flex items-center gap-2 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{u.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{u.email ?? u.phone}</span>
                </span>
                {u.status !== 'active' ? <Badge tone="neutral">{u.status}</Badge> : null}
                <span
                  className="text-xs text-muted-foreground"
                  title={u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : ''}
                >
                  {u.lastLoginAt ? `Last in ${relTime(u.lastLoginAt)}` : 'Never signed in'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

const ENTITY_HREF: Record<string, (id: string) => string> = {
  subscriber: (id) => `/admin/subscribers/${id}`,
  reseller: (id) => `/admin/resellers/${id}`,
  nas: (id) => `/admin/routers/${id}`,
};

function Activity({ id }: { id: string }) {
  const q = useInfiniteQuery({
    queryKey: ['reseller-activity', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/resellers/{id}/activity', {
          params: { path: { id }, query: { limit: 20, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <section aria-label="Recent activity">
      <h2 className="mb-2 text-sm font-semibold">Recent activity (its sign-ins and sub-resellers’)</h2>
      <DataTable
        caption="Recent activity"
        loading={q.isLoading}
        rows={q.data?.pages.flatMap((p) => p.items)}
        rowKey={(r) => r.id}
        hasMore={q.hasNextPage}
        loadingMore={q.isFetchingNextPage}
        onLoadMore={() => void q.fetchNextPage()}
        empty="Nothing recorded yet."
        columns={[
          { key: 'at', header: 'When', cell: (r) => <span title={fmtDateTime(r.at)}>{relTime(r.at)}</span> },
          { key: 'who', header: 'Who', cell: (r) => r.actor.name },
          { key: 'what', header: 'What', cell: (r) => actionLabel(r.action) },
          {
            key: 'on',
            header: 'On',
            hideOnMobile: true,
            cell: (r) => {
              const label = r.entity.label ?? '—';
              const href = r.entity.id ? ENTITY_HREF[r.entity.type]?.(r.entity.id) : undefined;
              return href ? (
                <Link href={href} className="hover:underline">
                  {label}
                </Link>
              ) : (
                label
              );
            },
          },
        ]}
      />
    </section>
  );
}
