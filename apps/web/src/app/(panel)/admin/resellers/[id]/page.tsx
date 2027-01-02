'use client';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  ChevronRight,
  X,
  FileUp,
  LogIn,
  MoreHorizontal,
  MoveRight,
  Pencil,
  PlayCircle,
  Plus,
  Trash2,
  UserPlus,
} from 'lucide-react';
import Link from 'next/link';
import { enterViewAs } from '@/lib/view-as';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { toast } from '@/lib/toast';
import { AuditChanges, actionLabel } from '@/components/audit-changes';
import { ResellerBranding } from '@/components/branding';
import { ResellerRates, ResellerWallet } from '@/components/reseller-billing';
import { ResellerLogins } from '@/components/reseller-logins';
import { ResellerForm } from '@/components/reseller-form';
import { ResellerPermissions } from '@/components/reseller-permissions';
import { ResellerAlerts, ResellerProfileLine, initials } from '@/components/reseller-header';
import { CheckListCard, MoveReadyCard } from '@/components/move-lists';
import { PasswordLearningCard } from '@/components/password-learning';
import { ResellerOverview, type CustomerFilter } from '@/components/reseller-overview';
import { RouterEnroll } from '@/components/router-enroll';
import { ResellerPicker, type ResellerRef } from '@/components/reseller-picker';
import { PageSkeleton } from '@/components/shell';
import { ResellerState, SubscriberState } from '@/components/status';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/dropdown';
import { Checkbox, Input } from '@/components/ui/input';
import { ConfirmDialog, ErrorState, Field, KeyValue } from '@/components/ui/misc';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api, unwrap } from '@/lib/api';
import { useCan, useMe, type Permission } from '@/lib/auth';
import type { ResellerDetail, Subscriber } from '@/lib/queries';
import { createdMessage, fmtDate, fmtDateTime, fmtNum, fmtRupees, relTime } from '@/lib/utils';

type Action = 'edit' | 'add' | 'suspend' | 'activate' | 'move' | 'delete' | 'import' | null;
const TABS = ['overview', 'children', 'customers', 'wallet', 'rates', 'account', 'move', 'history'] as const;
type Tab = (typeof TABS)[number];

export default function ResellerPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Reseller />
    </Suspense>
  );
}

function Reseller() {
  const { id } = useParams<{ id: string }>();
  const params = useSearchParams();
  const asked = params.get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(asked && TABS.includes(asked) ? asked : 'overview');
  const [filter, setFilter] = useState<CustomerFilter | undefined>();
  const [action, setAction] = useState<Action>(null);
  // Keep the open tab in the address (shareable, survives reload) without a navigation.
  const pick = (t: string, f?: CustomerFilter) => {
    setTab(t as Tab);
    setFilter(t === 'customers' ? f : undefined);
    const u = new URL(window.location.href);
    if (t === 'overview') u.searchParams.delete('tab');
    else u.searchParams.set('tab', t);
    window.history.replaceState(window.history.state, '', u);
  };
  const can = useCan();
  const me = useMe();
  const r = useQuery({
    queryKey: ['reseller', id],
    queryFn: () => unwrap(api.GET('/api/v1/resellers/{id}', { params: { path: { id } } })),
  });
  if (r.isLoading) return <PageSkeleton />;
  if (r.isError) return <ErrorState error={r.error} onRetry={() => void r.refetch()} />;
  const d = r.data!;

  const staff = me.data?.user.type !== 'reseller';
  const self = me.data?.user.resellerId === d.id;
  const canManage = can('resellers.write') && !self;
  const parent = d.path.at(-1);

  return (
    <>
      <nav
        aria-label="Reseller path"
        className="mb-3 flex flex-wrap items-center gap-1 text-[13px] text-muted-foreground"
      >
        <Link href="/admin/resellers" className="font-semibold hover:underline">
          Resellers
        </Link>
        {d.path.map((x) => (
          <span key={x.id} className="flex items-center gap-1">
            <ChevronRight className="size-3" aria-hidden />
            <Link href={`/admin/resellers/${x.id}`} className="hover:underline">
              {x.name}
            </Link>
          </span>
        ))}
        <ChevronRight className="size-3" aria-hidden />
        <span>{d.code}</span>
      </nav>
      <section aria-label="Reseller" className="mb-5 rounded-2xl border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-4">
            <span
              aria-hidden
              className="grid size-12 shrink-0 place-items-center rounded-[14px] bg-primary text-lg font-extrabold text-primary-foreground sm:size-14 sm:text-xl"
            >
              {initials(d.name)}
            </span>
            <div className="min-w-0">
              <h1 className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[21px] font-extrabold tracking-[-0.03em] sm:text-[26px]">
                <span className="min-w-0 break-words">{d.name}</span> <ResellerState r={d} />
              </h1>
              <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
                <span className="font-mono font-medium text-foreground">{d.code}</span>
                <span>
                  Level {d.level} · {parent ? `under ${parent.name}` : 'directly under the ISP'}
                </span>
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <ResellerAlerts
              d={d}
              staff={staff}
              canManage={canManage}
              onEdit={() => setAction('edit')}
              onAssignPlans={() => pick('rates')}
            />
            {can('resellers.write') ? <Actions d={d} open={action} setOpen={setAction} /> : null}
          </div>
        </div>
        <ResellerProfileLine d={d} onEdit={canManage ? () => setAction('edit') : undefined} />
      </section>
      <Tabs value={tab} onValueChange={pick}>
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="children">Sub-resellers</TabsTrigger>
          {can('subscribers.read') ? <TabsTrigger value="customers">Customers</TabsTrigger> : null}
          {can('billing.read') ? <TabsTrigger value="wallet">Wallet</TabsTrigger> : null}
          <TabsTrigger value="rates">Prices</TabsTrigger>
          <TabsTrigger value="account">Account</TabsTrigger>
          {can('subscribers.read') ? <TabsTrigger value="move">Moving in</TabsTrigger> : null}
          {can('audit.view') ? <TabsTrigger value="history">History</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="overview">
          <ResellerOverview d={d} onTab={pick} showAccount={false} />
        </TabsContent>
        <TabsContent value="children">
          <Children id={id} />
        </TabsContent>
        <TabsContent value="customers">
          <Customers
            key={JSON.stringify(filter ?? {})}
            d={d}
            filter={filter}
            onClear={() => setFilter(undefined)}
          />
        </TabsContent>
        <TabsContent value="wallet">
          <ResellerWallet walletId={d.walletId} />
        </TabsContent>
        <TabsContent value="rates">
          <ResellerRates resellerId={id} />
        </TabsContent>
        <TabsContent value="account" className="space-y-5">
          <Details d={d} />
          {can('users.read') ? <ResellerLogins resellerId={id} /> : null}
          {can('nas.write') ? <RouterEnroll resellerId={id} /> : null}
          <ResellerPermissions d={d} canManage={can('resellers.write')} />
          <ResellerBranding resellerId={id} />
        </TabsContent>
        {can('subscribers.read') ? (
          <TabsContent value="move" className="space-y-5">
            <PasswordLearningCard resellerId={id} />
            <MoveReadyCard resellerId={id} />
            <CheckListCard resellerId={id} />
          </TabsContent>
        ) : null}
        <TabsContent value="history">
          <History id={id} />
        </TabsContent>
      </Tabs>
    </>
  );
}

function Actions({ d, open, setOpen }: { d: ResellerDetail; open: Action; setOpen: (a: Action) => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMe();
  const staff = me.data?.user.type !== 'reseller';
  const self = me.data?.user.resellerId === d.id;
  const [reason, setReason] = useState('');
  const [target, setTarget] = useState<ResellerRef | null>(null);
  const [toTop, setToTop] = useState(false);
  const path = { params: { path: { id: d.id } } };
  const done = (msg: string) => (next?: ResellerDetail) => {
    if (next) qc.setQueryData(['reseller', d.id], next);
    void qc.invalidateQueries({ queryKey: ['resellers'] });
    void qc.invalidateQueries({ queryKey: ['reseller'] });
    setOpen(null);
    toast.success(msg);
  };

  const edit = useMutation({
    meta: { silent: true },
    mutationFn: (body: Record<string, unknown>) =>
      unwrap(api.PATCH('/api/v1/resellers/{id}', { ...path, body: body as never })),
    onSuccess: (n) => done('Saved.')(n),
  });
  const add = useMutation({
    meta: { silent: true },
    mutationFn: (body: Record<string, unknown>) =>
      unwrap(api.POST('/api/v1/resellers', { body: { ...body, parentId: d.id } as never })),
    onSuccess: (n) => {
      done(createdMessage(n))();
      router.push(`/admin/resellers/${n.id}${n.owner ? '?tab=account' : ''}`);
    },
  });
  const suspend = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/resellers/{id}/suspend', {
          ...path,
          body: reason.trim() ? { reason: reason.trim() } : {},
        }),
      ),
    onSuccess: (n) => done('Suspended. Its branch cannot sign in or recharge; customers stay online.')(n),
  });
  const activate = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/resellers/{id}/activate', path)),
    onSuccess: (n) => done('Active again.')(n),
  });
  const move = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/resellers/{id}/move', { ...path, body: { parentId: toTop ? null : target!.id } }),
      ),
    onSuccess: (n) => done('Moved with everything below it.')(n),
  });
  const setImport = useMutation({
    mutationFn: (on: boolean) =>
      unwrap(api.PATCH('/api/v1/resellers/{id}', { ...path, body: { importEnabled: on } })),
    onSuccess: (n) =>
      done(n.importEnabled ? 'Bulk import is on for this reseller.' : 'Bulk import is off.')(n),
  });
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/api/v1/resellers/{id}', path)),
    onSuccess: () => {
      done('Deleted.')();
      router.replace(d.parentId ? `/admin/resellers/${d.parentId}` : '/admin/resellers');
    },
  });

  if (self) return null;
  const empty = !d.counts.subResellers && !d.counts.directCustomers;
  const open_ = d.status === 'active' && !d.blockedBy;
  return (
    <>
      {!self ? (
        <Button
          onClick={() => {
            enterViewAs({ id: d.id, code: d.code, name: d.name });
            qc.clear();
            router.push('/admin');
          }}
        >
          <LogIn /> Open panel
        </Button>
      ) : null}
      <Button variant="outline" onClick={() => setOpen('edit')}>
        <Pencil /> Edit
      </Button>
      {open_ && d.canCreateSubResellers ? (
        <Button variant="outline" onClick={() => setOpen('add')}>
          <Plus /> Sub-reseller
        </Button>
      ) : null}
      {open_ ? (
        <Button variant="outline" asChild>
          <Link href={`/admin/subscribers/new?reseller=${d.id}`}>
            <UserPlus /> Customer
          </Link>
        </Button>
      ) : null}
      <Menu>
        <MenuTrigger asChild>
          <Button variant="outline" size="icon" aria-label="More actions">
            <MoreHorizontal />
          </Button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem onSelect={() => setOpen('move')}>
            <MoveRight /> Move
          </MenuItem>
          {d.status === 'active' ? (
            <MenuItem onSelect={() => setOpen('suspend')}>
              <Ban /> Suspend
            </MenuItem>
          ) : (
            <MenuItem onSelect={() => setOpen('activate')}>
              <PlayCircle /> Activate
            </MenuItem>
          )}
          {staff && d.level === 1 ? (
            d.importEnabled ? (
              <MenuItem onSelect={() => setImport.mutate(false)}>
                <FileUp /> Stop bulk import
              </MenuItem>
            ) : (
              <MenuItem onSelect={() => setOpen('import')}>
                <FileUp /> Allow bulk import
              </MenuItem>
            )
          ) : null}
          <MenuSeparator />
          <MenuItem destructive disabled={!empty} onSelect={() => setOpen('delete')}>
            <Trash2 /> Delete{empty ? '' : ' (empty it first)'}
          </MenuItem>
        </MenuContent>
      </Menu>

      <Dialog open={open === 'edit' || open === 'add'} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent wide title={open === 'add' ? `Add a sub-reseller under ${d.name}` : `Edit ${d.name}`}>
          {open === 'edit' ? (
            <ResellerForm
              reseller={d}
              staff={staff}
              submitting={edit.isPending}
              onSubmit={(b) => edit.mutateAsync(b)}
              onCancel={() => setOpen(null)}
            />
          ) : open === 'add' ? (
            <ResellerForm
              staff={staff}
              grantable={d.permissions as Permission[]}
              submitting={add.isPending}
              onSubmit={(b) => add.mutateAsync(b)}
              onCancel={() => setOpen(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={open === 'suspend'}
        onOpenChange={(o) => setOpen(o ? 'suspend' : null)}
        title={`Suspend ${d.name}?`}
        description="It and every reseller below it cannot sign in or recharge until activated. Customers stay online."
        confirmLabel="Suspend"
        destructive
        loading={suspend.isPending}
        onConfirm={() => suspend.mutate()}
      >
        <Field label="Reason (optional)" htmlFor="r-reason">
          <Input id="r-reason" maxLength={60} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={open === 'activate'}
        onOpenChange={(o) => setOpen(o ? 'activate' : null)}
        title={`Activate ${d.name}?`}
        confirmLabel="Activate"
        loading={activate.isPending}
        onConfirm={() => activate.mutate()}
      />
      <ConfirmDialog
        open={open === 'import'}
        onOpenChange={(o) => setOpen(o ? 'import' : null)}
        title={`Allow ${d.name} to bulk import customers?`}
        description="Its users with customer access get Import in their panel and can upload an Excel file of customers. Imported customers become its customers with the plan and expiry in the file, and nothing is charged to its wallet. Use it to move an existing customer base in, then switch it off."
        confirmLabel="Allow bulk import"
        loading={setImport.isPending}
        onConfirm={() => setImport.mutate(true)}
      />
      <ConfirmDialog
        open={open === 'delete'}
        onOpenChange={(o) => setOpen(o ? 'delete' : null)}
        title={`Delete ${d.name}?`}
        description="Its sign-ins are disabled. History is kept."
        confirmLabel="Delete"
        destructive
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
      <Dialog open={open === 'move'} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent
          title={`Move ${d.name}`}
          description={`Moves it with its ${fmtNum(d.counts.subResellers)} sub-reseller(s) and ${fmtNum(d.counts.totalCustomers)} customer(s).`}
        >
          <div className="space-y-3">
            <Field label="New parent" htmlFor="r-move">
              {toTop ? (
                <p className="text-sm text-muted-foreground">Directly under the ISP</p>
              ) : (
                <ResellerPicker
                  id="r-move"
                  value={target}
                  onChange={setTarget}
                  exclude={d.id}
                  noneLabel="Choose"
                />
              )}
            </Field>
            {staff ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={toTop} onChange={(e) => setToTop(e.target.checked)} /> Move to the top
                level
              </label>
            ) : null}
          </div>
          <div className={dialogActions}>
            <Button variant="outline" onClick={() => setOpen(null)}>
              Cancel
            </Button>
            <Button loading={move.isPending} disabled={!toTop && !target} onClick={() => move.mutate()}>
              Move
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Children({ id }: { id: string }) {
  const router = useRouter();
  const q = useInfiniteQuery({
    queryKey: ['resellers', { parent: id, q: '' }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/resellers', {
          params: { query: { parentId: id, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <DataTable
      caption="Sub-resellers"
      loading={q.isLoading}
      rows={q.data?.pages.flatMap((p) => p.items)}
      rowKey={(r) => r.id}
      onRowClick={(r) => router.push(`/admin/resellers/${r.id}`)}
      hasMore={q.hasNextPage}
      loadingMore={q.isFetchingNextPage}
      onLoadMore={() => void q.fetchNextPage()}
      empty="No sub-resellers."
      columns={[
        {
          key: 'name',
          header: 'Reseller',
          cell: (r) => (
            <div>
              <span className="font-medium">{r.name}</span>
              <div className="text-xs text-muted-foreground">{r.code}</div>
            </div>
          ),
        },
        { key: 'owner', header: 'Owner', cell: (r) => r.ownerName, hideOnMobile: true },
        { key: 'subs', header: 'Sub-resellers', cell: (r) => fmtNum(r.counts.subResellers) },
        { key: 'customers', header: 'Customers', cell: (r) => fmtNum(r.counts.totalCustomers) },
        { key: 'status', header: 'Status', cell: (r) => <ResellerState r={r} /> },
      ]}
    />
  );
}

const FILTER_LABEL = (f: CustomerFilter) =>
  f.expiry === '7d' ? 'Expiring in 7 days' : f.status ? f.status[0]!.toUpperCase() + f.status.slice(1) : '';

function Customers({
  d,
  filter,
  onClear,
}: {
  d: ResellerDetail;
  /** Picked from a count on the overview; those counts cover the whole branch. */
  filter?: CustomerFilter | undefined;
  onClear: () => void;
}) {
  const router = useRouter();
  const [branch, setBranch] = useState(!!filter || (!d.counts.directCustomers && !!d.counts.subResellers));
  const q = useInfiniteQuery({
    queryKey: ['subscribers', { reseller: d.id, branch, ...filter }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/subscribers', {
          params: {
            query: {
              limit: 50,
              ...(branch ? { under: d.id } : { resellerId: d.id }),
              ...(filter?.status ? { status: filter.status } : {}),
              ...(filter?.expiry ? { expiry: filter.expiry } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
    placeholderData: (prev) => prev,
  });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {filter && FILTER_LABEL(filter) ? (
          <span className="inline-flex h-8 items-center gap-1 rounded-full bg-accent pr-1 pl-3 text-[13px] font-semibold text-accent-foreground">
            {FILTER_LABEL(filter)}
            <button
              type="button"
              onClick={onClear}
              aria-label={`Clear filter: ${FILTER_LABEL(filter)}`}
              className="grid size-6 place-items-center rounded-full hover:bg-accent-border"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </span>
        ) : null}
        {d.counts.subResellers ? (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Checkbox checked={branch} onChange={(e) => setBranch(e.target.checked)} /> Include customers of
            sub-resellers
          </label>
        ) : null}
      </div>
      {q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <DataTable
          caption="Customers"
          loading={q.isLoading}
          rows={q.data?.pages.flatMap((p) => p.items)}
          rowKey={(s) => s.id}
          onRowClick={(s) => router.push(`/admin/subscribers/${s.id}`)}
          hasMore={q.hasNextPage}
          loadingMore={q.isFetchingNextPage}
          onLoadMore={() => void q.fetchNextPage()}
          empty="No customers."
          columns={[
            {
              key: 'name',
              header: 'Subscriber',
              cell: (s) => (
                <div>
                  <span className="font-medium">{s.name}</span>
                  <div className="text-xs text-muted-foreground">#{s.customerNo}</div>
                </div>
              ),
            },
            {
              key: 'username',
              header: 'Username',
              cell: (s) => <span className="font-mono text-xs">{s.username}</span>,
            },
            ...(branch
              ? [{ key: 'reseller', header: 'Reseller', cell: (s: Subscriber) => s.reseller?.name ?? '—' }]
              : []),
            { key: 'state', header: 'Status', cell: (s) => <SubscriberState s={s} /> },
            { key: 'expires', header: 'Expires', cell: (s) => fmtDate(s.expiresAt) },
          ]}
        />
      )}
    </div>
  );
}

function Details({ d }: { d: ResellerDetail }) {
  const a = d.address;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Details</CardTitle>
      </CardHeader>
      <CardContent>
        <KeyValue
          items={[
            ['Owner', d.ownerName],
            [
              'Mobile',
              d.phone ? (
                <a href={`tel:${d.phone}`} className="text-primary hover:underline">
                  {d.phone}
                </a>
              ) : null,
            ],
            ['Email', d.email],
            ['GSTIN', d.gstin],
            [
              'Address',
              a ? [a.line1, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ') : null,
            ],
            [
              'Credit limit',
              d.creditLimitPaise ? fmtRupees(d.creditLimitPaise) : 'None (wallet cannot go below zero)',
            ],
            ['Sub-resellers', d.canCreateSubResellers ? 'May add its own' : <Badge>Not allowed</Badge>],
            ['Suspended because', d.status === 'suspended' ? (d.suspendReason ?? '—') : null],
            ['Updated', fmtDateTime(d.updatedAt)],
          ]}
        />
      </CardContent>
    </Card>
  );
}

function History({ id }: { id: string }) {
  const q = useInfiniteQuery({
    queryKey: ['audit', { entityId: id }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/api/v1/audit', {
          params: {
            query: {
              entityType: 'reseller',
              entityId: id,
              limit: 50,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <DataTable
      caption="Change history"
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
          cell: (r) => <AuditChanges before={r.before} after={r.after} />,
        },
      ]}
    />
  );
}
