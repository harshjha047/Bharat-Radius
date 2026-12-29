'use client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { RefundDialog } from '@/components/billing';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Field, KeyValue } from '@/components/ui/misc';
import { api, errorText, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import type { Subscriber } from '@/lib/queries';
import { daysUntil, plural } from '@/lib/utils';

/** Prepaid with a plan still running: the same rule the API checks. */
export const canCancelPlan = (s: Subscriber) =>
  s.billingType === 'prepaid' &&
  s.status !== 'terminated' &&
  !!s.planId &&
  (!s.expiresAt || new Date(s.expiresAt) > new Date());

/** Mounted only while open, so each opening starts empty and asks again whether a refund is possible. */
export function CancelPlanDialog({
  s,
  planName,
  onClose,
  onDone,
}: {
  s: Subscriber;
  planName: string;
  onClose: () => void;
  onDone: (next: Subscriber) => void;
}) {
  const can = useCan();
  const [reason, setReason] = useState('');
  const [refunding, setRefunding] = useState(false);
  const latest = useQuery({
    queryKey: ['recharges', 'latest', s.id],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/recharges', {
          params: { query: { subscriberId: s.id, status: 'SUCCESS', limit: 1 } },
        }),
      ),
    enabled: can('billing.read') && can('wallets.refund'),
    staleTime: 0,
  }).data?.items[0];
  const cancel = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/subscribers/{id}/cancel-plan', {
          params: { path: { id: s.id } },
          body: { reason: reason.trim() },
        }),
      ),
    onSuccess: onDone,
  });
  if (refunding && latest) return <RefundDialog recharge={latest} onClose={onClose} />;
  const days = daysUntil(s.expiresAt);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Cancel this plan?"
        description="The plan ends now and the customer is disconnected. No money is returned. A later recharge starts a new period from that day."
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            cancel.mutate();
          }}
        >
          <KeyValue
            items={[
              ['Plan', planName],
              ['Days that will be lost', days === null ? 'No end date' : plural(days, 'day')],
            ]}
          />
          {latest?.canRefund ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-sm">
              <span>The latest recharge can still be refunded, which returns the money.</span>
              <Button type="button" variant="outline" size="sm" onClick={() => setRefunding(true)}>
                Refund instead
              </Button>
            </div>
          ) : null}
          <Field
            label="Reason"
            htmlFor="cancel-reason"
            error={cancel.error ? errorText(cancel.error) : undefined}
          >
            <Input
              id="cancel-reason"
              minLength={5}
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <div className={dialogActions}>
            <Button type="button" variant="outline" onClick={onClose}>
              Keep plan
            </Button>
            <Button
              type="submit"
              variant="destructive"
              loading={cancel.isPending}
              disabled={reason.trim().length < 5}
            >
              Cancel plan
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
