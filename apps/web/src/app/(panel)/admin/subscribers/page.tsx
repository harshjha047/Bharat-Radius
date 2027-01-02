'use client';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { BulkRenewDialog } from '@/components/bulk-renew';
import { SubscriberState, SyncState } from '@/components/status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { Select } from '@/components/ui/input';
import { ErrorState, PageHeader } from '@/components/ui/misc';
import { useDebounced } from '@/hooks/use-debounced';
import { api, unwrap } from '@/lib/api';
import { useCan, useMe } from '@/lib/auth';
import { CONNECTION_LABEL, CONNECTION_TYPES, isConnectionType, type ConnectionType } from '@/lib/connection';
import { usePlans, type Subscriber } from '@/lib/queries';
import { cn, daysUntil, expiringIn, fmtDate } from '@/lib/utils';

type Status = 'active' | 'inactive' | 'new' | 'suspended' | 'disabled' | 'terminated' | 'expired';
type Expiry = 'today' | 'tomorrow' | '7d' | 'expired-month';
const EXPIRY: [Expiry, string][] = [
  ['today', 'Expiring today'],
  ['tomorrow', 'Expiring tomorrow'],
  ['7d', 'Expiring in 7 days'],
  ['expired-month', 'Expired this month'],
];
const isExpiry = (v: string | null): v is Expiry => EXPIRY.some(([k]) => k === v);
const CHIPS: [Status | '', string][] = [
  ['', 'All'],
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['inactive', 'Inactive'],
  ['new', 'New'],
  ['suspended', 'Suspended'],
  ['disabled', 'Disabled'],
  ['terminated', 'Terminated'],
];

function Expiry({ s }: { s: Subscriber }) {
  const days = daysUntil(s.expiresAt);
  if (days === null) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="flex flex-col whitespace-nowrap" title={fmtDate(s.expiresAt)}>
      <span
        className={cn(
          'tabular-nums',
          days <= 0
            ? 'font-bold text-danger-text'
            : days <= 3
              ? 'font-bold text-warning-text'
              : 'text-foreground',
        )}
      >
        {expiringIn(s.expiresAt)}
      </span>
      <span className="text-xs text-muted-foreground tabular-nums">{fmtDate(s.expiresAt)}</span>
    </span>
  );
}

const expiredRow = (s: Subscriber) => {
  const days = daysUntil(s.expiresAt);
  return s.status === 'active' && days !== null && days <= 0
    ? 'bg-danger-bg/50 hover:bg-danger-bg'
    : undefined;
};

function SubscribersList() {
  const router = useRouter();
  const params = useSearchParams();
  const can = useCan();
  const ownReseller = useMe().data?.user.resellerId;
  const { plans, byId } = usePlans();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [status, setStatus] = useState<Status | ''>((params.get('status') as Status | null) ?? '');
  const [planId, setPlanId] = useState(params.get('plan') ?? '');
  const [expiry, setExpiryRaw] = useState<Expiry | ''>(
    isExpiry(params.get('expiry')) ? (params.get('expiry') as Expiry) : '',
  );
  // An expiry window already means "active, by validity", so it and the status chips exclude each other.
  const setExpiry = (v: Expiry | '') => {
    setExpiryRaw(v);
    if (v) setStatus('');
  };
  const pickStatus = (v: Status | '') => {
    setStatus(v);
    if (v) setExpiryRaw('');
  };
  // Set by dashboard cards (KYC not verified, static IP); shown as a removable chip.
  const [kyc, setKyc] = useState(params.get('kyc') === 'unverified' ? 'unverified' : '');
  const [staticIp, setStaticIp] = useState(params.get('staticIp') === 'yes' ? 'yes' : '');
  const [conn, setConn] = useState<ConnectionType | ''>(
    isConnectionType(params.get('conn')) ? (params.get('conn') as ConnectionType) : '',
  );
  const dq = useDebounced(q.trim(), 300);

  // Keep filters in the URL so Back and shared links return to the same list.
  useEffect(() => {
    const s = new URLSearchParams();
    if (dq) s.set('q', dq);
    if (status) s.set('status', status);
    if (planId) s.set('plan', planId);
    if (expiry) s.set('expiry', expiry);
    if (kyc) s.set('kyc', kyc);
    if (staticIp) s.set('staticIp', staticIp);
    if (conn) s.set('conn', conn);
    const next = s.toString();
    if (next !== params.toString())
      router.replace(`/admin/subscribers${next ? `?${next}` : ''}`, { scroll: false });
  }, [dq, status, planId, expiry, kyc, staticIp, conn, params, router]);

  const list = useInfiniteQuery({
    queryKey: ['subscribers', { q: dq, status, planId, expiry, kyc, staticIp, conn }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/subscribers', {
          params: {
            query: {
              limit: 50,
              ...(dq ? { q: dq } : {}),
              ...(status ? { status } : {}),
              ...(planId ? { planId } : {}),
              ...(expiry ? { expiry } : {}),
              ...(kyc ? { kyc: 'unverified' as const } : {}),
              ...(staticIp ? { staticIp: 'yes' as const } : {}),
              ...(conn ? { connectionType: conn } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
    placeholderData: (prev) => prev,
  });
  const rows = list.data?.pages.flatMap((p) => p.items);
  // Ticked rows for bulk renewal: only the rows on screen; a new filter starts a new selection.
  const filterKey = JSON.stringify([dq, status, planId, expiry, kyc, staticIp, conn]);
  const [sel, setSel] = useState<{ k: string; ids: Set<string> }>({ k: '', ids: new Set() });
  const picked = sel.k === filterKey ? sel.ids : new Set<string>();
  const pick = (ids: Set<string>) => setSel({ k: filterKey, ids });
  const [renewing, setRenewing] = useState(false);
  const canRenew = can('recharges.create');
  const allPicked = !!rows?.length && rows.every((r) => picked.has(r.id));

  return (
    <>
      <PageHeader
        title="Subscribers"
        actions={
          <>
            {ownReseller ? (
              <Button asChild variant="outline">
                <Link href={`/admin/resellers/${ownReseller}?tab=move`}>Check list</Link>
              </Button>
            ) : null}
            {can('subscribers.write') ? (
              <Button asChild>
                <Link href="/admin/subscribers/new">
                  <Plus /> New subscriber
                </Link>
              </Button>
            ) : null}
          </>
        }
      />
      <div
        role="group"
        aria-label="Status"
        className="-mx-4 mb-4 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0"
      >
        {CHIPS.map(([v, label]) => (
          <button
            key={v}
            type="button"
            aria-pressed={status === v && !expiry}
            onClick={() => pickStatus(v)}
            className={cn(
              'h-9 shrink-0 rounded-full border border-input bg-card px-3.5 text-[13px] font-semibold text-foreground hover:bg-subtle',
              status === v && !expiry && 'border-primary bg-primary text-primary-foreground hover:bg-primary',
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3.5">
          <label className="flex h-10 flex-[1_1_260px] items-center gap-2 rounded-xl border border-input px-3 focus-within:border-primary">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:shadow-none"
              placeholder="Name, C-number, username, phone"
              aria-label="Search subscribers"
              maxLength={64}
            />
          </label>
          <Select
            value={planId}
            onChange={(e) => setPlanId(e.target.value)}
            aria-label="Plan"
            className={cn('min-w-44 sm:w-auto', planId && 'border-accent-border bg-accent font-semibold')}
          >
            <option value="">Plan: Any</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            value={expiry}
            onChange={(e) => setExpiry(e.target.value as Expiry | '')}
            aria-label="Expiry"
            className={cn('min-w-44 sm:w-auto', expiry && 'border-accent-border bg-accent font-semibold')}
          >
            <option value="">Expiry: Any</option>
            {EXPIRY.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
          <Select
            value={conn}
            onChange={(e) => setConn(e.target.value as ConnectionType | '')}
            aria-label="Connection type"
            className={cn('min-w-44 sm:w-auto', conn && 'border-accent-border bg-accent font-semibold')}
          >
            <option value="">Connection: Any</option>
            {CONNECTION_TYPES.map((k) => (
              <option key={k} value={k}>
                {CONNECTION_LABEL[k]}
              </option>
            ))}
          </Select>
          {[
            kyc && { label: 'KYC not verified', clear: () => setKyc('') },
            staticIp && { label: 'Has a static IP', clear: () => setStaticIp('') },
          ]
            .filter((c): c is { label: string; clear: () => void } => !!c)
            .map((c) => (
              <Button
                key={c.label}
                variant="outline"
                onClick={c.clear}
                aria-label={`Remove filter: ${c.label}`}
              >
                {c.label} <X />
              </Button>
            ))}
          {q || status || planId || expiry || kyc || staticIp || conn ? (
            <Button
              variant="ghost"
              onClick={() => {
                setQ('');
                setStatus('');
                setPlanId('');
                setExpiryRaw('');
                setKyc('');
                setStaticIp('');
                setConn('');
              }}
            >
              Clear
            </Button>
          ) : null}
        </div>
        {picked.size ? (
          <div
            role="region"
            aria-label="Selected subscribers"
            className="mx-4 mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-accent-border bg-accent px-4 py-2.5 text-sm"
          >
            <span className="mr-auto font-semibold">{picked.size} selected</span>
            <Button variant="ghost" size="sm" onClick={() => pick(new Set())}>
              Clear
            </Button>
            <Button size="sm" onClick={() => setRenewing(true)}>
              <RefreshCw /> Renew
            </Button>
          </div>
        ) : null}
        {renewing ? (
          <BulkRenewDialog
            ids={[...picked]}
            open={renewing}
            onOpenChange={setRenewing}
            onDone={() => pick(new Set())}
          />
        ) : null}
        {list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : (
          <DataTable
            bare
            caption="Subscribers"
            loading={list.isLoading}
            rows={rows}
            rowKey={(s) => s.id}
            onRowClick={(s) => router.push(`/admin/subscribers/${s.id}`)}
            rowClassName={expiredRow}
            hasMore={list.hasNextPage}
            loadingMore={list.isFetchingNextPage}
            onLoadMore={() => void list.fetchNextPage()}
            empty={
              dq || status || planId || expiry || conn
                ? 'No subscriber matches these filters.'
                : 'No subscribers yet.'
            }
            columns={[
              ...(canRenew
                ? [
                    {
                      key: 'pick',
                      className: 'w-10',
                      header: (
                        <input
                          type="checkbox"
                          aria-label="Select all on this page"
                          checked={allPicked}
                          disabled={!rows?.length}
                          onChange={(e) => pick(new Set(e.target.checked ? rows!.map((r) => r.id) : []))}
                        />
                      ),
                      cell: (s: Subscriber) => (
                        <input
                          type="checkbox"
                          aria-label={`Select ${s.name}`}
                          checked={picked.has(s.id)}
                          // The row itself opens the subscriber.
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            const next = new Set(picked);
                            if (e.target.checked) next.add(s.id);
                            else next.delete(s.id);
                            pick(next);
                          }}
                        />
                      ),
                    },
                  ]
                : []),
              {
                key: 'name',
                header: 'Subscriber',
                cell: (s) => (
                  <div className="flex min-w-0 flex-col">
                    <Link
                      href={`/admin/subscribers/${s.id}`}
                      className="font-semibold text-foreground hover:text-primary"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {s.name}
                    </Link>
                    <span className="font-mono text-xs text-muted-foreground">
                      {s.customerNo} · {s.username}
                      {s.connectionType !== 'pppoe' ? ` · ${CONNECTION_LABEL[s.connectionType]}` : ''}
                    </span>
                  </div>
                ),
              },
              {
                key: 'plan',
                header: 'Plan',
                cell: (s) => (
                  <span className="whitespace-nowrap">
                    {s.planId ? (byId.get(s.planId)?.name ?? '…') : '—'}
                  </span>
                ),
              },
              ...(can('resellers.read')
                ? [
                    {
                      key: 'reseller',
                      header: 'Reseller',
                      cell: (s: Subscriber) =>
                        s.reseller ? (
                          <span className="flex min-w-0 flex-col" title={s.reseller.code}>
                            <span className="truncate">{s.reseller.name}</span>
                            <span className="font-mono text-xs text-muted-foreground">{s.reseller.code}</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Direct</span>
                        ),
                      hideOnMobile: true,
                    },
                  ]
                : []),
              {
                key: 'nas',
                header: 'Router (NAS)',
                cell: (s: Subscriber) =>
                  s.nas ? (
                    <span
                      className="flex min-w-0 flex-col"
                      title={s.nas.online ? 'Online now' : 'Last session'}
                    >
                      <span className="flex items-center gap-1.5 truncate">
                        <span
                          aria-hidden
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            s.nas.online ? 'bg-success' : 'bg-border',
                          )}
                        />
                        {s.nas.name ?? s.nas.ip}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {s.nas.name ? s.nas.ip : s.nas.online ? 'online' : 'last session'}
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  ),
                hideOnMobile: true,
              },
              {
                key: 'state',
                header: 'Status',
                cell: (s) => (
                  <span className="flex flex-wrap justify-end gap-1 sm:justify-start">
                    <SubscriberState s={s} />
                    <SyncState s={s} />
                  </span>
                ),
              },
              { key: 'expires', header: 'Expiring in', cell: (s) => <Expiry s={s} /> },
              {
                key: 'phone',
                header: 'Phone',
                cell: (s) => <span className="whitespace-nowrap tabular-nums">{s.phone}</span>,
                hideOnMobile: true,
              },
            ]}
          />
        )}
      </Card>
    </>
  );
}

export default function SubscribersPage() {
  return (
    <Suspense>
      <SubscribersList />
    </Suspense>
  );
}
