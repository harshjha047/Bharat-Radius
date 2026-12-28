'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useState, type ReactNode } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { dialogActions } from '@/components/ui/dialog';
import { Checkbox, Input } from '@/components/ui/input';
import { CopyButton, Field } from '@/components/ui/misc';
import { applyServerErrors, changedOnly } from '@/lib/forms';
import { useCan, type Permission } from '@/lib/auth';
import { PermissionPicker } from '@/components/reseller-permissions';
import { needsOwnTick } from '@/lib/permission-info';
import type { Reseller } from '@/lib/queries';
import { usePincodeAutofill } from '@/lib/pincode';
import { cn, newPassword } from '@/lib/utils';

const optional = (re: RegExp, msg: string) => z.union([z.literal(''), z.string().trim().regex(re, msg)]);
const phoneRe = /^(\+?[0-9][0-9\s-]{7,16})$/;
const base = z.object({
  name: z.string().trim().min(1, 'Required').max(120),
  ownerName: z.string().trim().min(1, 'Required').max(120),
  phone: optional(phoneRe, 'Enter a phone number'),
  email: z.union([z.literal(''), z.email('Enter an email address')]),
  gstin: optional(/^\d{2}[0-9A-Z]{13}$/, '15-character GSTIN'),
  line1: z.string().trim().max(200),
  city: z.string().trim().max(80),
  state: z.string().trim().max(80),
  pincode: optional(/^\d{6}$/, '6-digit PIN code'),
  creditLimit: z.string().regex(/^\d{0,8}(\.\d{1,2})?$/, 'Rupees, e.g. 5000'),
  canCreateSubResellers: z.boolean(),
  createLogin: z.boolean(),
  loginPassword: z.string(),
});
const schema = base.superRefine((v, c) => {
  if (!v.createLogin) return;
  if (!(v.email || v.phone))
    c.addIssue({
      code: 'custom',
      path: ['phone'],
      message: 'The owner signs in with this mobile or the email',
    });
  if (v.loginPassword.length < 10)
    c.addIssue({ code: 'custom', path: ['loginPassword'], message: 'At least 10 characters' });
  else if (new Set(v.loginPassword).size < 5)
    c.addIssue({ code: 'custom', path: ['loginPassword'], message: 'Too repetitive' });
});
type Values = z.infer<typeof base>;

const defaults = (r?: Reseller): Values => ({
  name: r?.name ?? '',
  ownerName: r?.ownerName ?? '',
  phone: r?.phone ?? '',
  email: r?.email ?? '',
  gstin: r?.gstin ?? '',
  line1: r?.address?.line1 ?? '',
  city: r?.address?.city ?? '',
  state: r?.address?.state ?? '',
  pincode: r?.address?.pincode ?? '',
  creditLimit: r ? String(r.creditLimitPaise / 100) : '0',
  canCreateSubResellers: r?.canCreateSubResellers ?? true,
  // New resellers get the owner's sign-in by default, with a temporary password ready to share.
  createLogin: !r,
  loginPassword: r ? '' : newPassword(),
});

function toBody(v: Values, editing: boolean): Record<string, unknown> {
  const blank = editing ? null : undefined;
  const address = Object.fromEntries(
    Object.entries({ line1: v.line1, city: v.city, state: v.state, pincode: v.pincode }).filter(([, x]) => x),
  );
  return JSON.parse(
    JSON.stringify({
      name: v.name,
      ownerName: v.ownerName,
      phone: v.phone || blank,
      email: v.email || blank,
      gstin: v.gstin || blank,
      address: Object.keys(address).length ? address : blank,
      creditLimitPaise: Math.round(Number(v.creditLimit || 0) * 100),
      canCreateSubResellers: v.canCreateSubResellers,
    }),
  ) as Record<string, unknown>;
}

// The owner signs in with the reseller's own mobile/email, so those errors belong on those inputs.
const FIELD: Record<string, keyof Values> = {
  creditLimitPaise: 'creditLimit',
  'owner.email': 'email',
  'owner.phone': 'phone',
  'owner.password': 'loginPassword',
};

export function ResellerForm({
  reseller,
  parentLabel,
  staff,
  grantable,
  submitting,
  onSubmit,
  onCancel,
}: {
  reseller?: Reseller;
  /** Shown when adding under a reseller. */
  parentLabel?: string;
  /** Credit limits are set by ISP staff only. */
  staff: boolean;
  /** New resellers: what the parent may give (its own permissions). Permissions are edited on the reseller page. */
  grantable?: readonly Permission[];
  submitting: boolean;
  onSubmit: (body: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const editing = !!reseller;
  const canAddLogin = useCan()('users.write') && !editing;
  // Sensitive permissions are never inherited: off until ticked.
  const [picked, setPicked] = useState<Set<Permission>>(
    () => new Set(grantable?.filter((p) => !needsOwnTick(p))),
  );
  const {
    register,
    control,
    getValues,
    setValue,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: defaults(reseller) });
  const err = (k: keyof Values) => errors[k]?.message;
  const pinHint = usePincodeAutofill(control, getValues, setValue, {
    pincode: 'pincode',
    city: 'city',
    state: 'state',
  });
  const [createLogin, loginPhone, loginEmail, loginPassword] = useWatch({
    control,
    name: ['createLogin', 'phone', 'email', 'loginPassword'],
  });
  const submit = handleSubmit(async (v) => {
    const body = editing ? changedOnly(toBody(v, true), toBody(defaults(reseller), true)) : toBody(v, false);
    if (!staff) delete body.creditLimitPaise;
    if (canAddLogin && v.createLogin) body.owner = { password: v.loginPassword };
    // Every ordinary permission ticked and no sensitive one = inherit: it keeps whatever its parent has, now and
    // later. Anything else is sent as an explicit list.
    if (!editing && grantable) {
      const inherit = grantable.every((p) => picked.has(p) !== needsOwnTick(p));
      if (!inherit) body.permissions = grantable.filter((p) => picked.has(p));
    }
    if (editing && !Object.keys(body).length) return onCancel();
    try {
      await onSubmit(body);
    } catch (e) {
      applyServerErrors((p, o) => {
        const [head, tail] = p.split('.');
        setError((FIELD[p] ?? (head === 'address' ? tail : (FIELD[head!] ?? head))) as keyof Values, o);
      }, e);
      // Field messages alone are easy to miss at the bottom of a long dialog.
      requestAnimationFrame(() =>
        document
          .querySelector('form [role="alert"]')
          ?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
      );
    }
  });
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {parentLabel ? <p className="text-sm text-muted-foreground">Under {parentLabel}</p> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Group first>Business</Group>
        <Field label="Business name" htmlFor="r-name" error={err('name')}>
          <Input id="r-name" {...register('name')} />
        </Field>
        <Field label="Owner" htmlFor="r-owner" error={err('ownerName')}>
          <Input id="r-owner" {...register('ownerName')} />
        </Field>
        <Group>Contact</Group>
        <Field label="Mobile" htmlFor="r-phone" error={err('phone')}>
          <Input id="r-phone" inputMode="tel" {...register('phone')} />
        </Field>
        <Field label="Email" htmlFor="r-email" error={err('email')}>
          <Input id="r-email" type="email" {...register('email')} />
        </Field>
        <Group>Address</Group>
        <Field label="Street / area" htmlFor="r-line1" error={err('line1')} className="sm:col-span-2">
          <Input id="r-line1" {...register('line1')} />
        </Field>
        <Field label="PIN code" htmlFor="r-pin" error={err('pincode')} hint={pinHint}>
          <Input id="r-pin" inputMode="numeric" maxLength={6} {...register('pincode')} />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="City" htmlFor="r-city" error={err('city')}>
            <Input id="r-city" {...register('city')} />
          </Field>
          <Field label="State" htmlFor="r-state" error={err('state')}>
            <Input id="r-state" {...register('state')} />
          </Field>
        </div>
        <Group>Tax &amp; limits</Group>
        <Field label="GSTIN" htmlFor="r-gstin" error={err('gstin')} hint="Only if GST-registered.">
          <Input id="r-gstin" className="uppercase" maxLength={15} {...register('gstin')} />
        </Field>
        {staff ? (
          <Field
            label="Credit limit"
            htmlFor="r-credit"
            error={err('creditLimit')}
            hint="How far below zero its wallet may go. 0 = it must top up before recharging."
          >
            <div className="relative">
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-3 grid place-items-center text-sm font-semibold text-muted-foreground"
              >
                ₹
              </span>
              <Input id="r-credit" inputMode="decimal" className="pl-7" {...register('creditLimit')} />
            </div>
          </Field>
        ) : null}
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border bg-subtle p-3.5 sm:col-span-2">
          <Checkbox className="mt-0.5" {...register('canCreateSubResellers')} />
          <span>
            <span className="block text-sm font-semibold text-foreground">May add its own sub-resellers</span>
            <span className="block text-xs text-muted-foreground">
              {editing && reseller?.counts.subResellers
                ? `It has ${reseller.counts.subResellers} now. Turning this off keeps them but stops new ones.`
                : 'It can build its own branch below it.'}
            </span>
          </span>
        </label>
        {!editing && grantable ? (
          <fieldset className="space-y-3 rounded-xl border p-4 sm:col-span-2">
            <legend className="px-1 text-sm font-medium">Permissions</legend>
            <p className="text-xs text-muted-foreground">
              What this reseller and its sign-ins may do. Leave the ticks as they are to give it all you have
              except what needs its own tick. You can change this later on its page.
            </p>
            <PermissionPicker
              grantable={grantable}
              value={picked}
              onChange={setPicked}
              disabled={submitting}
            />
          </fieldset>
        ) : null}
        {canAddLogin ? (
          <fieldset className="space-y-4 rounded-xl border p-4 sm:col-span-2">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox {...register('createLogin')} /> Create the owner&apos;s login now
            </label>
            {createLogin ? (
              <div className="space-y-3">
                <p className="text-sm">
                  Signs in with{' '}
                  {loginPhone || loginEmail ? (
                    <strong>{[loginPhone, loginEmail].filter(Boolean).join(' or ')}</strong>
                  ) : (
                    <span className="text-destructive">the mobile or email above (fill one in)</span>
                  )}
                </p>
                <Field
                  label="Temporary password"
                  htmlFor="r-login-pw"
                  error={err('loginPassword')}
                  hint="Share it with the owner. You and every reseller above can see it on its Account tab until the owner changes it."
                >
                  <div className="flex items-center gap-2">
                    <Input
                      id="r-login-pw"
                      className="flex-1 font-mono"
                      autoComplete="off"
                      spellCheck={false}
                      {...register('loginPassword')}
                    />
                    {loginPassword ? <CopyButton value={loginPassword} label="Copy password" /> : null}
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() =>
                        setValue('loginPassword', newPassword(), { shouldDirty: true, shouldValidate: true })
                      }
                    >
                      New
                    </Button>
                  </div>
                </Field>
                <p className="text-xs text-muted-foreground">
                  Gets the Reseller Owner role. It is created together with the reseller, or not at all.
                </p>
              </div>
            ) : null}
          </fieldset>
        ) : null}
      </div>
      <div className={dialogActions}>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={submitting}>
          {editing ? 'Save reseller' : 'Add reseller'}
        </Button>
      </div>
    </form>
  );
}

/** Small heading that splits the form into parts; spans both columns. */
function Group({ children, first }: { children: ReactNode; first?: boolean }) {
  return (
    <h3 className={cn('eyebrow sm:col-span-2', !first && 'mt-1 border-t border-divider pt-4')}>{children}</h3>
  );
}
