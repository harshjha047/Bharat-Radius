'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, FileUp, Pencil, Plus, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { toast } from '@/lib/toast';
import { PlanForm } from '@/components/plan-form';
import { PlanImport } from '@/components/plan-import';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/input';
import { ConfirmDialog, ErrorState, PageHeader } from '@/components/ui/misc';
import { api, ApiError, unwrap } from '@/lib/api';
import { useCan, useMe } from '@/lib/auth';
import { usePlans, type Plan } from '@/lib/queries';
import { fmtBytes, fmtKbps, fmtRupees, plural } from '@/lib/utils';

export default function PlansPage() {
  const can = useCan();
  const qc = useQueryClient();
  const plans = usePlans();
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [importing, setImporting] = useState(false);
  /** An address-type change waiting for "disconnects N online users" to be confirmed. */
  const [confirming, setConfirming] = useState<{ body: Record<string, unknown>; message: string } | null>(
    null,
  );
  const write = can('plans.write');
  const me = useMe().data?.user;
  const reseller = me?.type === 'reseller';
  /** A reseller edits only its own plans; ISP staff edit every plan. */
  const editable = (p: Plan) => write && (!reseller || p.reseller?.id === me?.resellerId);

  const refresh = () => qc.invalidateQueries({ queryKey: ['plans'] });
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (body: Record<string, unknown>) =>
      editing === 'new'
        ? unwrap(api.POST('/api/v1/plans', { body: body as never }))
        : unwrap(
            api.PATCH('/api/v1/plans/{id}', {
              params: { path: { id: (editing as Plan).id } },
              body: body as never,
            }),
          ),
    onSuccess: (p, body) => {
      void refresh();
      toast.success(
        editing !== 'new' && ('downloadKbps' in body || 'uploadKbps' in body || 'burst' in body)
          ? 'Saved. Online customers on this plan get the new speed now.'
          : 'Saved.',
      );
      for (const w of p.warnings ?? []) toast.warning(w);
      setEditing(null);
    },
  });
  const archive = useMutation({
    mutationFn: (p: Plan) =>
      unwrap(
        api.PATCH('/api/v1/plans/{id}', {
          params: { path: { id: p.id } },
          body: { status: p.status === 'active' ? 'archived' : 'active' },
        }),
      ),
    onSuccess: (p) => {
      void refresh();
      toast.success(p.status === 'archived' ? 'Archived. Existing subscribers keep it.' : 'Restored.');
    },
  });

  const rows = plans.plans.filter((p) => showArchived || p.status === 'active');
  return (
    <>
      <PageHeader
        title="Plans"
        description={
          reseller && write
            ? 'Your own plans are sold only in your branch, with nothing charged to your wallet. ISP plans are read-only.'
            : 'Speeds are what MikroTik enforces; editing a speed updates online customers at once.'
        }
        actions={
          <>
            {write ? (
              <>
                <Button variant="outline" onClick={() => setImporting(true)}>
                  <FileUp /> Import
                </Button>
                <Button onClick={() => setEditing('new')}>
                  <Plus /> New plan
                </Button>
              </>
            ) : null}
          </>
        }
      />
      <label className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
      </label>
      {plans.isError ? (
        <ErrorState error={plans.error} onRetry={() => void plans.refetch()} />
      ) : (
        <DataTable
          caption="Plans"
          loading={plans.isLoading}
          rows={rows}
          rowKey={(p) => p.id}
          onRowClick={write ? (p) => editable(p) && setEditing(p) : undefined}
          empty="No plans yet. Create one before adding subscribers."
          columns={[
            {
              key: 'name',
              header: 'Plan',
              cell: (p) => (
                <span className="flex items-center gap-2">
                  {p.name} {p.status === 'archived' ? <Badge>Archived</Badge> : null}
                  {p.reseller ? (
                    <Badge title={`Sold only in ${p.reseller.name}’s branch`}>
                      {reseller ? 'Yours' : `${p.reseller.name} · ${p.reseller.code}`}
                    </Badge>
                  ) : null}
                </span>
              ),
            },
            {
              key: 'speed',
              header: 'Speed',
              cell: (p) => `${fmtKbps(p.downloadKbps)} / ${fmtKbps(p.uploadKbps)}`,
            },
            {
              key: 'cap',
              header: 'Data cap',
              cell: (p) =>
                p.dataCapBytes ? (
                  <span
                    title={
                      p.fup ? `Then ${fmtKbps(p.fup.downloadKbps)} / ${fmtKbps(p.fup.uploadKbps)}` : undefined
                    }
                  >
                    {fmtBytes(p.dataCapBytes)}
                    {p.fup ? (
                      <span className="text-muted-foreground"> → {fmtKbps(p.fup.downloadKbps)}</span>
                    ) : null}
                  </span>
                ) : (
                  'Unlimited'
                ),
            },
            { key: 'validity', header: 'Validity', cell: (p) => plural(p.validityDays, 'day') },
            ...(reseller
              ? [
                  { key: 'pay', header: 'You pay', cell: (p: Plan) => fmtRupees(p.youPayPaise ?? 0) },
                  {
                    key: 'customer',
                    header: 'Customer price',
                    cell: (p: Plan) => (
                      <span title={`+${p.gstRatePercent}% GST`}>
                        {fmtRupees(p.customerPricePaise ?? p.pricePaise)}
                      </span>
                    ),
                  },
                ]
              : [
                  {
                    key: 'price',
                    header: 'Price',
                    cell: (p: Plan) => (
                      <span title={`+${p.gstRatePercent}% GST`}>{fmtRupees(p.pricePaise)}</span>
                    ),
                  },
                ]),
            {
              key: 'rate',
              header: 'MikroTik rate',
              cell: (p) => <code className="text-xs">{p.rateLimit}</code>,
              hideOnMobile: true,
            },
            ...(write
              ? [
                  {
                    key: 'actions',
                    header: '',
                    className: 'text-right whitespace-nowrap',
                    cell: (p: Plan) =>
                      !editable(p) ? null : (
                        <span className="inline-flex gap-1" onClick={(e) => e.stopPropagation()}>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Edit ${p.name}`}
                            onClick={() => setEditing(p)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={p.status === 'active' ? `Archive ${p.name}` : `Restore ${p.name}`}
                            onClick={() => archive.mutate(p)}
                          >
                            {p.status === 'active' ? <Archive /> : <RotateCcw />}
                          </Button>
                        </span>
                      ),
                  },
                ]
              : []),
          ]}
        />
      )}
      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent
          wide
          title={editing === 'new' ? 'New plan' : `Edit ${(editing as Plan | null)?.name ?? ''}`}
        >
          {editing !== null ? (
            <PlanForm
              key={editing === 'new' ? 'new' : editing.id}
              plan={editing === 'new' ? undefined : editing}
              submitting={save.isPending}
              onSubmit={async (b) => {
                try {
                  await save.mutateAsync(b);
                } catch (e) {
                  const d =
                    e instanceof ApiError ? (e.details as { confirm?: string } | undefined) : undefined;
                  if (e instanceof ApiError && e.status === 409 && d?.confirm === 'confirmDisconnect')
                    setConfirming({ body: b, message: e.message });
                  else throw e;
                }
              }}
              onCancel={() => setEditing(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!confirming}
        onOpenChange={(o) => !o && setConfirming(null)}
        title="Change the address type?"
        description={`${confirming?.message ?? ''} Their routers dial again and get an address of the new type.`}
        confirmLabel="Change and disconnect"
        destructive
        loading={save.isPending}
        onConfirm={() =>
          confirming &&
          save.mutateAsync({ ...confirming.body, confirmDisconnect: true }).then(
            () => setConfirming(null),
            (e: Error) => {
              setConfirming(null);
              toast.error(e.message);
            },
          )
        }
      />
      <Dialog open={importing} onOpenChange={setImporting}>
        <DialogContent wide title="Import plans">
          {importing ? (
            <PlanImport onImported={() => void refresh()} onClose={() => setImporting(false)} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
