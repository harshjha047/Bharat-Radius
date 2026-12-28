'use client';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { TopUpDialog, WalletStateBadge } from '@/components/billing';
import { actionLabel } from '@/components/audit-changes';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { ErrorState, KeyValue } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import type { ResellerDetail } from '@/lib/queries';
import { cn, fmtDateTime, fmtNum, fmtRupees, relTime } from '@/lib/utils';

type Tab = 'children' | 'customers' | 'wallet' | 'rates' | 'account' | 'history';

/** A customer filter the Customers tab opens with, picked from a count on the overview. */
export type CustomerFilter = {
  status?: 'active' | 'expired' | 'inactive' | 'new' | 'suspended' | 'disabled' | 'terminated';
  expiry?: '7d';
};
type OnTab = (t: Tab, filter?: CustomerFilter) => void;

/** First day of the current IST month, as YYYY-MM-DD. */
const istMonthStart = () => `${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7)}-01`;
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Everything about one reseller on one page: customers by status, account details, wallet this month, routers,
 * sign-ins and what its branch did. Staff see it as the first tab of a reseller; a reseller sees its own as
 * My business. Each part loads on its own and shows only with the permission it needs.
 */
export function ResellerOverview({
  d,
  onTab,
  showAccount = true,
  children,
}: {
  d: ResellerDetail;
  onTab?: OnTab;
  /** Off where the page header already shows the account details. */
  showAccount?: boolean;
  /** Extra sections, above Recent activity. */
  children?: ReactNode;
}) {
  const can = useCan();
  return (
    <div className="space-y-5">
      {can('subscribers.read') ? <Customers id={d.id} onTab={onTab} /> : null}
      {can('billing.read') && d.walletId ? <WalletSummary walletId={d.walletId} onTab={onTab} /> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {showAccount ? <Account d={d} onTab={onTab} /> : null}
        {can('nas.read') ? <Routers id={d.id} /> : null}
        {can('users.read') ? <SignIns id={d.id} onTab={onTab} /> : null}
      </div>
      {children}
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

/** One count in a segmented strip: a button when it opens something, plain text when it does not. */
function Cell({
  label,
  value,
  dot,
  ring,
  tone,
  note,
  onClick,
}: {
  label: string;
  value: ReactNode;
  dot?: string;
  ring?: boolean;
  tone?: 'warning' | 'muted';
  note?: string;
  onClick?: (() => void) | undefined;
}) {
  const body = (
    <>
      <span className="flex items-center gap-2 text-[13px] text-body">
        {dot ? (
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              ring ? cn('border-[1.5px] border-current', dot) : dot,
            )}
            aria-hidden
          />
        ) : null}
        {label}
      </span>
      <span
        className={cn(
          'mt-1 block text-[clamp(20px,2vw,24px)] leading-tight font-extrabold tracking-[-0.02em] text-foreground tabular-nums',
          tone === 'warning' && 'text-warning-text',
        )}
      >
        {value}
        {note ? <span className="ml-1.5 text-xs font-medium text-muted-foreground">{note}</span> : null}
      </span>
    </>
  );
  const base = cn(
    // The inset shadows draw the dividers, so they stay right however the cells wrap.
    'block min-w-0 px-4 py-3.5 text-left shadow-[1px_0_0_var(--divider),0_1px_0_var(--divider)] sm:px-5',
    tone === 'warning' && 'bg-[#fffaf0]',
    tone === 'muted' && 'bg-subtle',
  );
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        base,
        'cursor-pointer transition-[box-shadow,filter] hover:shadow-[1px_0_0_var(--divider),inset_0_-3px_0_var(--primary)] hover:brightness-[0.97] focus-visible:relative',
      )}
    >
      {body}
    </button>
  ) : (
    <div className={base}>{body}</div>
  );
}

function Customers({ id, onTab }: { id: string; onTab?: OnTab | undefined }) {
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
  const open = (f?: CustomerFilter) => (onTab ? () => onTab('customers', f) : undefined);
  return (
    <section aria-labelledby="ov-customers" className="overflow-hidden rounded-2xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4 pb-3">
        <h2 id="ov-customers" className="text-base font-bold">
          Customers <span className="text-sm font-medium text-muted-foreground">· whole branch</span>
        </h2>
        {onTab ? (
          <p className="hidden text-xs text-muted-foreground sm:block">
            Click a count to open those customers
          </p>
        ) : null}
      </div>
      <div className="grid grid-cols-2 border-t sm:grid-cols-[repeat(auto-fit,minmax(140px,1fr))]">
        <Cell label="Total" value={n(v?.total)} tone="muted" onClick={open()} />
        <Cell label="Active" value={n(v?.active)} dot="bg-success" onClick={open({ status: 'active' })} />
        {can('sessions.read') ? (
          <Cell
            label="Online now"
            value={online.isError ? '—' : n(online.data?.onlineUsers)}
            note={v && online.data ? `of ${fmtNum(v.active)} active` : undefined}
            dot="bg-chart-4"
          />
        ) : null}
        <Cell
          label="Expiring in 7 days"
          value={n(v?.expiring7d)}
          dot="bg-warning"
          tone={v?.expiring7d ? 'warning' : undefined}
          onClick={open({ expiry: '7d' })}
        />
        <Cell
          label="Expired"
          value={n(v?.expired)}
          dot="bg-destructive"
          onClick={open({ status: 'expired' })}
        />
        <Cell
          label="Inactive"
          value={n(v?.inactive)}
          dot="text-muted-foreground"
          ring
          onClick={open({ status: 'inactive' })}
        />
        <Cell label="New" value={n(v?.new)} dot="bg-primary" onClick={open({ status: 'new' })} />
        <Cell
          label="Suspended"
          value={n(v?.suspended)}
          dot="bg-chart-6"
          onClick={open({ status: 'suspended' })}
        />
        <Cell
          label="Disabled"
          value={n(v?.disabled)}
          dot="text-chart-6"
          ring
          onClick={open({ status: 'disabled' })}
        />
        <Cell
          label="Terminated"
          value={n(v?.terminated)}
          dot="text-destructive"
          ring
          onClick={open({ status: 'terminated' })}
        />
      </div>
    </section>
  );
}

function Account({ d, onTab }: { d: ResellerDetail; onTab?: OnTab | undefined }) {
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

function WalletSummary({ walletId, onTab }: { walletId: string; onTab?: OnTab | undefined }) {
  const [topUp, setTopUp] = useState(false);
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
  const d = w.data;
  const busy = <Skeleton className="h-7 w-24" />;
  return (
    <section aria-labelledby="ov-wallet" className="overflow-hidden rounded-2xl border bg-card">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3.5">
        <h2 id="ov-wallet" className="text-base font-bold">
          Wallet
        </h2>
        {d ? <WalletStateBadge state={d.state} /> : null}
        <div className="ml-auto flex flex-wrap gap-2">
          {d?.canTopUp && d.state !== 'frozen' ? (
            <Button size="sm" onClick={() => setTopUp(true)}>
              Send money
            </Button>
          ) : null}
          {onTab ? (
            <Button size="sm" variant="outline" onClick={() => onTab('wallet')}>
              Wallet details
            </Button>
          ) : d ? (
            <Button size="sm" variant="outline" asChild>
              <Link href={`/admin/wallets/${d.id}`}>
                Wallet page <ArrowUpRight />
              </Link>
            </Button>
          ) : null}
        </div>
      </div>
      {w.isError ? (
        <p className="border-t px-5 py-4 text-sm text-muted-foreground">Wallet details are not available.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 border-t lg:grid-cols-4">
            <div className="min-w-0 bg-accent px-4 py-3.5 text-accent-foreground shadow-[1px_0_0_var(--divider),0_1px_0_var(--divider)] sm:px-5">
              <p className="eyebrow !text-accent-foreground">Balance</p>
              <p className="mt-1 text-[clamp(20px,2vw,24px)] font-extrabold tracking-[-0.02em] tabular-nums">
                {d ? (d.unlimited ? 'Unlimited' : fmtRupees(d.balancePaise)) : busy}
              </p>
              {d ? (
                <p className="mt-0.5 text-xs">
                  {d.unlimited ? 'Level 1: never debited' : `Low at ${fmtRupees(d.lowBalanceThresholdPaise)}`}
                </p>
              ) : null}
            </div>
            <Figure label="Received" value={d ? fmtRupees(d.totals.receivedPaise) : busy} />
            <Figure
              label="Recharges"
              value={d ? fmtRupees(d.totals.rechargedPaise - d.totals.refundedPaise) : busy}
              hint={d?.totals.refundedPaise ? `${fmtRupees(d.totals.refundedPaise)} refunded` : undefined}
            />
            <Figure
              label="Sent down"
              value={d ? fmtRupees(d.totals.allocatedPaise) : busy}
              hint={
                d
                  ? `To ${fmtNum(d.children)} below · ${
                      d.creditLimitPaise ? `${fmtRupees(d.creditLimitPaise)} credit` : 'no credit limit'
                    }`
                  : undefined
              }
            />
          </div>
          {rep.data ? (
            <p className="bg-subtle px-5 py-2.5 text-xs text-muted-foreground">
              This month: {fmtRupees(sum('creditsPaise'))} added · {fmtRupees(sum('debitsPaise'))} spent ·{' '}
              {fmtNum(sum('count'))} entries
            </p>
          ) : null}
        </>
      )}
      {d ? <TopUpDialog wallet={d} open={topUp} onOpenChange={setTopUp} /> : null}
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: ReactNode; hint?: string | undefined }) {
  return (
    <div className="min-w-0 px-4 py-3.5 shadow-[1px_0_0_var(--divider),0_1px_0_var(--divider)] sm:px-5">
      <p className="eyebrow">{label}</p>
      <p className="mt-1 text-[clamp(20px,2vw,24px)] font-extrabold tracking-[-0.02em] break-words text-foreground tabular-nums">
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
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

function SignIns({ id, onTab }: { id: string; onTab?: OnTab | undefined }) {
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
