'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { idem, useIdemKey } from '@/components/billing';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Input, Select } from '@/components/ui/input';
import { ErrorState, Field, KeyValue } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, api, unwrap } from '@/lib/api';
import type { paths } from '@/lib/api-types';
import { useCan, useMe } from '@/lib/auth';
import { fmtDate, fmtRupees, plural } from '@/lib/utils';

type Json<P extends keyof paths> = paths[P] extends {
  post: { responses: { 200: { content: { 'application/json': infer R } } } };
}
  ? R
  : never;
type Preview = Json<'/api/v1/recharges/bulk/preview'>;
type Result = Json<'/api/v1/recharges/bulk'>;
type Reason = NonNullable<Preview['items'][number]['reason']>;

export const SKIP_LABEL: Record<Reason, string> = {
  deleted: 'Deleted',
  terminated: 'Terminated (activate first)',
  postpaid: 'Postpaid (pays invoices)',
  no_plan: 'No plan',
  plan_archived: 'Plan archived or not prepaid',
  plan_not_sellable: 'Plan not available in this branch',
  branch_suspended: 'Reseller suspended',
  rate_inactive: 'Not allowed to sell this plan',
};
/** Complimentary renewals take at most this many customers (the API refuses more). */
const COMPLIMENTARY_MAX = 50;

/**
 * Renew the ticked customers on their current plan, all or nothing. Preview first (eligible and skipped, totals,
 * wallet balance and shortfall); Confirm sends the preview's total and hash, so a change in between is caught.
 */
export function BulkRenewDialog({
  ids,
  open,
  onOpenChange,
  onDone,
}: {
  ids: string[];
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const can = useCan();
  const staff = useMe().data?.user.type !== 'reseller';
  const [key, newKey] = useIdemKey();
  const [payment, setPayment] = useState<'cash' | 'none'>(can('billing.cash') ? 'cash' : 'none');
  const [note, setNote] = useState('');
  const [stale, setStale] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const body = {
    subscriberIds: ids,
    ...(staff ? { payment, ...(payment === 'none' ? { note: note.trim() } : {}) } : {}),
  };
  const noteMissing = staff && payment === 'none' && note.trim().length < 3;
  const tooMany = staff && payment === 'none' && ids.length > COMPLIMENTARY_MAX;
  const previewKey = ['bulk-renew-preview', ids, staff ? payment : 'wallet'];
  const preview = useQuery({
    queryKey: previewKey,
    // The note does not change the preview, but the API wants it before a complimentary preview.
    queryFn: () => unwrap(api.POST('/api/v1/recharges/bulk/preview', { body })),
    enabled: open && ids.length > 0 && !noteMissing && !tooMany && !result,
    staleTime: Infinity,
    retry: false,
  });
  const p = preview.data;
  const commit = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/recharges/bulk', {
          body: { ...body, previewTotalPaise: p!.totalPaise, previewHash: p!.previewHash },
          ...idem(key),
        }),
      ),
    onSuccess: (r) => {
      setResult(r);
      for (const k of ['subscribers', 'subscriber', 'recharges', 'wallet', 'wallets'])
        void qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => {
      // Something changed, or the wallet fell short: show the fresh preview the API sent; a new key for the retry.
      const fresh =
        e instanceof ApiError ? (e.details as { preview?: Preview } | undefined)?.preview : undefined;
      if (fresh) {
        qc.setQueryData(previewKey, fresh);
        setStale(true);
        newKey();
      }
    },
  });
  const eligible = p?.items.filter((i) => i.status === 'eligible') ?? [];
  const skipped = p?.items.filter((i) => i.status === 'skipped') ?? [];
  const short = !!p && p.shortfallPaise > 0;
  const close = () => {
    if (result) onDone();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) return close();
        newKey();
        setStale(false);
        setResult(null);
        commit.reset();
        onOpenChange(true);
      }}
    >
      <DialogContent title={result ? 'Renewal done' : `Renew ${plural(ids.length, 'customer')}`}>
        {result ? (
          <div className="space-y-4">
            <p className="text-sm">
              Renewed {plural(result.renewed, 'customer')} on their current plan
              {result.skipped ? `; ${plural(result.skipped, 'customer')} skipped` : ''}.
            </p>
            <KeyValue
              items={[
                [p?.payment === 'wallet' ? 'Paid from your wallet' : 'Total', fmtRupees(result.totalPaise)],
                ['Invoices', String(result.recharges.filter((r) => r.invoiceId).length)],
              ]}
            />
            <div className={dialogActions}>
              <Button onClick={close}>Done</Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setStale(false);
              commit.mutate();
            }}
          >
            {staff ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Payment" htmlFor="br-pay">
                  <Select
                    id="br-pay"
                    value={payment}
                    onChange={(e) => setPayment(e.target.value as 'cash' | 'none')}
                  >
                    {can('billing.cash') ? <option value="cash">Cash received</option> : null}
                    {can('wallets.adjust') ? <option value="none">Complimentary (no invoice)</option> : null}
                  </Select>
                </Field>
                {payment === 'none' ? (
                  <Field label="Why complimentary" htmlFor="br-note" hint="Saved with the renewal">
                    <Input
                      id="br-note"
                      maxLength={200}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="e.g. compensation for outage"
                    />
                  </Field>
                ) : null}
              </div>
            ) : null}
            {tooMany ? (
              <p className="text-sm text-destructive">
                At most {COMPLIMENTARY_MAX} customers in one complimentary renewal.
              </p>
            ) : noteMissing ? (
              <p className="text-sm text-muted-foreground">Say why it is complimentary to see the preview.</p>
            ) : preview.isError ? (
              <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
            ) : !p ? (
              <div className="space-y-2" aria-label="Loading the preview">
                {Array.from({ length: Math.min(ids.length, 5) }, (_, i) => (
                  <Skeleton key={i} className="h-8 w-full" />
                ))}
              </div>
            ) : (
              <>
                {stale ? (
                  <p className="text-sm text-warning-text" role="status">
                    Something changed since the preview. Check the updated one below and confirm again.
                  </p>
                ) : null}
                {eligible.length ? (
                  <div className="max-h-72 overflow-y-auto rounded-xl border">
                    <table className="w-full text-sm">
                      <caption className="sr-only">Customers to renew</caption>
                      <thead className="sticky top-0 bg-subtle text-left text-xs text-muted-foreground">
                        <tr>
                          <th className="px-3 py-2 font-medium">Customer</th>
                          <th className="px-3 py-2 font-medium">Plan</th>
                          <th className="px-3 py-2 font-medium">Valid until</th>
                          <th className="px-3 py-2 text-right font-medium">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-divider">
                        {eligible.map((i) => (
                          <tr key={i.subscriber.id}>
                            <td className="px-3 py-2">{i.subscriber.name}</td>
                            <td className="px-3 py-2">{i.plan?.name}</td>
                            <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                              {fmtDate(i.currentExpiresAt)} → {fmtDate(i.newExpiresAt)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {fmtRupees(
                                p.payment === 'wallet'
                                  ? i.walletPricePaise
                                  : p.payment === 'cash'
                                    ? i.customerTotalPaise
                                    : 0,
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">None of these customers can be renewed.</p>
                )}
                {skipped.length ? (
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold">Skipped ({skipped.length})</h3>
                    <ul className="max-h-32 overflow-y-auto text-sm text-muted-foreground">
                      {skipped.map((i) => (
                        <li key={i.subscriber.id}>
                          {i.subscriber.name}: {i.reason ? SKIP_LABEL[i.reason] : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <KeyValue
                  items={[
                    [
                      p.payment === 'wallet'
                        ? 'Total from your wallet'
                        : p.payment === 'cash'
                          ? 'Cash to collect (incl. GST)'
                          : 'Total (complimentary)',
                      fmtRupees(p.totalPaise),
                    ],
                    ...(p.payment === 'wallet'
                      ? ([
                          [
                            'Wallet balance',
                            p.walletUnlimited
                              ? 'Unlimited'
                              : p.walletBalancePaise === null
                                ? '—'
                                : fmtRupees(p.walletBalancePaise),
                          ],
                        ] as [string, string][])
                      : []),
                  ]}
                />
                {short ? (
                  <p className="text-sm text-destructive" role="alert">
                    Your wallet is short by {fmtRupees(p.shortfallPaise)}. Nothing will be renewed until it is
                    topped up.
                  </p>
                ) : null}
              </>
            )}
            {commit.error && !stale ? (
              <p className="text-sm text-destructive">
                {commit.error instanceof ApiError ? commit.error.message : 'Something went wrong'}
              </p>
            ) : null}
            <div className={dialogActions}>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button
                type="submit"
                loading={commit.isPending}
                disabled={!p || short || !eligible.length || noteMissing || tooMany || preview.isFetching}
              >
                Confirm{p && eligible.length ? `: renew ${eligible.length}` : ''}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
