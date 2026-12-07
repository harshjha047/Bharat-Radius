'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { CurrentSecret, useRouterSecrets } from '@/components/current-secret';
import { ResellerPicker, type ResellerRef } from '@/components/reseller-picker';
import { Button } from '@/components/ui/button';
import { dialogActions } from '@/components/ui/dialog';
import { Input, Select } from '@/components/ui/input';
import { Field } from '@/components/ui/misc';
import { useCan, useMe } from '@/lib/auth';
import { applyServerErrors, changedOnly } from '@/lib/forms';
import type { Nas } from '@/lib/queries';

const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const schema = z.object({
  name: z.string().trim().min(1, 'Required').max(64),
  ip: z.string().trim().regex(ipv4, 'IPv4 address the router sends Radius from'),
  coaPort: z.string().regex(/^\d{1,5}$/, 'Port'),
  routerOsVersion: z.enum(['', '6', '7']),
  vendor: z.enum(['mikrotik', 'cisco', 'juniper', 'huawei', 'other']),
  gatewayIp: z
    .string()
    .trim()
    .regex(new RegExp(`^(${ipv4.source.slice(1, -1)})?$`), 'IPv4 address'),
  popName: z.string().trim().max(80),
  address: z.string().trim().max(200),
  description: z.string().max(500),
  radiusSecret: z
    .string()
    .regex(/^([A-Za-z0-9!#%+,.:=@_^~-]{8,64})?$/, '8–64 characters, no spaces or quotes'),
});
type Values = z.infer<typeof schema>;

const defaults = (n?: Nas): Values => ({
  name: n?.name ?? '',
  ip: n?.ip ?? '',
  coaPort: String(n?.coaPort ?? 3799),
  routerOsVersion: n?.routerOsVersion ?? '',
  vendor: n?.vendor ?? 'mikrotik',
  gatewayIp: n?.gatewayIp ?? '',
  popName: n?.location.popName ?? '',
  address: n?.location.address ?? '',
  description: n?.description ?? '',
  radiusSecret: '',
});

function toBody(v: Values, editing: boolean) {
  const location = {
    ...(v.popName ? { popName: v.popName } : {}),
    ...(v.address ? { address: v.address } : {}),
  };
  return JSON.parse(
    JSON.stringify({
      name: v.name,
      ip: v.ip,
      coaPort: Number(v.coaPort),
      routerOsVersion: v.routerOsVersion || undefined,
      vendor: v.vendor,
      gatewayIp: v.gatewayIp || (editing ? null : undefined),
      location,
      description: v.description.trim() || (editing ? null : undefined),
      radiusSecret: v.radiusSecret || undefined,
    }),
  ) as Record<string, unknown>;
}

export function RouterForm({
  nas,
  submitting,
  onSubmit,
  onCancel,
}: {
  nas?: Nas;
  submitting: boolean;
  onSubmit: (body: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const editing = !!nas;
  const me = useMe().data?.user;
  const can = useCan();
  const self = me?.type === 'reseller' ? me.resellerId : null;
  // Staff: null = the ISP's own. Resellers: null = themselves (they can only move it down their branch).
  const initialOwner = nas?.owner && nas.owner.id !== self ? nas.owner : null;
  const [owner, setOwner] = useState<ResellerRef | null>(initialOwner);
  const ownerChanged = (owner?.id ?? null) !== (initialOwner?.id ?? null);
  const {
    register,
    handleSubmit,
    setError,
    control,
    formState: { errors },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: defaults(nas) });
  const vendor = useWatch({ control, name: 'vendor' });
  const err = (k: keyof Values) => errors[k]?.message;
  const submit = handleSubmit(async (v) => {
    const body = editing ? changedOnly(toBody(v, true), toBody(defaults(nas), true)) : toBody(v, false);
    if (ownerChanged) body.resellerId = owner?.id ?? self;
    if (editing && !Object.keys(body).length) return onCancel();
    try {
      await onSubmit(body);
    } catch (e) {
      applyServerErrors((p, o) => {
        const [head, tail] = p.split('.');
        setError(
          (head === 'location' ? (tail === 'address' ? 'address' : 'popName') : head) as keyof Values,
          o,
        );
      }, e);
    }
  });
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor="n-name" error={err('name')}>
          <Input id="n-name" placeholder="e.g. POP-1 CCR1036" {...register('name')} />
        </Field>
        <Field
          label="Router IP"
          htmlFor="n-ip"
          error={err('ip')}
          hint="The public IP Radius packets come from."
        >
          <Input id="n-ip" inputMode="decimal" {...register('ip')} />
        </Field>
        <Field
          label="Vendor"
          htmlFor="n-vendor"
          error={err('vendor')}
          {...(vendor !== 'mikrotik'
            ? { hint: 'Radius works with any vendor; one-line setup and live graphs are MikroTik only.' }
            : {})}
        >
          <Select id="n-vendor" {...register('vendor')}>
            <option value="mikrotik">MikroTik</option>
            <option value="cisco">Cisco</option>
            <option value="juniper">Juniper</option>
            <option value="huawei">Huawei</option>
            <option value="other">Other</option>
          </Select>
        </Field>
        {vendor === 'mikrotik' ? (
          <Field label="RouterOS" htmlFor="n-ros" error={err('routerOsVersion')}>
            <Select id="n-ros" {...register('routerOsVersion')}>
              <option value="">Not set</option>
              <option value="6">v6</option>
              <option value="7">v7</option>
            </Select>
          </Field>
        ) : null}
        <Field
          label="Gateway IP"
          htmlFor="n-gw"
          error={err('gatewayIp')}
          hint="Optional. The router's LAN address its customers use."
        >
          <Input id="n-gw" inputMode="decimal" {...register('gatewayIp')} />
        </Field>
        <Field label="CoA port" htmlFor="n-coa" error={err('coaPort')} hint="MikroTik default 3799.">
          <Input id="n-coa" inputMode="numeric" {...register('coaPort')} />
        </Field>
        <Field label="POP" htmlFor="n-pop" error={err('popName')}>
          <Input id="n-pop" {...register('popName')} />
        </Field>
        <Field label="Location" htmlFor="n-addr" error={err('address')}>
          <Input id="n-addr" {...register('address')} />
        </Field>
        <Field label="Notes" htmlFor="n-desc" error={err('description')} className="sm:col-span-2">
          <Input id="n-desc" {...register('description')} />
        </Field>
        {!editing ? (
          <Field
            label="Radius secret"
            htmlFor="n-secret"
            error={err('radiusSecret')}
            hint="Leave empty to generate a strong one (recommended). If you type your own, use 16+ characters."
            className="sm:col-span-2"
          >
            <Input id="n-secret" autoComplete="off" spellCheck={false} {...register('radiusSecret')} />
          </Field>
        ) : null}
        {(!editing || nas.canManage) && can('resellers.read') ? (
          <Field
            label="Owner"
            htmlFor="n-owner"
            error={err('resellerId' as keyof Values)}
            hint={
              self
                ? 'Give it to one of your sub-resellers: their branch then sees and manages it.'
                : 'A reseller’s branch sees and manages its routers. Clear it to make it the ISP’s own.'
            }
          >
            <ResellerPicker
              id="n-owner"
              value={owner}
              onChange={setOwner}
              noneLabel={self ? 'You' : 'ISP'}
              {...(self ? { exclude: self } : {})}
            />
          </Field>
        ) : null}
        {editing && nas.canManage ? (
          <div className="space-y-1 text-sm sm:col-span-2">
            <p className="font-medium">Radius secret</p>
            <div className="text-xs text-muted-foreground">
              <SavedRadiusSecret id={nas.id} />
              <p className="mt-1">
                To change it, use Rotate secret in the router’s menu: the router needs the new one.
              </p>
            </div>
          </div>
        ) : null}
      </div>
      <div className={dialogActions}>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={submitting}>
          {editing ? 'Save router' : 'Add router'}
        </Button>
      </div>
    </form>
  );
}

function SavedRadiusSecret({ id }: { id: string }) {
  const secrets = useRouterSecrets(id);
  return <CurrentSecret label="Saved" load={() => secrets().then((s) => s.radiusSecret)} />;
}
