'use client';
import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox, Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/misc';
import { useDebounced } from '@/hooks/use-debounced';
import { useMe } from '@/lib/auth';
import { PERMISSION_INFO, groupedPermissions, isL1Only, isResellerGrantable } from '@/lib/permission-info';

const RULES = [
  'A parent decides what each reseller directly below it may do, when adding it and later on its Permissions tab.',
  'A parent can only give what it is allowed itself. ISP staff can give any reseller permission to a top-level reseller.',
  'A sign-in gets the permissions of its role, cut down to what its reseller is allowed. A role never adds more.',
  'Taking a permission away takes it from that reseller and every reseller below it, straight away. Their sign-ins are signed in again.',
  'A reseller added with the ticks left as they are inherits: it keeps whatever its parent has, including anything its parent is given later, except what needs its own tick.',
  '“Reverse & refund” needs its own tick at every level. It is off until ticked and never inherited, and a parent can only give it when it has it itself. Below level 1 a recharge can be refunded only within 24 hours, while it still sets the customer’s expiry, and only when a wallet in that reseller’s own branch paid; online payments are refunded by ISP staff or level 1. Credit notes on invoices stay with ISP staff and level 1.',
  '“Cancel plan” needs its own tick at every level in the same way. It ends a prepaid plan now and returns no money. Below level 1 the expiry date of an existing customer cannot be changed by hand, with or without it.',
  '“Level 1 only” permissions (delete customers, export customers, assigning cases, managing plans) can only be given by ISP staff to a reseller directly under the ISP. They are off until ticked, never inherited, and no reseller below level 1 can have them.',
  '“ISP staff only” permissions can never be given to a reseller.',
];

export default function PermissionsGuidePage() {
  const me = useMe();
  const reseller = me.data?.user.type === 'reseller';
  const mine = useMemo(() => new Set<string>(me.data?.permissions ?? []), [me.data]);
  const [q, setQ] = useState('');
  const [resellerOnly, setResellerOnly] = useState(reseller);
  const dq = useDebounced(q.trim().toLowerCase(), 200);

  const groups = useMemo(
    () =>
      groupedPermissions()
        .map(({ group, items }) => ({
          group,
          items: items.filter((p) => {
            if (resellerOnly && !isResellerGrantable(p)) return false;
            if (!dq) return true;
            const i = PERMISSION_INFO[p];
            return `${p} ${i.label} ${i.allows} ${i.whenRemoved ?? ''}`.toLowerCase().includes(dq);
          }),
        }))
        .filter((g) => g.items.length),
    [dq, resellerOnly],
  );

  return (
    <>
      <PageHeader
        title="Permissions guide"
        description="What each permission lets a reseller do, and what changes when its parent takes it away."
      />
      <Card className="mb-5">
        <CardHeader>
          <CardTitle>How reseller permissions work</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {RULES.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <div className="mb-4 flex flex-wrap items-center gap-4">
        <div className="relative min-w-[16rem] flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            className="pl-9"
            placeholder="Search, e.g. recharge, password, report"
            aria-label="Search permissions"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={resellerOnly} onChange={(e) => setResellerOnly(e.target.checked)} /> Only those a
          reseller can have
        </label>
      </div>
      {groups.length ? (
        <div className="space-y-5">
          {groups.map(({ group, items }) => (
            <section key={group} aria-labelledby={`g-${group}`}>
              <h2 id={`g-${group}`} className="mb-2 text-base font-bold">
                {group}
              </h2>
              <div className="overflow-x-auto rounded-xl border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="w-56 px-3 py-2 font-semibold">
                        Permission
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        What it allows
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        If the parent takes it away
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((p) => {
                      const i = PERMISSION_INFO[p];
                      const grantable = isResellerGrantable(p);
                      return (
                        <tr key={p} className="border-t align-top">
                          <th scope="row" className="px-3 py-2 text-left font-medium">
                            {i.label}
                            <code className="block text-xs font-normal text-muted-foreground">{p}</code>
                            <span className="mt-1 flex flex-wrap gap-1">
                              {!grantable ? (
                                <Badge tone="neutral" dot={false}>
                                  ISP staff only
                                </Badge>
                              ) : isL1Only(p) ? (
                                <Badge tone="warning" dot={false}>
                                  ISP staff & level 1 only
                                </Badge>
                              ) : null}
                              {mine.has(p) ? (
                                <Badge tone="success" dot={false}>
                                  You have it
                                </Badge>
                              ) : null}
                            </span>
                          </th>
                          <td className="px-3 py-2">{i.allows}</td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {grantable ? i.whenRemoved : 'Not applicable: resellers never have it.'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No permission matches “{q}”.</p>
      )}
    </>
  );
}
