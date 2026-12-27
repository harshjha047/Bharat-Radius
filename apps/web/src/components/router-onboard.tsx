'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useRadiusTarget } from '@/components/radius-target';
import { RouterNotReady } from '@/components/router-ready';
import { RouterServices } from '@/components/router-services';
import { OneClickResult, StepIcon, useManualVerify, useStatus } from '@/components/router-setup';
import { Button } from '@/components/ui/button';
import { dialogActions } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/ui/misc';
import { api, errorText, unwrap } from '@/lib/api';
import { applyServerErrors } from '@/lib/forms';

const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const hasControl = (s: string) => Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const schema = z.object({
  name: z.string().trim().min(1, 'Required').max(64),
  ip: z.string().trim().regex(ipv4, 'IPv4 address the router sends Radius from'),
  username: z
    .string()
    .min(1, 'Required')
    .max(64)
    .refine((u) => !hasControl(u), 'No control characters'),
  password: z.string().min(1, 'Required').max(128),
  port: z.string().regex(/^(\d{1,5})?$/, 'Port number, or leave empty'),
});
type Values = z.infer<typeof schema>;

type Status = NonNullable<ReturnType<typeof useStatus>['data']>;

type StepState = 'ok' | 'pending' | 'warn' | 'fail' | 'skip';
export interface OnboardStep {
  key: 'add' | 'push' | 'verify' | 'confirm';
  label: string;
  state: StepState;
  detail: string | null;
}

/**
 * The four stages an engineer sees: router added · connected and configured · verified (readback and test CoA) ·
 * confirmed by the second readback. `busy` marks the stage the browser is waiting on.
 */
export function onboardSteps(
  o: { routerId: string | null; busy: 'add' | 'push' | null },
  s: Pick<Status, 'push' | 'manual'> | undefined,
): OnboardStep[] {
  const p = s?.push ?? null;
  const m = s?.manual && p && s.manual.requestedAt >= p.at ? s.manual : null;
  const configured = p?.state === 'configured';
  // Open steps are shown as not confirmed once the 5 minutes are up (never spinning for ever).
  const open: StepState = p?.outcome === 'unconfirmed' ? 'warn' : 'pending';
  // The router took the setup but the panel's own user could not log in afterwards.
  const ownLoginFailed = p?.state === 'failed' && p.failedStep === 'readback';
  return [
    {
      key: 'add',
      label: 'Router added to the panel',
      state: o.routerId ? 'ok' : o.busy === 'add' ? 'pending' : 'skip',
      detail: null,
    },
    {
      key: 'push',
      label: 'Connected and configured',
      state:
        o.busy === 'push'
          ? 'pending'
          : configured || ownLoginFailed
            ? 'ok'
            : p?.state === 'failed'
              ? 'fail'
              : 'skip',
      detail:
        o.busy === 'push'
          ? 'Logging in with your API user and setting up RADIUS, PPP AAA and CoA (up to 45 s).'
          : p
            ? [p.routerOs ? `RouterOS ${p.routerOs}` : null, p.transport?.security ?? null]
                .filter(Boolean)
                .join(' · ') || null
            : null,
    },
    {
      key: 'verify',
      label: 'Verified: settings read back, test CoA answered',
      state:
        o.busy === 'push' || !p
          ? 'skip'
          : ownLoginFailed
            ? 'fail'
            : !configured
              ? 'skip'
              : m?.state === 'verified'
                ? 'ok'
                : m?.state === 'failed'
                  ? 'fail'
                  : open,
      detail: configured && m && m.state !== 'verified' ? m.message || null : null,
    },
    {
      key: 'confirm',
      label: 'Confirmed again after a minute',
      state:
        o.busy === 'push' || !configured
          ? 'skip'
          : p.confirm?.state === 'ok'
            ? 'ok'
            : p.confirm?.state === 'failed'
              ? 'fail'
              : open,
      detail:
        o.busy !== 'push' && configured
          ? (p.confirm?.message ?? 'The panel reads the router back once more.')
          : null,
    },
  ];
}

/**
 * One-click add (MikroTik): name, IP, the engineer's API user and password, port under More. The panel adds the
 * router, logs in once, configures and verifies it. The password stays in this form's memory only and is cleared
 * once the setup ran.
 */
export function RouterOnboard({
  onOpen,
  onClassic,
  onCancel,
}: {
  onOpen: (id: string) => void;
  onClassic: () => void;
  onCancel: () => void;
}) {
  const qc = useQueryClient();
  const target = useRadiusTarget().data;
  const [routerId, setRouterId] = useState<string | null>(null);
  const [busy, setBusy] = useState<'add' | 'push' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [ran, setRan] = useState(false);
  const {
    register,
    handleSubmit,
    setError,
    setValue,
    formState: { errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', ip: '', username: '', password: '', port: '' },
  });
  // Polls while the server still expects a change (Verify's test CoA, the second readback); stops by itself.
  const status = useStatus(routerId ?? '', ran, !!routerId && ran);
  const retry = useManualVerify(routerId ?? '');
  const err = (k: keyof Values) => errors[k]?.message;
  const submit = handleSubmit(async (v) => {
    setFailure(null);
    let id = routerId;
    try {
      if (!id) {
        setBusy('add');
        const n = await unwrap(api.POST('/api/v1/nas', { body: { name: v.name, ip: v.ip } }));
        id = n.id;
        setRouterId(id);
        void qc.invalidateQueries({ queryKey: ['nas'] });
      }
      setBusy('push');
      await unwrap(
        api.POST('/api/v1/nas/{id}/setup/push', {
          params: { path: { id } },
          body: { username: v.username, password: v.password, ...(v.port ? { port: Number(v.port) } : {}) },
        }),
      );
      // The router has its own user now: the engineer's password is not needed any more.
      setValue('password', '');
    } catch (e) {
      if (!id) applyServerErrors((p, o) => setError(p as keyof Values, o), e);
      setFailure(errorText(e));
    } finally {
      setBusy(null);
      if (id) {
        setRan(true);
        void qc.invalidateQueries({ queryKey: ['nas', id], exact: false });
      }
    }
  });
  const s = status.data;
  const steps = onboardSteps({ routerId, busy }, s);
  const configured = s?.push?.state === 'configured';
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="rounded-lg border bg-subtle p-3 text-sm">
        <p className="font-medium">On the router first</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-muted-foreground">
          <li>
            Allow the panel{' '}
            {target?.apiSourceIps.length ? (
              <span className="font-mono">{target.apiSourceIps.join(', ')}</span>
            ) : (
              'address'
            )}{' '}
            in IP → Services → api-ssl (or api) → Available From, and in the firewall.
          </li>
          <li>Make an API user in a group with the api, read, write and policy rights.</li>
        </ol>
        <p className="mt-1 text-xs text-muted-foreground">
          The panel uses this login once to set the router up and does not keep it. It makes its own user,
          limited to its own addresses: read-only, or allowed to change settings when the router answers
          encrypted (api-ssl).
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor="o-name" error={err('name')}>
          <Input id="o-name" placeholder="e.g. POP-1 CCR1036" disabled={!!routerId} {...register('name')} />
        </Field>
        <Field
          label="Router IP"
          htmlFor="o-ip"
          error={err('ip')}
          hint="The public IP Radius packets come from."
        >
          <Input id="o-ip" inputMode="decimal" disabled={!!routerId} {...register('ip')} />
        </Field>
        <Field label="API user name" htmlFor="o-user" error={err('username')}>
          <Input id="o-user" autoComplete="off" spellCheck={false} {...register('username')} />
        </Field>
        <Field label="API password" htmlFor="o-pw" error={err('password')}>
          <Input id="o-pw" type="password" autoComplete="new-password" {...register('password')} />
        </Field>
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">More</summary>
        <div className="mt-3 max-w-xs">
          <Field
            label="API port"
            htmlFor="o-port"
            error={err('port')}
            hint="Leave empty: encrypted 8729 is tried first, then 8728."
          >
            <Input id="o-port" inputMode="numeric" {...register('port')} />
          </Field>
        </div>
      </details>
      {routerId || busy ? (
        <ol className="space-y-2" aria-live="polite">
          {steps.map((st) => (
            <li key={st.key} className="flex items-start gap-2.5 text-sm">
              <StepIcon state={st.state} className="mt-0.5" />
              <span>
                <span className={st.state === 'skip' ? 'text-muted-foreground' : 'font-medium'}>
                  {st.label}
                </span>
                {st.detail ? <span className="block text-xs text-muted-foreground">{st.detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {failure ? (
        <p
          role="alert"
          className="rounded-lg border border-danger-text/30 bg-danger-bg p-3 text-sm text-danger-text"
        >
          {failure}
          {routerId ? ' The router is added: fix the cause and submit again (nothing is duplicated).' : ''}
        </p>
      ) : null}
      {s?.push && !failure && !busy ? (
        <OneClickResult
          p={s.push}
          retry={{
            run: () => retry.mutate(),
            pending: retry.isPending,
            error: retry.error ? errorText(retry.error) : null,
          }}
        />
      ) : null}
      {routerId && configured && !busy ? (
        <>
          <RouterNotReady id={routerId} ready={s?.ready ?? null} canWrite />
          <RouterServices id={routerId} />
        </>
      ) : null}
      <div className={dialogActions}>
        <Button type="button" variant="ghost" onClick={onClassic} disabled={!!routerId || !!busy}>
          Other vendor, or add without connecting
        </Button>
        {routerId ? (
          <Button type="button" variant="outline" onClick={() => onOpen(routerId)}>
            Open router
          </Button>
        ) : (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
        {configured ? null : (
          <Button type="submit" loading={!!busy}>
            {routerId ? 'Set up again' : 'Add and set up'}
          </Button>
        )}
      </div>
    </form>
  );
}
