'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal, Plus, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/dropdown';
import { Checkbox, Input, Select, Textarea } from '@/components/ui/input';
import { ConfirmDialog, CopyButton, ErrorState, Field } from '@/components/ui/misc';
import { api, errorText, unwrap } from '@/lib/api';
import { useAdvancedAddressing, useCan } from '@/lib/auth';
import { isPrivate, subnet } from '@/lib/ipv4';
import { toast } from '@/lib/toast';
import { fmtNum, relTime } from '@/lib/utils';

type List = Awaited<ReturnType<typeof fetchPools>>;
type Pool = List['items'][number];

const fetchPools = (id: string) => unwrap(api.GET('/api/v1/nas/{id}/pools', { params: { path: { id } } }));

const SYNC: Record<
  NonNullable<Pool['sync']>['state'],
  { tone: 'success' | 'warning' | 'danger'; label: string }
> = {
  synced: { tone: 'success', label: 'Live' },
  manual: { tone: 'warning', label: 'Paste on router' },
  failed: { tone: 'danger', label: 'Not on router' },
};

/** A router's IP pools (H8 "Add IP Pool"): addresses worked out as you type, pushed to the MikroTik when allowed. */
export function IpPools({ nasId, mikrotik }: { nasId: string; mikrotik: boolean }) {
  const can = useCan();
  const qc = useQueryClient();
  const key = ['nas', nasId, 'pools'];
  const q = useQuery({ queryKey: key, queryFn: () => fetchPools(nasId), refetchInterval: 60_000 });
  const [editing, setEditing] = useState<Pool | 'new' | null>(null);
  const [removing, setRemoving] = useState<Pool | null>(null);
  const [script, setScript] = useState<string | null>(null);
  /** The commands window was opened by a save. */
  const [saved, setSaved] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: key });
  const sync = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/nas/{id}/pools/sync', { params: { path: { id: nasId } } })),
    onSuccess: (d) => {
      qc.setQueryData(key, d);
      void qc.invalidateQueries({ queryKey: [...key, 'check'] });
      const bad = d.items.filter(
        (p) => p.status === 'active' && p.use !== 'fixed' && p.sync?.state !== 'synced',
      );
      if (bad.length) {
        // Commands not pasted yet is no failure.
        const show = bad.some((p) => p.sync?.state === 'failed') ? toast.error : toast.warning;
        show(`Not on the router yet: ${bad.map((p) => p.name).join(', ')}`);
        return;
      }
      setScript(null);
      toast.success('All active pools are on the router');
    },
  });
  const remove = useMutation({
    mutationFn: (p: Pool) => unwrap(api.DELETE('/api/v1/ip-pools/{id}', { params: { path: { id: p.id } } })),
    onSuccess: () => {
      setRemoving(null);
      refresh();
      toast.success('Pool deleted');
    },
  });
  const reconnect = useMutation({
    mutationFn: () =>
      unwrap(api.POST('/api/v1/nas/{id}/pools/reconnect', { params: { path: { id: nasId } } })),
    onSuccess: () => {
      setReconnecting(false);
      toast.success('Users on address-type plans are being reconnected');
    },
  });
  const showScript = useMutation({
    mutationFn: () =>
      unwrap(
        api.GET('/api/v1/nas/{id}/pools/script', { params: { path: { id: nasId } }, parseAs: 'text' }),
      ) as Promise<unknown> as Promise<string>,
    onSuccess: setScript,
  });
  const write = can('nas.write');
  const advanced = useAdvancedAddressing();
  // Read-only: the router's own pools, and warnings (logins are never blocked).
  const check = useQuery({
    queryKey: ['nas', nasId, 'pools', 'check'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/pools/check', { params: { path: { id: nasId } } })),
    refetchInterval: 300_000,
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const d = q.data;
  const c = check.data;
  const warnings = [
    ...(c && !c.checked && c.problem !== d?.pushProblem
      ? [`Pools not checked on the router: ${c.problem ?? 'no answer'}.`]
      : []),
    ...(c?.missing.length
      ? [
          `Not on the router: ${c.missing.map((m) => `${m.name} (${m.usedBy.join(', ')})`).join('; ')}. Customers whose plan names it get no address here until it is created.`,
        ]
      : []),
    ...(c?.noNat.length
      ? [
          `No NAT rule on the router covers ${c.noNat.join(', ')}: customers on it reach the internet only if another device does the NAT.`,
        ]
      : []),
  ];
  const others = c?.onRouter.filter((p) => !(p.panel && d?.items.some((x) => x.name === p.name))) ?? [];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-sm text-muted-foreground">
          {d?.canPush
            ? 'Saved pools are created on the router. Customers get one only after the panel has read it back there.'
            : (d?.pushProblem ?? 'Loading…')}
        </p>
        {write && d?.items.length ? (
          <>
            <Button
              variant="outline"
              onClick={() => {
                setSaved(false);
                showScript.mutate();
              }}
              disabled={showScript.isPending}
            >
              Router commands
            </Button>
            <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending}>
              <RefreshCw /> Check the router
            </Button>
            {advanced ? (
              <Button variant="outline" onClick={() => setReconnecting(true)}>
                Reconnect
              </Button>
            ) : null}
          </>
        ) : null}
        {write ? (
          <Button onClick={() => setEditing('new')}>
            <Plus /> Add IP pool
          </Button>
        ) : null}
      </div>
      {warnings.length ? (
        <ul className="space-y-1 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-sm text-warning-text">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      <DataTable
        caption="IP pools"
        loading={q.isLoading}
        rows={d?.items}
        rowKey={(p) => p.id}
        empty="No IP pools yet. Add the pools this router hands out, then pick them in plans."
        columns={[
          {
            key: 'name',
            header: 'Pool',
            cell: (p) => (
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{p.name}</span>
                <Badge tone={p.tag === 'public' ? 'info' : 'neutral'}>
                  {p.tag === 'public' ? 'Public' : 'Private'}
                </Badge>
                {p.default ? <Badge tone="success">Default</Badge> : null}
                {p.use === 'fixed' ? <Badge tone="info">Fixed</Badge> : null}
                {p.status === 'inactive' ? <Badge tone="neutral">Inactive</Badge> : null}
                {!p.provisioning ? <Badge tone="neutral">Not offered</Badge> : null}
              </span>
            ),
          },
          { key: 'cidr', header: 'Subnet', cell: (p) => <span className="font-mono text-sm">{p.cidr}</span> },
          {
            key: 'range',
            header: 'Hosts',
            hideOnMobile: true,
            cell: (p) => (
              <span className="font-mono text-xs">
                {p.first} – {p.last}
              </span>
            ),
          },
          {
            key: 'use',
            header: 'In use',
            cell: (p) => (
              <span
                className={
                  advanced && p.inUse !== null && p.total > 0 && p.inUse / p.total >= 0.9
                    ? 'tabular-nums font-medium text-warning-text'
                    : 'tabular-nums'
                }
                title={
                  advanced && p.inUse !== null && p.total > 0 && p.inUse / p.total >= 0.9
                    ? '90% or more used'
                    : undefined
                }
              >
                {p.inUse === null ? '—' : fmtNum(p.inUse)} / {fmtNum(p.total)}
              </span>
            ),
          },
          {
            key: 'sync',
            header: 'Router',
            cell: (p) =>
              p.status === 'inactive' || p.use === 'fixed' ? (
                <span className="text-xs text-muted-foreground">—</span>
              ) : p.sync ? (
                <span title={relTime(p.sync.at)}>
                  <Badge tone={SYNC[p.sync.state].tone}>{SYNC[p.sync.state].label}</Badge>
                  {p.sync.message ? (
                    <span className="block max-w-80 whitespace-normal text-xs text-muted-foreground">
                      {p.sync.message}
                    </span>
                  ) : null}
                </span>
              ) : (
                <Badge tone="warning">Not pushed</Badge>
              ),
          },
          ...(write
            ? [
                {
                  key: 'menu',
                  header: '',
                  cell: (p: Pool) => (
                    <Menu>
                      <MenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`Actions for ${p.name}`}>
                          <MoreHorizontal />
                        </Button>
                      </MenuTrigger>
                      <MenuContent align="end">
                        <MenuItem onSelect={() => setEditing(p)}>Edit</MenuItem>
                        <MenuItem destructive onSelect={() => setRemoving(p)}>
                          Delete
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  ),
                },
              ]
            : []),
        ]}
      />
      {others.length ? (
        <DataTable
          caption="Other pools on the router (the panel never changes them)"
          rows={others}
          rowKey={(p) => p.name}
          columns={[
            { key: 'name', header: 'Also on the router', cell: (p) => p.name },
            {
              key: 'ranges',
              header: 'Addresses',
              cell: (p) => <span className="font-mono text-xs">{p.ranges}</span>,
            },
          ]}
        />
      ) : null}

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent
          wide
          title={editing === 'new' ? 'Add IP pool' : `Edit ${(editing as Pool | null)?.name ?? ''}`}
        >
          {editing !== null ? (
            <PoolForm
              key={editing === 'new' ? 'new' : editing.id}
              nasId={nasId}
              pool={editing === 'new' ? undefined : editing}
              onDone={(p) => {
                setEditing(null);
                refresh();
                const state = p.status === 'active' ? p.sync?.state : undefined;
                if (state === 'manual' && mikrotik) {
                  setSaved(true);
                  showScript.mutate();
                } else if (state === 'failed')
                  toast.error(p.sync?.message ?? 'Saved in the panel; not on the router yet');
                else toast.success(state === 'manual' ? `Saved. ${p.sync?.message ?? ''}` : 'Saved');
              }}
              onCancel={() => setEditing(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={script !== null} onOpenChange={(o) => !o && setScript(null)}>
        <DialogContent
          wide
          title="Router commands"
          description={
            saved
              ? 'Saved. Paste this on the router, then press Check the router.'
              : 'Paste into the router terminal (New Terminal in Winbox), then press Check the router.'
          }
        >
          <div className="relative">
            <pre className="max-h-80 overflow-auto rounded-xl border bg-subtle p-3 text-xs">{script}</pre>
            <div className="absolute right-2 top-2">
              <CopyButton value={script ?? ''} label="Copy commands" />
            </div>
          </div>
          <div className={dialogActions}>
            <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
              <RefreshCw /> Check the router
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Delete ${removing?.name ?? ''}?`}
        description="It is also removed from the router if the panel created it there. Plans that use it hand out no address on this router."
        confirmLabel="Delete"
        destructive
        loading={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />

      <ConfirmDialog
        open={reconnecting}
        onOpenChange={setReconnecting}
        title="Reconnect users on this router?"
        description="Users online through this router on a plan with an address type are disconnected; their routers dial again and get an address from this router’s current default pool. Use it after changing a default."
        confirmLabel="Reconnect"
        destructive
        loading={reconnect.isPending}
        onConfirm={() => reconnect.mutate()}
      />
    </div>
  );
}

function PoolForm({
  nasId,
  pool,
  onDone,
  onCancel,
}: {
  nasId: string;
  pool?: Pool;
  onDone: (p: Pool) => void;
  onCancel: () => void;
}) {
  const advanced = useAdvancedAddressing();
  const [v, setV] = useState({
    name: pool?.name ?? '',
    cidr: pool?.cidr ?? '',
    netmask: '',
    tag: (pool?.tag ?? '') as '' | 'private' | 'public',
    status: pool?.status ?? 'active',
    provisioning: pool?.provisioning ?? true,
    allIps: pool?.allIps ?? false,
    /** Untouched on a new pool: the first of its kind becomes the default. */
    default: pool?.default as boolean | undefined,
    use: pool?.use ?? 'dynamic',
    remark: pool?.remark ?? '',
  });
  const set = (p: Partial<typeof v>) => setV((x) => ({ ...x, ...p }));
  const hasPrefix = v.cidr.includes('/');
  const s = useMemo(
    () => subnet(v.cidr, hasPrefix ? undefined : v.netmask || undefined, v.allIps),
    [v.cidr, v.netmask, v.allIps, hasPrefix],
  );
  const tag = v.tag || (s ? (isPrivate(s.cidr) ? 'private' : 'public') : 'private');
  const save = useMutation({
    meta: { silent: true },
    mutationFn: () => {
      const body = {
        name: v.name.trim(),
        cidr: v.cidr.trim(),
        ...(!hasPrefix && v.netmask ? { netmask: v.netmask.trim() } : {}),
        tag,
        status: v.status,
        provisioning: v.provisioning,
        allIps: v.allIps,
        default: v.default,
        // Set once, when the pool is added.
        ...(pool ? {} : { use: v.use }),
        remark: v.remark.trim() || (pool ? null : undefined),
      };
      return pool
        ? unwrap(
            api.PATCH('/api/v1/ip-pools/{id}', { params: { path: { id: pool.id } }, body: body as never }),
          )
        : unwrap(
            api.POST('/api/v1/nas/{id}/pools', { params: { path: { id: nasId } }, body: body as never }),
          );
    },
    onSuccess: onDone,
  });
  const ro = (label: string, value: string | number | undefined) => (
    <Field label={label}>
      <Input readOnly tabIndex={-1} value={value ?? ''} className="bg-subtle font-mono" />
    </Field>
  );
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Name" htmlFor="p-name">
          <Input
            id="p-name"
            value={v.name}
            onChange={(e) => set({ name: e.target.value })}
            placeholder="e.g. pppoe-pool-1"
          />
        </Field>
        <Field
          label="Address block"
          htmlFor="p-cidr"
          {...(v.cidr && !s ? { error: 'IPv4 subnet /16 to /32' } : { hint: 'e.g. 100.64.0.0/22' })}
        >
          <Input
            id="p-cidr"
            inputMode="decimal"
            className="font-mono"
            value={v.cidr}
            onChange={(e) => set({ cidr: e.target.value.trim() })}
          />
        </Field>
        <Field label="Private or public" htmlFor="p-tag">
          <Select
            id="p-tag"
            value={tag}
            onChange={(e) => set({ tag: e.target.value as 'private' | 'public' })}
          >
            <option value="private">Private</option>
            <option value="public">Public</option>
          </Select>
        </Field>
      </div>
      <details className="rounded-2xl border p-4">
        <summary className="cursor-pointer text-sm font-medium">More</summary>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {advanced ? (
            <Field
              label="Use"
              htmlFor="p-use"
              hint="Fixed: public addresses given one per customer on a Public fixed plan; not created on the router."
            >
              <Select
                id="p-use"
                value={v.use}
                disabled={!!pool}
                onChange={(e) => set({ use: e.target.value as 'dynamic' | 'fixed', default: undefined })}
              >
                <option value="dynamic">Dynamic (router hands out)</option>
                <option value="fixed">Fixed (one per customer)</option>
              </Select>
            </Field>
          ) : null}
          <Field label="Status" htmlFor="p-status">
            <Select
              id="p-status"
              value={v.status}
              onChange={(e) => set({ status: e.target.value as 'active' | 'inactive' })}
            >
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </Select>
          </Field>
          <Field label="Netmask" htmlFor="p-mask" hint="Only for a block typed without /prefix.">
            <Input
              id="p-mask"
              inputMode="decimal"
              className="font-mono"
              value={hasPrefix ? (s?.netmask ?? '') : v.netmask}
              readOnly={hasPrefix}
              onChange={(e) => set({ netmask: e.target.value.trim() })}
            />
          </Field>
          {ro('Network IP', s?.network)}
          {ro('Broadcast IP', s?.broadcast)}
          {ro('First host', s?.first)}
          {ro('Last host', s?.last)}
          {ro('Total hosts', s ? fmtNum(s.total) : '')}
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={v.provisioning} onChange={(e) => set({ provisioning: e.target.checked })} />
            Provisioning (offer it in plans)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={v.allIps} onChange={(e) => set({ allIps: e.target.checked })} />
            All IPs (include network and broadcast; routed public blocks)
          </label>
          {advanced ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={v.default ?? false} onChange={(e) => set({ default: e.target.checked })} />
              Default {tag} pool of this router (plans with a {tag} address type use it). The first {tag} pool
              becomes it by itself.
            </label>
          ) : null}
          <Field label="Remark" htmlFor="p-remark" className="sm:col-span-2">
            <Textarea
              id="p-remark"
              rows={2}
              value={v.remark}
              onChange={(e) => set({ remark: e.target.value })}
            />
          </Field>
        </div>
      </details>
      {save.error ? <p className="text-sm text-destructive">{errorText(save.error)}</p> : null}
      <div className={dialogActions}>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending || !v.name.trim() || !s}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </form>
  );
}
