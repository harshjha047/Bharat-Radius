'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Eye,
  KeyRound,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  ScanSearch,
  ScrollText,
  Search,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { RadiusTarget, useRadiusTarget } from '@/components/radius-target';
import { RouterEnroll } from '@/components/router-enroll';
import { RouterForm } from '@/components/router-form';
import { RouterOnboard } from '@/components/router-onboard';
import { RemoveFromRouter, SetupBadge, SetupInstall } from '@/components/router-setup';
import { StaticIpReport } from '@/components/static-ip-report';
import { UplinkDetect } from '@/components/uplink-detect';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/dropdown';
import { ConfirmDialog, ErrorState, PageHeader, SecretBox } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { SegmentedList, SegmentedTrigger, Tabs } from '@/components/ui/tabs';
import { useDebounced } from '@/hooks/use-debounced';
import { api, unwrap } from '@/lib/api';
import { useAdvancedAddressing, useCan, useMe } from '@/lib/auth';
import type { Nas } from '@/lib/queries';
import { relTime } from '@/lib/utils';

type Confirm = { kind: 'rotate' | 'delete' | 'disable'; nas: Nas } | null;
type Setup = { nas: Nas; reason: 'new' | 'rotated' | 'repair' } | null;

const API_PROBLEM: Record<string, string> = {
  offline: 'no answer (firewall or address)',
  portClosed: 'API service off or another port',
  refused: 'this server is not in the API allow-list',
  tls: 'api-ssl without a certificate',
  login: 'login refused',
  timeout: 'router too slow to answer',
  closed: 'connection dropped',
};

export default function RoutersPage() {
  return (
    <Suspense>
      <Routers />
    </Suspense>
  );
}

function Routers() {
  const can = useCan();
  const advanced = useAdvancedAddressing();
  const qc = useQueryClient();
  const router = useRouter();
  const write = can('nas.write');
  const meUser = useMe().data?.user;
  const reseller = meUser?.type === 'reseller';
  const selfReseller = meUser?.type === 'reseller' ? meUser.resellerId : null;
  const logs = (n: Nas) => router.push(`/admin/radius-log?nas=${encodeURIComponent(n.ip)}`);
  const [editing, setEditing] = useState<Nas | 'new' | null>(null);
  /** One-click add (MikroTik): the default way to add a router. */
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ nas: Nas; value: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [setup, setSetup] = useState<Setup>(null);
  const [removing, setRemoving] = useState<Nas | null>(null);
  const [detecting, setDetecting] = useState(false);
  // ?detect=1: the Live network speed card links here to open "Detect uplink ports".
  const fromCard = useSearchParams().has('detect');
  const detectOpen = (detecting || fromCard) && write;
  const closeDetect = () => {
    setDetecting(false);
    if (fromCard) router.replace('/admin/routers');
  };
  const [filter, setFilter] = useState<'all' | 'setup'>('all');
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 300);

  const mounted = useRef(0);
  useEffect(() => {
    mounted.current = Date.now();
  }, []);
  const list = useQuery({
    queryKey: ['nas', 'all', filter, dq],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/nas', {
          params: {
            query: {
              limit: 200,
              ...(filter === 'setup' ? { needsSetup: 'true' as const } : {}),
              ...(dq ? { q: dq } : {}),
            },
          },
        }),
      ),
    placeholderData: (prev) => prev,
    // "Syncing" until the worker has written it to RADIUS (~1 s). A running setup attempt is checked every 15 s for
    // at most 20 minutes after the page opened (the setup dialog follows its own attempt closely) (F6).
    refetchInterval: (q) =>
      q.state.data?.items.some((n) => n.status === 'active' && n.radiusId == null)
        ? 2000
        : q.state.data?.items.some((n) => n.setupState === 'pending') &&
            Date.now() - mounted.current < 20 * 60_000
          ? 15_000
          : false,
  });
  // Online per router, from the summary every Sessions view shares (resellers: only their customers).
  const summary = useQuery({
    queryKey: ['sessions', 'summary'],
    queryFn: () => unwrap(api.GET('/api/v1/sessions/summary')),
    enabled: can('sessions.read'),
    refetchInterval: 30_000,
  });
  const onlineByIp = useMemo(
    () => new Map(summary.data?.byNas.map((x) => [x.nasIp, x.online]) ?? []),
    [summary.data],
  );
  const target = useRadiusTarget();
  const refresh = () => qc.invalidateQueries({ queryKey: ['nas'] });
  const path = (n: Nas) => ({ params: { path: { id: n.id } } });

  const save = useMutation({
    meta: { silent: true },
    mutationFn: (body: Record<string, unknown>) =>
      editing === 'new'
        ? unwrap(api.POST('/api/v1/nas', { body: body as never }))
        : unwrap(api.PATCH('/api/v1/nas/{id}', { ...path(editing as Nas), body: body as never })),
    onSuccess: (n) => {
      void refresh();
      const created = editing === 'new';
      setEditing(null);
      if (created) setSetup({ nas: n, reason: 'new' });
      else toast.success('Saved. Our Radius server picks it up within 30 seconds.');
    },
  });
  const patch = useMutation({
    mutationFn: ({ n, body }: { n: Nas; body: { status?: 'active' | 'disabled'; rotateSecret?: true } }) =>
      unwrap(api.PATCH('/api/v1/nas/{id}', { ...path(n), body })),
    onSuccess: (n) => {
      void refresh();
      setConfirm(null);
      if (n.radiusSecret) setSetup({ nas: n, reason: 'rotated' });
      else
        toast.success(
          n.status === 'disabled' ? 'Disabled. Radius stops answering it within 30 s.' : 'Enabled.',
        );
    },
  });
  const remove = useMutation({
    mutationFn: (n: Nas) => unwrap(api.DELETE('/api/v1/nas/{id}', path(n))),
    onSuccess: () => {
      void refresh();
      setConfirm(null);
      toast.success('Router deleted. Its IP can be used again.');
    },
  });
  const reveal = useMutation({
    mutationFn: (n: Nas) => unwrap(api.GET('/api/v1/nas/{id}/secret', path(n))).then((r) => ({ n, r })),
    onSuccess: ({ n, r }) => setSecret({ nas: n, value: r.radiusSecret }),
  });

  return (
    <>
      <PageHeader
        title="Routers"
        description={
          reseller
            ? 'Routers you added, and the ISP routers your customers connect through. Add your own MikroTik here.'
            : 'MikroTik routers that send logins to Radius. A router must be here before its customers can connect.'
        }
        actions={
          write || can('subscribers.read') ? (
            <>
              {can('subscribers.read') && advanced ? <StaticIpReport /> : null}
              {write ? (
                <>
                  <Button variant="outline" onClick={() => setDetecting(true)}>
                    <ScanSearch /> Detect uplink ports
                  </Button>
                  <Button onClick={() => setAdding(true)}>
                    <Plus /> Add router
                  </Button>
                </>
              ) : null}
            </>
          ) : null
        }
      />
      <div className="mb-4 space-y-3">
        <RadiusTarget />
        {selfReseller && can('nas.write') ? <RouterEnroll resellerId={selfReseller} /> : null}
        {target.data?.egress.listed === false ? (
          <p className="flex items-start gap-2 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-sm text-warning-text">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              This server now connects out from <code>{target.data.egress.ip}</code>, which is not in
              ROUTER_API_SOURCE_IPS ({target.data.apiSourceIps.join(', ') || 'empty'}). Routers set up with
              the old list refuse live graphs: update the setting, then run the setup again on each router.
            </span>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Tabs value={filter} onValueChange={(v) => setFilter(v as 'all' | 'setup')}>
            <SegmentedList aria-label="Show routers">
              <SegmentedTrigger value="all">All</SegmentedTrigger>
              <SegmentedTrigger value="setup">Needs setup</SegmentedTrigger>
            </SegmentedList>
          </Tabs>
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              aria-label="Search routers"
              placeholder="Name, IP or POP (starts with)"
              className="pl-9"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        </div>
      </div>
      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <DataTable
          caption="Routers"
          loading={list.isLoading}
          rows={list.data?.items}
          rowKey={(n) => n.id}
          onRowClick={(n) => router.push(`/admin/routers/${n.id}`)}
          empty={
            filter === 'setup'
              ? 'Every router has been set up from the panel.'
              : reseller
                ? 'No routers yet. Add your own, or they appear once your customers connect.'
                : 'No routers yet.'
          }
          columns={[
            {
              key: 'name',
              header: 'Router',
              cell: (n) => (
                <span className="flex items-center gap-2">
                  {n.name}
                  {n.apiEnabled ? (
                    n.apiHealth && !n.apiHealth.ok ? (
                      <Activity
                        className="size-3.5 text-danger-text"
                        aria-label={`Live graphs failing: ${API_PROBLEM[n.apiHealth.kind ?? ''] ?? 'router API error'}`}
                      >
                        <title>{`Live graphs failing: ${API_PROBLEM[n.apiHealth.kind ?? ''] ?? 'router API error'}`}</title>
                      </Activity>
                    ) : (
                      <Activity className="size-3.5 text-primary" aria-label="Live graphs on" />
                    )
                  ) : null}
                </span>
              ),
            },
            { key: 'ip', header: 'IP', cell: (n) => <span className="font-mono text-xs">{n.ip}</span> },
            {
              key: 'coa',
              header: 'CoA port',
              cell: (n) => <span className="font-mono text-xs">{n.coaPort ?? '—'}</span>,
              hideOnMobile: true,
            },
            { key: 'pop', header: 'POP', cell: (n) => n.location.popName ?? '—', hideOnMobile: true },
            ...(can('sessions.read')
              ? [
                  {
                    key: 'online',
                    header: 'Online',
                    cell: (n: Nas) =>
                      summary.data ? (
                        <Link
                          href={`/admin/sessions?nas=${encodeURIComponent(n.ip)}`}
                          className="tabular-nums underline-offset-2 hover:underline"
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`${onlineByIp.get(n.ip) ?? 0} online on ${n.name}`}
                        >
                          {onlineByIp.get(n.ip) ?? 0}
                        </Link>
                      ) : (
                        <Skeleton className="h-4 w-6" />
                      ),
                  },
                ]
              : []),
            {
              key: 'owner',
              header: reseller ? 'Access' : 'Owner',
              hideOnMobile: true,
              cell: (n) =>
                reseller ? (
                  n.canManage ? (
                    <Badge tone="success">Yours</Badge>
                  ) : (
                    <Badge title="Your customers connect through this ISP router">ISP · your customers</Badge>
                  )
                ) : n.owner ? (
                  <span className="text-[13px]">
                    {n.owner.name}{' '}
                    <span className="font-mono text-xs text-muted-foreground">{n.owner.code}</span>
                  </span>
                ) : (
                  <span className="text-muted-foreground">ISP</span>
                ),
            },
            {
              key: 'ros',
              header: 'RouterOS',
              cell: (n) =>
                n.routerOsBuild
                  ? n.routerOsBuild.replace(/\s*\(.*\)$/, '')
                  : n.routerOsVersion
                    ? `v${n.routerOsVersion}`
                    : '—',
              hideOnMobile: true,
            },
            {
              key: 'status',
              header: 'Status',
              cell: (n) => <SetupBadge n={n} />,
            },
            { key: 'seen', header: 'Last heard', cell: (n) => relTime(n.lastSeenAt) },
            {
              key: 'actions',
              header: '',
              className: 'text-right',
              cell: (n: Nas) => (
                // Menu items render in a portal; their clicks still bubble to the row through React.
                <div onClick={(e) => e.stopPropagation()}>
                  <Menu>
                    <MenuTrigger asChild>
                      <Button variant="ghost" size="icon" aria-label={`Actions for ${n.name}`}>
                        <MoreHorizontal />
                      </Button>
                    </MenuTrigger>
                    <MenuContent>
                      <MenuItem onSelect={() => logs(n)}>
                        <ScrollText /> View logs
                      </MenuItem>
                      {write && n.canManage ? (
                        <>
                          <MenuSeparator />
                          <MenuItem onSelect={() => setSetup({ nas: n, reason: 'repair' })}>
                            <SquareTerminal />{' '}
                            {n.setupState === 'done' ? 'Run setup again' : 'Set up on router'}
                          </MenuItem>
                          <MenuItem onSelect={() => setEditing(n)}>
                            <Pencil /> Edit
                          </MenuItem>
                          <MenuItem onSelect={() => reveal.mutate(n)}>
                            <Eye /> Show Radius secret
                          </MenuItem>
                          <MenuItem onSelect={() => setRemoving(n)}>
                            <Unplug /> Remove from router
                          </MenuItem>
                          <MenuItem onSelect={() => setConfirm({ kind: 'rotate', nas: n })}>
                            <KeyRound /> New secret
                          </MenuItem>
                          {n.status === 'active' ? (
                            <MenuItem onSelect={() => setConfirm({ kind: 'disable', nas: n })}>
                              <Pause /> Disable
                            </MenuItem>
                          ) : (
                            <MenuItem onSelect={() => patch.mutate({ n, body: { status: 'active' } })}>
                              <Play /> Enable
                            </MenuItem>
                          )}
                          <MenuSeparator />
                          <MenuItem destructive onSelect={() => setConfirm({ kind: 'delete', nas: n })}>
                            <Trash2 /> Delete
                          </MenuItem>
                        </>
                      ) : null}
                    </MenuContent>
                  </Menu>
                </div>
              ),
            },
          ]}
        />
      )}

      <Dialog
        open={adding}
        onOpenChange={(o) => {
          if (o) return;
          setAdding(false);
          void qc.invalidateQueries({ queryKey: ['nas'] });
        }}
      >
        <DialogContent wide title="Add a MikroTik router">
          {adding ? (
            <RouterOnboard
              onOpen={(id) => router.push(`/admin/routers/${id}`)}
              onClassic={() => {
                setAdding(false);
                setEditing('new');
              }}
              onCancel={() => setAdding(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent
          wide
          title={editing === 'new' ? 'Add router' : `Edit ${(editing as Nas | null)?.name ?? ''}`}
        >
          {editing !== null ? (
            <>
              <div className="mb-4">
                <RadiusTarget />
              </div>
              <RouterForm
                key={editing === 'new' ? 'new' : editing.id}
                nas={editing === 'new' ? undefined : editing}
                submitting={save.isPending}
                onSubmit={(b) => save.mutateAsync(b)}
                onCancel={() => setEditing(null)}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={!!setup} onOpenChange={(o) => !o && setSetup(null)}>
        <DialogContent
          wide
          title={
            setup?.reason === 'new'
              ? `${setup.nas.name} added. Set it up on the router`
              : `Set up ${setup?.nas.name ?? ''} on the router`
          }
        >
          {setup ? <SetupInstall key={setup.nas.id} id={setup.nas.id} reason={setup.reason} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={detectOpen} onOpenChange={(o) => (o ? setDetecting(true) : closeDetect())}>
        <DialogContent
          wide
          title="Detect uplink ports"
          description="Watch each router's uplink in the Live network speed chart."
        >
          {detectOpen ? <UplinkDetect onClose={closeDetect} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent wide title={`Remove the setup from ${removing?.name ?? ''}`}>
          {removing ? <RemoveFromRouter id={removing.id} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={!!secret} onOpenChange={(o) => !o && setSecret(null)}>
        <DialogContent title="Radius secret" description="This view is recorded in the audit log.">
          {secret ? (
            <div className="space-y-4 text-sm">
              <SecretBox label={`Secret for ${secret.nas.name}`} value={secret.value} />
              <p className="text-muted-foreground">
                Only needed for a router set up by hand. <strong>Set up on router</strong> fills it in for
                you.
              </p>
              <Button className="w-full" onClick={() => setSecret(null)}>
                Done
              </Button>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirm?.kind === 'rotate'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="Generate a new secret?"
        description="Logins from this router fail until it has the new secret. You get a one-line setup to run on it next."
        confirmLabel="New secret"
        destructive
        loading={patch.isPending}
        onConfirm={() => confirm && patch.mutate({ n: confirm.nas, body: { rotateSecret: true } })}
      />
      <ConfirmDialog
        open={confirm?.kind === 'disable'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`Disable ${confirm?.nas.name ?? ''}?`}
        description="Radius stops answering this router within 30 seconds. New logins through it fail."
        confirmLabel="Disable"
        destructive
        loading={patch.isPending}
        onConfirm={() => confirm && patch.mutate({ n: confirm.nas, body: { status: 'disabled' } })}
      />
      <ConfirmDialog
        open={confirm?.kind === 'delete'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`Delete ${confirm?.nas.name ?? ''}?`}
        description="Radius stops answering this router within 30 seconds. Session history stays."
        confirmLabel="Delete"
        destructive
        loading={remove.isPending}
        onConfirm={() => confirm && remove.mutate(confirm.nas)}
      />
    </>
  );
}
