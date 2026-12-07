'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Mail, MapPin, Plus, UserRound } from 'lucide-react';
import Link from 'next/link';
import { Popover } from 'radix-ui';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, unwrap } from '@/lib/api';
import type { ResellerDetail } from '@/lib/queries';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** Two letters for the reseller's tile: first letters of its first two words. */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?';

/** Owner, email and address on one line under the reseller's name; missing contact details become add chips. */
export function ResellerProfileLine({ d, onEdit }: { d: ResellerDetail; onEdit?: (() => void) | undefined }) {
  const a = d.address;
  const address = a ? [a.line1, a.city, a.state, a.pincode].filter(Boolean).join(', ') : '';
  const missing = [!d.phone && 'mobile', !d.gstin && 'GSTIN'].filter(Boolean) as string[];
  return (
    <ul
      aria-label="Profile"
      className="mt-5 flex flex-wrap items-center gap-x-7 gap-y-2.5 border-t border-divider pt-4 text-sm"
    >
      <Item icon={<UserRound />}>
        <span className="font-semibold text-foreground">{d.ownerName}</span>{' '}
        <span className="text-muted-foreground">owner</span>
      </Item>
      {d.phone ? (
        <Item icon={<span className="text-xs font-bold">+</span>}>
          <a href={`tel:${d.phone}`} className="font-semibold hover:underline">
            {d.phone}
          </a>
        </Item>
      ) : null}
      {d.email ? (
        <Item icon={<Mail />}>
          <a href={`mailto:${d.email}`} className="font-semibold break-all hover:underline">
            {d.email}
          </a>
        </Item>
      ) : null}
      {address ? <Item icon={<MapPin />}>{address}</Item> : null}
      {d.gstin ? (
        <Item icon={<span className="eyebrow !text-[10px]">GST</span>}>
          <span className="font-mono text-foreground">{d.gstin}</span>
        </Item>
      ) : null}
      {onEdit && missing.length ? (
        <li className="flex flex-wrap gap-2 sm:ml-auto">
          {missing.map((m) => (
            <button
              key={m}
              type="button"
              onClick={onEdit}
              className="inline-flex h-8 items-center gap-1 rounded-full border border-dashed border-[#c9a35a] bg-[#fffaf0] px-3 text-[13px] font-semibold text-warning-text hover:bg-warning-bg"
            >
              <Plus className="size-3.5" aria-hidden /> Add {m}
            </button>
          ))}
        </li>
      ) : null}
    </ul>
  );
}

function Item({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-2 text-foreground">
      <span
        className="grid size-4 shrink-0 place-items-center text-muted-foreground [&_svg]:size-4"
        aria-hidden
      >
        {icon}
      </span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

interface Alert {
  key: string;
  tone: 'danger' | 'warning';
  title: string;
  body: ReactNode;
  action?: ReactNode;
}

/**
 * The reseller's open issues behind a bell in the page header: bulk import left on, a suspended reseller above,
 * no plans to sell, no mobile. Replaces the banners that used to stack above the page.
 */
export function ResellerAlerts({
  d,
  staff,
  canManage,
  onEdit,
  onAssignPlans,
}: {
  d: ResellerDetail;
  /** ISP staff: bulk import is theirs to switch. */
  staff: boolean;
  /** May change this reseller (resellers.write, and it is not the signed-in reseller itself). */
  canManage: boolean;
  onEdit: () => void;
  onAssignPlans: () => void;
}) {
  const qc = useQueryClient();
  const rates = useQuery({
    queryKey: ['rates', d.id],
    queryFn: () => unwrap(api.GET('/api/v1/resellers/{id}/rates', { params: { path: { id: d.id } } })),
    staleTime: 60_000,
  });
  const stopImport = useMutation({
    mutationFn: () =>
      unwrap(
        api.PATCH('/api/v1/resellers/{id}', {
          params: { path: { id: d.id } },
          body: { importEnabled: false },
        }),
      ),
    onSuccess: (n) => {
      qc.setQueryData(['reseller', d.id], n);
      void qc.invalidateQueries({ queryKey: ['resellers'] });
      toast.success('Bulk import is off.');
    },
  });

  const alerts: Alert[] = [];
  if (d.blockedBy) {
    alerts.push({
      key: 'blocked',
      tone: 'danger',
      title: 'Blocked from above',
      body: (
        <>
          <Link href={`/admin/resellers/${d.blockedBy.id}`} className="font-semibold hover:underline">
            {d.blockedBy.name} ({d.blockedBy.code})
          </Link>{' '}
          above it is suspended, so this branch cannot sign in or recharge.
        </>
      ),
    });
  }
  if (d.importEnabled && staff) {
    alerts.push({
      key: 'import',
      tone: 'warning',
      title: 'Bulk import is on',
      body: 'Customers imported from Excel skip wallet charges. Turn it off once its customers are moved in.',
      action: canManage ? (
        <Button
          size="sm"
          variant="outline"
          loading={stopImport.isPending}
          onClick={() => stopImport.mutate()}
        >
          Stop bulk import
        </Button>
      ) : undefined,
    });
  }
  const items = rates.data?.items;
  if (items && !items.some((r) => r.active)) {
    alerts.push({
      key: 'plans',
      tone: 'danger',
      title: 'No plans assigned',
      body: items.length
        ? `0 of ${items.length} plans are ticked, so this branch has nothing to recharge customers on.`
        : 'The level above has no plans assigned to pass on, so this branch has nothing to recharge on.',
      action: items.length ? (
        <Button size="sm" onClick={onAssignPlans}>
          Assign plans
        </Button>
      ) : undefined,
    });
  }
  if (!d.phone) {
    alerts.push({
      key: 'phone',
      tone: 'warning',
      title: 'No mobile number',
      body: 'Add one so the ISP can reach the owner.',
      action: canManage ? (
        <Button size="sm" variant="outline" onClick={onEdit}>
          Add mobile
        </Button>
      ) : undefined,
    });
  }

  const n = alerts.length;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button
          variant="outline"
          size="icon"
          className="relative data-[state=open]:bg-accent"
          aria-label={n ? `Notifications: ${n} to sort out` : 'Notifications: nothing to sort out'}
        >
          <Bell />
          {n ? (
            <span
              aria-hidden
              className="absolute -top-1.5 -right-1.5 grid h-5 min-w-5 place-items-center rounded-full border-2 border-card bg-destructive px-1 text-[11px] font-bold text-destructive-foreground"
            >
              {n}
            </span>
          ) : null}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={12}
          aria-label="Things to sort out"
          className="z-50 w-[min(400px,calc(100vw-24px))] overflow-hidden rounded-2xl border bg-card shadow-[0_16px_40px_rgba(21,36,94,0.18)] outline-none"
        >
          <div className="flex items-center justify-between gap-3 border-b border-divider px-4 py-3">
            <p className="text-sm font-bold text-foreground">
              {n ? `${n} thing${n === 1 ? '' : 's'} to sort out` : 'All clear'}
            </p>
            {n ? <Badge tone="warning">Needs action</Badge> : null}
          </div>
          {n ? (
            <ul className="max-h-[min(480px,70vh)] divide-y divide-divider overflow-y-auto">
              {alerts.map((a) => (
                <li key={a.key} className="flex gap-3 px-4 py-3.5">
                  <span
                    aria-hidden
                    className={cn(
                      'mt-1.5 size-2 shrink-0 rounded-full',
                      a.tone === 'danger' ? 'bg-destructive' : 'bg-warning',
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-foreground">{a.title}</p>
                    <p className="mt-0.5 text-[13px] leading-relaxed">{a.body}</p>
                    {a.action ? (
                      <Popover.Close asChild>
                        <div className="mt-2.5">{a.action}</div>
                      </Popover.Close>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing needs attention.</p>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
