'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookOpen, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { memo, useCallback, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/input';
import { api, unwrap } from '@/lib/api';
import type { Permission } from '@/lib/auth';
import { useMe } from '@/lib/auth';
import { PERMISSION_INFO, groupedPermissions, isL1Only } from '@/lib/permission-info';
import type { ResellerDetail } from '@/lib/queries';
import { toast } from '@/lib/toast';

export const PERMISSIONS_HELP = '/admin/permissions';

/**
 * Checklist of reseller permissions, grouped. Only `grantable` (what the parent itself is allowed) can be ticked.
 */
export const PermissionPicker = memo(function PermissionPicker({
  grantable,
  value,
  onChange,
  disabled,
}: {
  grantable: readonly Permission[];
  value: ReadonlySet<Permission>;
  onChange: (next: Set<Permission>) => void;
  disabled?: boolean;
}) {
  const groups = useMemo(() => groupedPermissions(grantable), [grantable]);
  const setMany = useCallback(
    (ps: readonly Permission[], on: boolean) => {
      const next = new Set(value);
      for (const p of ps) {
        if (on) next.add(p);
        else next.delete(p);
      }
      onChange(next);
    },
    [value, onChange],
  );
  if (!grantable.length)
    return (
      <p className="text-sm text-muted-foreground">There is nothing left above this reseller to give.</p>
    );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">
          {value.size} of {grantable.length} allowed
        </span>
        <span className="flex items-center gap-3">
          <button
            type="button"
            className="font-medium text-primary hover:underline disabled:opacity-50"
            disabled={disabled}
            onClick={() => setMany(grantable, true)}
          >
            Allow all
          </button>
          <button
            type="button"
            className="font-medium text-primary hover:underline disabled:opacity-50"
            disabled={disabled}
            onClick={() => setMany(grantable, false)}
          >
            Remove all
          </button>
          <Link
            href={PERMISSIONS_HELP}
            target="_blank"
            className="inline-flex items-center gap-1 text-muted-foreground hover:underline"
          >
            <BookOpen className="size-3.5" aria-hidden /> What each one does
          </Link>
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {groups.map(({ group, items }) => {
          const on = items.filter((p) => value.has(p)).length;
          const all = on === items.length;
          return (
            <fieldset key={group} className="rounded-xl border p-3">
              <legend className="px-1 text-sm font-semibold">
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={all}
                    ref={(el) => {
                      if (el) el.indeterminate = on > 0 && !all;
                    }}
                    disabled={disabled}
                    onChange={(e) => setMany(items, e.target.checked)}
                    aria-label={`Allow all in ${group}`}
                  />
                  {group}
                </label>
              </legend>
              <ul className="mt-1 space-y-1.5">
                {items.map((p) => (
                  <li key={p}>
                    <label className="flex items-start gap-2 text-sm" title={PERMISSION_INFO[p].allows}>
                      <Checkbox
                        className="mt-0.5"
                        checked={value.has(p)}
                        disabled={disabled}
                        onChange={(e) => setMany([p], e.target.checked)}
                      />
                      <span>
                        {PERMISSION_INFO[p].label}
                        {isL1Only(p) ? (
                          <Badge tone="warning" dot={false} className="ml-1.5 align-middle">
                            Level 1 only
                          </Badge>
                        ) : null}
                        <span className="block text-xs text-muted-foreground">
                          {PERMISSION_INFO[p].allows}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          );
        })}
      </div>
    </div>
  );
});

/** Permissions tab on a reseller: what it may use, and (for whoever manages it) a panel to change that. */
export function ResellerPermissions({ d, canManage }: { d: ResellerDetail; canManage: boolean }) {
  const me = useMe();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const allowed = d.permissions as Permission[];
  const grantable = d.grantablePermissions as Permission[];
  const [picked, setPicked] = useState<Set<Permission>>(() => new Set(allowed));
  const groups = useMemo(() => groupedPermissions(allowed), [allowed]);
  const self = me.data?.user.resellerId === d.id;
  const save = useMutation({
    mutationFn: () =>
      unwrap(
        api.PATCH('/api/v1/resellers/{id}', {
          params: { path: { id: d.id } },
          body: { permissions: grantable.filter((p) => picked.has(p)) } as never,
        }),
      ),
    onSuccess: (n) => {
      qc.setQueryData(['reseller', d.id], n);
      void qc.invalidateQueries({ queryKey: ['reseller'] });
      setEditing(false);
      toast.success('Permissions saved. Its sign-ins and every reseller below it follow at once.');
    },
  });
  const removed = allowed.filter((p) => !picked.has(p));

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4" aria-hidden /> Permissions
          </CardTitle>
          <CardDescription>
            {self
              ? 'What your parent allows your account. Your staff roles can only narrow this.'
              : `${allowed.length} of ${grantable.length} allowed by its parent. Its sign-ins never get more, and nor does any reseller below it.`}
            {d.permissionsSet ? null : ' Inherits everything its parent has.'}
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link href={PERMISSIONS_HELP}>
              <BookOpen /> Guide
            </Link>
          </Button>
          {canManage && !self ? (
            <Button
              onClick={() => {
                setPicked(new Set(allowed));
                setEditing(true);
              }}
            >
              Change permissions
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {groups.length ? (
          <dl className="grid gap-4 sm:grid-cols-2">
            {groups.map(({ group, items }) => (
              <div key={group}>
                <dt className="mb-1 text-sm font-semibold">{group}</dt>
                <dd className="flex flex-wrap gap-1.5">
                  {items.map((p) => (
                    <Badge key={p} tone="neutral" dot={false} title={PERMISSION_INFO[p].allows}>
                      {PERMISSION_INFO[p].label}
                    </Badge>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">
            No permissions: its sign-ins can only see their dashboard.
          </p>
        )}
      </CardContent>
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent
          wide
          title={`Permissions of ${d.name}`}
          description="Tick what this reseller may do. You can only give what you have yourself."
        >
          <PermissionPicker
            grantable={grantable}
            value={picked}
            onChange={setPicked}
            disabled={save.isPending}
          />
          {removed.length ? (
            <p role="status" className="mt-3 rounded-xl bg-warning-bg px-3 py-2 text-sm text-warning-text">
              Removing {removed.map((p) => PERMISSION_INFO[p].label).join(', ')} also removes{' '}
              {removed.length === 1 ? 'it' : 'them'} from every reseller below {d.name}
              {d.counts.subResellers ? ` (${d.counts.subResellers} direct)` : ''}, and signs them in again.
            </p>
          ) : null}
          <div className={dialogActions}>
            <Button variant="outline" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button loading={save.isPending} onClick={() => save.mutate()}>
              Save permissions
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
