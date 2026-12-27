'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleCheck,
  CircleMinus,
  CircleX,
  Clock,
  Download,
  LoaderCircle,
  ShieldAlert,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CurrentSecret, useRouterSecrets } from '@/components/current-secret';
import { RouterNotReady } from '@/components/router-ready';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CopyButton, Field } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { cn } from '@/lib/utils';

type StepState = 'ok' | 'pending' | 'waiting' | 'warn' | 'fail' | 'skip';

export function StepIcon({ state, className }: { state: StepState; className?: string }) {
  const c = cn('size-4 shrink-0', className);
  switch (state) {
    case 'ok':
      return <CircleCheck className={cn(c, 'text-success-text')} aria-label="Done" />;
    case 'fail':
      return <CircleX className={cn(c, 'text-danger-text')} aria-label="Failed" />;
    case 'warn':
      return <TriangleAlert className={cn(c, 'text-warning-text')} aria-label="Warning" />;
    case 'pending':
      return <LoaderCircle className={cn(c, 'animate-spin text-primary')} aria-label="Checking" />;
    case 'waiting':
      // Passive: nothing runs until outside traffic arrives (no spinner, no polling).
      return <Clock className={cn(c, 'text-muted-foreground')} aria-label="Waiting for traffic" />;
    default:
      return <CircleMinus className={cn(c, 'text-muted-foreground')} aria-label="Not set up" />;
  }
}

/** A copyable block of RouterOS text (command or script). */
export function CodeBox({ value, label, rows = 3 }: { value: string; label: string; rows?: number }) {
  return (
    <div className="relative rounded-xl border bg-subtle">
      <textarea
        readOnly
        aria-label={label}
        value={value}
        rows={rows}
        onFocus={(e) => e.currentTarget.select()}
        className="block w-full resize-none bg-transparent p-3 pr-12 font-mono text-xs break-all outline-none"
      />
      <div className="absolute top-1 right-1">
        <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
      </div>
    </div>
  );
}

const POLL_LIMIT_MS = 30 * 60_000;

/**
 * Polls only while something is expected to change (attempt running, test CoA queued), backing off 3 s → 10 s → 30 s,
 * and stops after 30 minutes or when the dialog / page closes (F6).
 */
export const useStatus = (id: string, live: boolean, enabled = true) => {
  const started = useRef<number | null>(null);
  useEffect(() => {
    started.current = live ? Date.now() : null;
  }, [live]);
  return useQuery({
    queryKey: ['nas', id, 'setup-status'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/setup/status', { params: { path: { id } } })),
    enabled,
    refetchInterval: (q) => {
      if (!live) return false;
      if (q.state.data && !q.state.data.waiting) return false;
      const t = started.current === null ? 0 : Date.now() - started.current;
      return t > POLL_LIMIT_MS ? false : t < 120_000 ? 3000 : t < 600_000 ? 10_000 : 30_000;
    },
    refetchIntervalInBackground: false,
  });
};

/** Re-test (nas.write): API with the saved / script-made login, and a test CoA from the workers. */
export function useVerify(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { silent: true },
    mutationFn: () => unwrap(api.POST('/api/v1/nas/{id}/setup/verify', { params: { path: { id } } })),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['nas', id], exact: false }),
  });
}

/** Verify manual configuration (nas.write): read-only check over the saved API login, then a test CoA. */
export function useManualVerify(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { silent: true },
    mutationFn: () => unwrap(api.POST('/api/v1/nas/{id}/setup/manual-verify', { params: { path: { id } } })),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['nas', id], exact: false }),
  });
}

/** Cancel an obsolete automatic setup attempt (its history is kept). */
function useCancelAttempt(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { silent: true },
    mutationFn: () => unwrap(api.POST('/api/v1/nas/{id}/setup/cancel', { params: { path: { id } } })),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['nas', id], exact: false }),
  });
}

type ManualResult = NonNullable<NonNullable<ReturnType<typeof useStatus>['data']>['manual']>;
type PushResult = NonNullable<NonNullable<ReturnType<typeof useStatus>['data']>['push']>;

const KIND: Record<string, string> = {
  tls: 'no usable certificate',
  portClosed: 'nothing listens there',
  refused: 'the connection was dropped',
  timeout: 'no answer in time',
  offline: 'no answer',
  closed: 'the connection was closed',
  login: 'login refused',
};

/** What TLS ended with before the unencrypted api was used (shown and audited the same way). */
export function tlsTriedText(p: Pick<PushResult, 'tlsTried' | 'plainUsed'>): string | null {
  if (!p.tlsTried) return null;
  const why = KIND[p.tlsTried.kind] ?? p.tlsTried.kind;
  return p.plainUsed
    ? `Encrypted (api-ssl) was tried first on port ${p.tlsTried.port}: ${why}. The unencrypted api was used instead.`
    : `Encrypted (api-ssl) was tried on port ${p.tlsTried.port}: ${why}.`;
}

/** The badge for how the panel reaches the router: the unencrypted api is never called secure. */
export function TransportBadge({ tls }: { tls: boolean }) {
  return tls ? (
    <Badge tone="success">Encrypted (api-ssl)</Badge>
  ) : (
    <Badge tone="danger" title="The API login and data cross the network unencrypted">
      Unencrypted API
    </Badge>
  );
}

/** The push's result: badges, what TLS ended with, warnings and the delete-the-temporary-user advice. */
export function OneClickResult({
  p,
  retry,
}: {
  p: PushResult;
  /** Retry verify (nas.write): Verify and the second readback again, over the panel's own user. */
  retry?: { run: () => void; pending: boolean; error: string | null };
}) {
  const tried = tlsTriedText(p);
  const warnings = p.warnings.filter((w) => !(p.plainUsed && w.startsWith('Unencrypted')));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {p.outcome === 'operational' ? (
          <Badge tone="success">Set up by the panel — Operational</Badge>
        ) : p.outcome === 'not_ready' ? (
          <Badge tone="warning">Set up by the panel — Not ready</Badge>
        ) : p.outcome === 'failed' ? (
          <Badge tone="danger">One-click setup failed</Badge>
        ) : p.outcome === 'unconfirmed' ? (
          <Badge tone="warning">Not confirmed</Badge>
        ) : (
          <Badge tone="info">Confirming setup</Badge>
        )}
        {p.transport ? <TransportBadge tls={p.transport.tls} /> : null}
        <span className="text-xs text-muted-foreground">
          {new Date(p.at).toLocaleString()} · as {p.username}
        </span>
      </div>
      {p.state === 'failed' ? <p className="text-sm text-danger-text">{p.message}</p> : null}
      {p.state === 'configured' && p.confirm?.state === 'failed' && p.confirm.message ? (
        <p className="text-sm text-danger-text">{p.confirm.message}</p>
      ) : null}
      {p.outcome === 'unconfirmed' ? (
        <p className="text-sm text-warning-text">
          The router was configured, but the panel could not confirm it within 5 minutes (the test CoA or the
          second readback did not come back).
        </p>
      ) : null}
      {retry && p.state === 'configured' && (p.outcome === 'unconfirmed' || p.outcome === 'failed') ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" loading={retry.pending} onClick={retry.run}>
            Retry verify
          </Button>
          <span className="text-xs text-muted-foreground">
            Reads the router again with the panel’s own user and sends a test CoA. Your API login is not
            needed.
          </span>
          {retry.error ? <span className="text-xs text-danger-text">{retry.error}</span> : null}
        </div>
      ) : null}
      {tried ? <p className="text-xs text-muted-foreground">{tried}</p> : null}
      {p.plainUsed ? (
        <p className="flex gap-2 rounded-lg border border-danger-text/30 bg-danger-bg p-3 text-sm text-danger-text">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            The API login and router data crossed the network unencrypted. On the router, delete or disable
            the temporary admin API user you made for this setup now, and turn on api-ssl.
          </span>
        </p>
      ) : null}
      {warnings.length ? (
        <ul className="space-y-1.5 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-sm text-warning-text">
          {warnings.map((w) => (
            <li key={w} className="flex gap-2">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              {w}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The manual verification result: method, verification status and each check, apart from automatic setup. */
function ManualVerification({ m, ready }: { m: ManualResult; ready: boolean }) {
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">
          {m.source === 'api-push' ? 'Verification after one-click setup' : 'Manual configuration'}
        </span>
        {m.state === 'verified' ? (
          <Badge tone="success">
            {m.source === 'api-push' || !ready ? 'Verified' : 'Manually configured — Operational'}
          </Badge>
        ) : m.state === 'checking' ? (
          <Badge tone="info">Verifying</Badge>
        ) : (
          <Badge tone="danger">Not verified</Badge>
        )}
        <span className="text-xs text-muted-foreground">
          {new Date(m.requestedAt).toLocaleString()}
          {m.state !== 'verified' && m.lastVerifiedAt
            ? ` · last verified ${new Date(m.lastVerifiedAt).toLocaleString()}`
            : ''}
        </span>
      </div>
      <ol className="space-y-1.5">
        {m.checks.map((c) => (
          <li key={c.key} className="flex items-start gap-2.5 text-sm">
            <StepIcon state={c.state} className="mt-0.5" />
            <span>
              <span className={cn('font-medium', c.state === 'skip' && 'text-muted-foreground')}>
                {c.label}
              </span>
              <span className="block text-xs text-muted-foreground">{c.detail}</span>
            </span>
          </li>
        ))}
      </ol>
      <p className="text-xs text-muted-foreground">
        {m.message}
        {m.routerOs ? ` RouterOS ${m.routerOs}.` : ''} Read-only: nothing on the router was changed.
        {m.source === 'api-push' ? '' : ' This is not automatic onboarding.'}
      </p>
    </div>
  );
}

/** Script ran · Radius hears the router · API reachable · CoA; with what the router reported. */
export function SetupChecklist({ id, live = false }: { id: string; live?: boolean }) {
  const can = useCan();
  const [polling, setPolling] = useState(live);
  const q = useStatus(id, live || polling);
  const qc = useQueryClient();
  const verify = useVerify(id);
  const manualVerify = useManualVerify(id);
  const cancel = useCancelAttempt(id);
  const reported = q.data?.attempt?.reportedAt ?? null;
  const adopted = q.data?.attempt?.verification?.state ?? null;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    // The server verifies on its own after the report; refresh the router's other views when that changes.
    const key = `${reported}:${adopted}`;
    if (!reported || key === seen.current) return;
    seen.current = key;
    void qc.invalidateQueries({ queryKey: ['nas', id], exact: false });
  }, [reported, adopted, id, qc]);
  if (q.isError) return <p className="text-sm text-danger-text">{errorText(q.error)}</p>;
  if (!q.data) return <Skeleton className="h-40 w-full" />;
  const s = q.data;
  const d = s.discovered;
  return (
    <div className="space-y-3">
      <RouterNotReady id={id} ready={s.ready} canWrite={can('nas.write')} />
      <ol className="space-y-2">
        {s.steps.map((st) => (
          <li key={st.key} className="flex items-start gap-2.5 text-sm">
            <StepIcon state={st.state} className="mt-0.5" />
            <span>
              <span className={cn('font-medium', st.state === 'skip' && 'text-muted-foreground')}>
                {st.label}
              </span>
              {st.detail ? (
                <span className="block text-xs text-muted-foreground">
                  {st.key === 'radius' && st.state === 'ok' && st.detail.startsWith('Last packet ')
                    ? `Last packet ${new Date(st.detail.slice(12)).toLocaleString()}`
                    : st.detail}
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
      {s.push ? (
        <div className="space-y-2 rounded-lg border p-3">
          <p className="text-sm font-medium">One-click setup</p>
          <OneClickResult
            p={s.push}
            {...(can('nas.write')
              ? {
                  retry: {
                    run: () => {
                      setPolling(true);
                      manualVerify.mutate();
                    },
                    pending: manualVerify.isPending,
                    error: manualVerify.error ? errorText(manualVerify.error) : null,
                  },
                }
              : {})}
          />
        </div>
      ) : null}
      {s.manual ? <ManualVerification m={s.manual} ready={s.ready?.ok !== false} /> : null}
      {s.configured && !s.done ? (
        <p className="text-sm text-success-text">
          The router is set up. Radius readiness shows once the first customer connects.
        </p>
      ) : null}
      {s.attempt?.verification && s.attempt.verification.state !== 'done' && !s.attempt.superseded ? (
        <p className="text-xs text-muted-foreground">
          {s.attempt.verification.state === 'failed'
            ? `Automatic check stopped after ${s.attempt.verification.tries} tries: ${s.attempt.verification.message ?? ''}`
            : s.attempt.state === 'issued' || s.attempt.state === 'downloaded'
              ? 'The panel checks the router every few minutes until this setup shows up there (also after a file upload).'
              : `Checking the router automatically${s.attempt.verification.tries ? ` (try ${s.attempt.verification.tries + 1})` : ''}…`}
        </p>
      ) : null}
      {s.warnings.length ? (
        <ul className="space-y-1.5 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-sm text-warning-text">
          {s.warnings.map((w) => (
            <li key={w} className="flex gap-2">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              {w}
            </li>
          ))}
        </ul>
      ) : null}
      {d ? (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {d.identity ? <span>{d.identity}</span> : null}
          {d.board ? <span>{d.board}</span> : null}
          {d.version ? <span>RouterOS {d.version}</span> : null}
          <span>{d.pools.length} IP pools</span>
          {d.pppoeInterfaces.length ? <span>PPPoE on {d.pppoeInterfaces.join(', ')}</span> : null}
        </p>
      ) : null}
      {can('nas.write') ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={verify.isPending}
            onClick={() => {
              setPolling(true);
              verify.mutate();
            }}
          >
            Re-test router
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={manualVerify.isPending}
            title="For a router configured by hand: reads its RADIUS, PPP AAA and CoA settings with the saved API login and sends a harmless test CoA. Changes nothing on the router."
            onClick={() => {
              setPolling(true);
              manualVerify.mutate();
            }}
          >
            Verify manual configuration
          </Button>
          {s.attempt && s.attempt.state !== 'confirmed' && s.attempt.state !== 'cancelled' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={cancel.isPending}
              title="Stops this automatic setup attempt (its link and automatic checks). Its history is kept."
              onClick={() => cancel.mutate()}
            >
              Cancel setup attempt
            </Button>
          ) : null}
          <span className="text-xs text-muted-foreground">
            Re-test is troubleshooting only: the panel checks by itself after setup.
          </span>
          {verify.error ? <span className="text-xs text-danger-text">{errorText(verify.error)}</span> : null}
          {manualVerify.error ? (
            <span className="text-xs text-danger-text">{errorText(manualVerify.error)}</span>
          ) : null}
          {cancel.error ? <span className="text-xs text-danger-text">{errorText(cancel.error)}</span> : null}
          {verify.data?.api?.promoted ? (
            <span className="text-xs text-success-text">The login the setup created is now in use.</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const HOTSPOT_HINT = 'Hotspot customers log in through Radius on these.';
const DHCP_HINT = 'These hand out leases only to MACs registered as Static IP customers.';

function NameChoice({
  label,
  hint,
  found,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  found: string[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const [typed, setTyped] = useState(value.filter((v) => !found.includes(v)).join(', '));
  const toggle = (n: string, on: boolean) => onChange(on ? [...value, n] : value.filter((x) => x !== n));
  if (found.length)
    return (
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">{label}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {found.map((n) => (
            <label key={n} className="flex items-center gap-2 font-mono text-xs">
              <input
                type="checkbox"
                checked={value.includes(n)}
                onChange={(e) => toggle(n, e.target.checked)}
              />
              {n}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </fieldset>
    );
  return (
    <Field label={label} hint={`${hint} Comma separated; the router reports its list after the first run.`}>
      <Input
        value={typed}
        placeholder="none"
        onChange={(e) => {
          setTyped(e.target.value);
          onChange(
            e.target.value
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean),
          );
        }}
      />
    </Field>
  );
}

function useCountdown(until: string | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return null;
  const left = Math.max(0, new Date(until).getTime() - now);
  return {
    left,
    text: `${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, '0')}`,
  };
}

/**
 * RouterOS v6 guided setup: step-by-step commands (nothing downloaded, so no trusted CA needed), then manual
 * verification with the login the commands create. Nothing is marked configured until that verification passes.
 */
function GuidedV6Setup({
  id,
  saved,
  found,
}: {
  id: string;
  saved: { allowPlainApi: boolean; restrictApiService: boolean } | undefined;
  found: { hotspotProfiles: string[]; dhcpServers: string[] } | null;
}) {
  const [hotspots, setHotspots] = useState<string[]>([]);
  const [dhcp, setDhcp] = useState<string[]>([]);
  const [plain, setPlain] = useState<boolean | null>(null);
  const [restrict, setRestrict] = useState<boolean | null>(null);
  const [port, setPort] = useState('');
  const allowPlain = plain ?? saved?.allowPlainApi ?? false;
  const limit = restrict ?? saved?.restrictApiService ?? false;
  const apiPort = /^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535 ? +port : null;
  const gen = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/nas/{id}/setup/guided', {
          params: { path: { id } },
          body: {
            allowPlainApi: allowPlain,
            restrictApiService: limit,
            ...(apiPort ? { apiPort } : {}),
            hotspotProfiles: hotspots,
            dhcpServers: dhcp,
          },
        }),
      ),
  });
  const g = gen.data;
  if (g)
    return (
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          Paste each block into the router terminal (Winbox → <strong>New Terminal</strong>, or SSH), one at a
          time, and read what it prints. Every block is safe to paste again. The first and last only read.
        </p>
        {g.warnings.map((w) => (
          <p
            key={w}
            className="flex gap-2 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-warning-text"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {w}
          </p>
        ))}
        <ol className="space-y-4">
          {g.steps.map((s, i) => (
            <li key={s.key} className="space-y-1.5">
              <p className="flex flex-wrap items-center gap-2 font-medium">
                {i + 1}. {s.title}
                {s.readOnly ? <Badge tone="info">Read-only</Badge> : null}
              </p>
              <p className="text-xs text-muted-foreground">{s.detail}</p>
              <CodeBox
                value={s.command}
                label={`Step ${i + 1} commands`}
                rows={Math.min(8, s.command.split('\n').length)}
              />
            </li>
          ))}
        </ol>
        <div className="rounded-xl border p-3">
          <p className="mb-1 flex items-center gap-2 font-medium">
            <SquareTerminal className="size-4" /> Verify
          </p>
          <p className="mb-2 text-xs text-muted-foreground">
            After the last block, press <strong>Verify manual configuration</strong>. The panel logs in as{' '}
            <code>{g.login.username}</code> ({g.login.tls ? 'api-ssl' : 'api, unencrypted'}, port{' '}
            {g.login.port}
            ), reads the settings back and sends a harmless test CoA. Configuration, API, Radius traffic and
            CoA are shown separately below; the router is operational only when every check passes.
          </p>
          <SetupChecklist id={id} live />
        </div>
      </div>
    );
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        RouterOS v6 cannot check the panel’s certificate, so the one-line download fails there. Guided setup
        gives the same settings as commands to paste step by step: nothing is downloaded.
      </p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={allowPlain} onChange={(e) => setPlain(e.target.checked)} />
        Allow the unencrypted api (password and data readable on the network path)
      </label>
      {!allowPlain ? (
        <p className="pl-6 text-xs text-muted-foreground">
          api-ssl is used; if it has no certificate the commands make a self-signed one.
        </p>
      ) : null}
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={limit} onChange={(e) => setRestrict(e.target.checked)} />
        Limit the router API to the panel (a service open to every address gets the panel’s IPs only)
      </label>
      <Field
        label="API port on the router"
        hint={`Leave empty for the standard ${allowPlain ? '8728 (api)' : '8729 (api-ssl)'}.`}
        error={port && !apiPort ? '1–65535' : undefined}
      >
        <Input
          value={port}
          inputMode="numeric"
          placeholder="standard"
          onChange={(e) => setPort(e.target.value.trim())}
        />
      </Field>
      <NameChoice
        label="Hotspot profiles"
        hint={HOTSPOT_HINT}
        found={found?.hotspotProfiles ?? []}
        value={hotspots}
        onChange={setHotspots}
      />
      <NameChoice
        label="DHCP servers for Static IP customers"
        hint={DHCP_HINT}
        found={found?.dhcpServers ?? []}
        value={dhcp}
        onChange={setDhcp}
      />
      {gen.error ? <p className="text-danger-text">{errorText(gen.error)}</p> : null}
      <Button
        className="w-full"
        loading={gen.isPending}
        disabled={!!port && !apiPort}
        onClick={() => gen.mutate()}
      >
        <SquareTerminal /> Get the guided setup commands
      </Button>
    </div>
  );
}

/**
 * Router setup by RouterOS version: v6 gets the guided commands, v7 (or unknown) the one-line install. Unknown and
 * v6 can switch; v7 has no guided setup.
 */
export function SetupInstall({ id, reason }: { id: string; reason?: 'new' | 'rotated' | 'repair' }) {
  const status = useStatus(id, false);
  const [mode, setMode] = useState<'auto' | 'guided' | null>(null);
  if (status.isError) return <OneLineInstall id={id} reason={reason} />;
  if (!status.data) return <Skeleton className="h-40 w-full" />;
  const ros = status.data.routerOsVersion;
  const current = mode ?? (ros === '6' ? 'guided' : 'auto');
  return (
    <div className="space-y-3">
      {ros !== '7' ? (
        <div className="flex flex-wrap gap-2 text-sm" role="group" aria-label="Setup method">
          <Button
            type="button"
            size="sm"
            variant={current === 'guided' ? 'default' : 'outline'}
            aria-pressed={current === 'guided'}
            onClick={() => setMode('guided')}
          >
            Guided commands (RouterOS v6)
          </Button>
          <Button
            type="button"
            size="sm"
            variant={current === 'auto' ? 'default' : 'outline'}
            aria-pressed={current === 'auto'}
            onClick={() => setMode('auto')}
          >
            One-line install (RouterOS v7)
          </Button>
        </div>
      ) : null}
      {current === 'guided' ? (
        <GuidedV6Setup id={id} saved={status.data.options} found={status.data.discovered} />
      ) : (
        <OneLineInstall id={id} reason={reason} />
      )}
    </div>
  );
}

/**
 * One-line install: options → command to paste into the router terminal → live checklist.
 * Used right after adding a router, after a new secret, and for "Set up again".
 */
function OneLineInstall({ id, reason }: { id: string; reason?: 'new' | 'rotated' | 'repair' }) {
  const secrets = useRouterSecrets(id);
  const status = useStatus(id, false);
  const found = status.data?.discovered;
  const saved = status.data?.options;
  const [opts, setOpts] = useState<{
    hotspotProfiles: string[];
    dhcpServers: string[];
    strictExpired: boolean;
    createApiUser: boolean;
    apiTls: boolean;
    allowPlainApi: boolean;
    restrictApiService: boolean;
    managePools: boolean;
    fallbackIp: string;
    fallbackSecret: string;
    fallbackAuthPort: string;
    fallbackAcctPort: string;
  } | null>(null);
  const o = useMemo(
    () =>
      opts ?? {
        hotspotProfiles: saved?.hotspotProfiles ?? [],
        dhcpServers: saved?.dhcpServers ?? [],
        strictExpired: saved?.strictExpired ?? false,
        createApiUser: saved?.createApiUser ?? true,
        apiTls: saved?.apiTls ?? true,
        allowPlainApi: saved?.allowPlainApi ?? false,
        restrictApiService: saved?.restrictApiService ?? false,
        managePools: saved?.managePools ?? false,
        fallbackIp: saved?.fallbackIp ?? '',
        fallbackSecret: '',
        fallbackAuthPort: String(saved?.fallbackAuthPort ?? 1812),
        fallbackAcctPort: String(saved?.fallbackAcctPort ?? 1813),
      },
    [opts, saved],
  );
  const set = (p: Partial<typeof o>) => setOpts({ ...o, ...p });
  const fallbackNeedsSecret = !!o.fallbackIp && o.fallbackIp !== saved?.fallbackIp && !o.fallbackSecret;
  const port = (v: string) => (/^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535 ? +v : null);
  const badFallbackPort = !!o.fallbackIp && (!port(o.fallbackAuthPort) || !port(o.fallbackAcctPort));
  const issue = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/nas/{id}/setup', {
          params: { path: { id } },
          body: {
            hotspotProfiles: o.hotspotProfiles,
            dhcpServers: o.dhcpServers,
            strictExpired: o.strictExpired,
            createApiUser: o.createApiUser,
            apiTls: o.apiTls,
            allowPlainApi: o.allowPlainApi,
            restrictApiService: o.restrictApiService,
            managePools: o.managePools,
            // Every fallback change is sent; the server keeps the saved secret only for the same IP (F11).
            ...(o.fallbackIp
              ? {
                  fallback: {
                    ip: o.fallbackIp,
                    ...(o.fallbackSecret ? { secret: o.fallbackSecret } : {}),
                    authPort: port(o.fallbackAuthPort) ?? 1812,
                    acctPort: port(o.fallbackAcctPort) ?? 1813,
                  },
                }
              : saved?.fallbackIp
                ? { fallback: null }
                : {}),
          },
        }),
      ),
  });
  const r = issue.data;
  const clock = useCountdown(r?.expiresAt);
  const expired = !!clock && clock.left === 0;
  const download = () => {
    if (!r) return;
    const url = URL.createObjectURL(new Blob([r.script], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: r.fileName });
    a.click();
    // Revoking at once can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  if (r && !expired)
    return (
      <div className="space-y-4 text-sm">
        <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
          <li>
            On the router open a terminal: Winbox → <strong>New Terminal</strong>, or SSH.
          </li>
          <li>
            Paste this one line and press Enter. The router checks the panel’s certificate, downloads the
            setup, runs it and deletes the file (also if it fails).
          </li>
        </ol>
        {r.warnings.map((w) => (
          <p
            key={w}
            className="flex gap-2 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-warning-text"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {w}
          </p>
        ))}
        <CodeBox value={r.command} label="Command" />
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Works once, for {clock?.text ?? '15:00'}.</span>
          <Button type="button" variant="ghost" size="sm" onClick={download}>
            <Download /> “Certificate not trusted”? Get the file
          </Button>
        </p>
        <details className="space-y-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            Using the file instead (RouterOS v6, routers without a CA store)
          </summary>
          <p className="mt-1">
            Drag <code>{r.fileName}</code> into Winbox → Files, then run this. It deletes the file whether the
            import worked or not:
          </p>
          <CodeBox value={r.importCommand} label="Import command" rows={2} />
          <p>
            A power cut or reboot during the import can leave the file (it holds the Radius secret). Remove
            leftovers with:
          </p>
          <CodeBox value={r.cleanupCommand} label="Cleanup command" rows={1} />
        </details>
        <div className="rounded-xl border p-3">
          <p className="mb-2 flex items-center gap-2 font-medium">
            <SquareTerminal className="size-4" /> Live check
          </p>
          <SetupChecklist id={id} live />
        </div>
      </div>
    );

  return (
    <div className="space-y-4 text-sm">
      {reason === 'rotated' ? (
        <p className="rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-warning-text">
          Logins from this router fail until it has the new secret. Run the setup on it now.
        </p>
      ) : reason === 'new' ? (
        <p className="text-muted-foreground">
          The panel fills in the secret, Radius address and ports, and makes a read-only login for live
          graphs. You paste one line into the router.
        </p>
      ) : expired ? (
        <p className="text-muted-foreground">That command expired. Create a new one.</p>
      ) : null}
      <details className="rounded-xl border p-3" open={!!found}>
        <summary className="cursor-pointer font-medium">Options</summary>
        <div className="mt-3 space-y-3">
          <NameChoice
            label="Hotspot profiles"
            hint={HOTSPOT_HINT}
            found={found?.hotspotProfiles ?? []}
            value={o.hotspotProfiles}
            onChange={(v) => set({ hotspotProfiles: v })}
          />
          <NameChoice
            label="DHCP servers for Static IP customers"
            hint={DHCP_HINT}
            found={found?.dhcpServers ?? []}
            value={o.dhcpServers}
            onChange={(v) => set({ dhcpServers: v })}
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={o.createApiUser}
              onChange={(e) => set({ createApiUser: e.target.checked })}
            />
            Live graphs: create a read-only login for the panel
          </label>
          {o.createApiUser ? (
            <div className="space-y-2 pl-6">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={o.apiTls}
                  onChange={(e) => set({ apiTls: e.target.checked })}
                />
                Encrypt it: api-ssl with a self-signed certificate (an existing certificate is kept)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={o.allowPlainApi}
                  onChange={(e) => set({ allowPlainApi: e.target.checked })}
                />
                Allow the unencrypted api (password and data readable on the network path)
              </label>
              {o.allowPlainApi ? (
                <p className="text-xs text-warning-text">
                  Only for routers that cannot run api-ssl. The panel still prefers api-ssl when it works.
                </p>
              ) : null}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={o.restrictApiService}
                  onChange={(e) => set({ restrictApiService: e.target.checked })}
                />
                Limit the router API to the panel (api / api-ssl open to every address get the panel’s IPs
                only)
              </label>
              {o.restrictApiService ? (
                <p className="text-xs text-warning-text">
                  Other API tools stop working from other addresses. Services that already have an address
                  list keep it (the panel’s IPs are added). Winbox and SSH are not changed.
                </p>
              ) : null}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={o.managePools}
                  onChange={(e) => set({ managePools: e.target.checked })}
                />
                Let the panel manage IP pools (the panel’s API login may also change settings)
              </label>
              {o.managePools ? (
                <p className="text-xs text-muted-foreground">
                  IP pools saved under this router’s IP pools tab are then created and updated on the router
                  automatically. Off: you paste the pool commands yourself. Needs api-ssl: with the
                  unencrypted api the login stays read-only.
                </p>
              ) : null}
            </div>
          ) : null}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={o.strictExpired}
              onChange={(e) => set({ strictExpired: e.target.checked })}
            />
            Expired customers reach only the pay page (otherwise: slow speed, web opens the pay page)
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Old Radius as fallback (migration)"
              hint="Answers only when ours does not. Empty = none."
            >
              <Input
                value={o.fallbackIp}
                placeholder="IP address"
                inputMode="decimal"
                onChange={(e) => set({ fallbackIp: e.target.value.trim() })}
              />
            </Field>
            {o.fallbackIp ? (
              <Field
                label="Its secret"
                hint={
                  saved?.fallbackIp === o.fallbackIp ? (
                    <>
                      Leave empty to keep the saved one.
                      <CurrentSecret
                        label="Saved"
                        missing="Not saved"
                        load={() => secrets().then((s) => s.fallbackSecret)}
                      />
                    </>
                  ) : (
                    'Required for a new IP.'
                  )
                }
              >
                <Input
                  value={o.fallbackSecret}
                  type="password"
                  autoComplete="off"
                  onChange={(e) => set({ fallbackSecret: e.target.value })}
                />
              </Field>
            ) : null}
            {o.fallbackIp ? (
              <>
                <Field
                  label="Its auth port"
                  hint="UDP, usually 1812"
                  error={port(o.fallbackAuthPort) ? undefined : '1–65535'}
                >
                  <Input
                    value={o.fallbackAuthPort}
                    inputMode="numeric"
                    onChange={(e) => set({ fallbackAuthPort: e.target.value.trim() })}
                  />
                </Field>
                <Field
                  label="Its accounting port"
                  hint="UDP, usually 1813"
                  error={port(o.fallbackAcctPort) ? undefined : '1–65535'}
                >
                  <Input
                    value={o.fallbackAcctPort}
                    inputMode="numeric"
                    onChange={(e) => set({ fallbackAcctPort: e.target.value.trim() })}
                  />
                </Field>
              </>
            ) : null}
          </div>
        </div>
      </details>
      {issue.error ? <p className="text-danger-text">{errorText(issue.error)}</p> : null}
      <Button
        className="w-full"
        loading={issue.isPending}
        disabled={fallbackNeedsSecret || badFallbackPort}
        onClick={() => issue.mutate()}
      >
        <SquareTerminal /> Get the install command
      </Button>
    </div>
  );
}

export function RemoveFromRouter({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ['nas', id, 'remove-script'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/setup/remove-script', { params: { path: { id } } })),
    staleTime: Infinity,
  });
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        Paste into the router terminal. It removes the Radius servers, firewall rules, walled garden and the
        panel’s login. PPPoE keeps working with local secrets only.
      </p>
      {q.data ? (
        <CodeBox value={q.data.script} label="Remove script" rows={10} />
      ) : (
        <Skeleton className="h-40 w-full" />
      )}
      {q.isError ? <p className="text-danger-text">{errorText(q.error)}</p> : null}
    </div>
  );
}

/**
 * Router list: how the router works (operational) and, apart from that, the latest setup attempt by evidence. A new
 * setup link never turns a working router into "Needs setup"; an issued link is not "running" (F6, CHR-005).
 */
export function SetupBadge({
  n,
}: {
  n: {
    status: string;
    radiusId: number | null;
    setupCompletedAt: string | null;
    setupAttempt:
      | 'none'
      | 'issued'
      | 'downloaded'
      | 'ran'
      | 'reported'
      | 'confirmed'
      | 'failed'
      | 'expired'
      | 'cancelled';
    setupAttemptSuperseded: boolean;
    configMethod: 'automatic' | 'manual' | 'none';
    manualVerification: 'none' | 'checking' | 'verified' | 'failed';
    oneClick: 'none' | 'confirming' | 'operational' | 'not_ready' | 'failed' | 'unconfirmed';
    ready: { ok: boolean; reason: string } | null;
    apiUnencrypted: boolean;
    lastSeenAt: string | null;
    apiHealth: { ok: boolean } | null;
  };
}) {
  const manual = n.configMethod === 'manual' || n.manualVerification !== 'none';
  const notReady = n.ready?.ok === false ? n.ready : null;
  const op =
    n.status === 'disabled' ? (
      <Badge tone="danger">Disabled</Badge>
    ) : n.radiusId == null ? (
      <Badge title="Waiting for the sync worker">Syncing</Badge>
    ) : notReady ? (
      <Badge tone="danger" title={notReady.reason}>
        Not ready
      </Badge>
    ) : n.lastSeenAt ? (
      <Badge tone="success">Active</Badge>
    ) : n.setupCompletedAt || n.configMethod === 'manual' ? (
      <Badge tone="info" title="Set up; no Radius packet yet">
        No traffic yet
      </Badge>
    ) : n.apiHealth?.ok ? (
      <Badge tone="info" title="The panel reaches the router, but its setup is not confirmed">
        Reachable, not confirmed
      </Badge>
    ) : (
      <Badge tone="warning" title="Run the one-line setup on the router">
        Needs setup
      </Badge>
    );
  const attempt: Record<string, [string, 'info' | 'warning' | 'danger', string] | null> = {
    none: null,
    confirmed: null,
    reported: ['Confirming', 'info', 'Reported back; the panel is reading its settings back from the router'],
    failed: [
      'Setup failed',
      'danger',
      'A critical part (RADIUS, PPP AAA, CoA) is not as the setup configures it',
    ],
    issued: ['Link issued', 'info', 'Not used yet'],
    downloaded: ['Waiting for router', 'info', 'Downloaded; waiting for its report'],
    ran: ['Ran, no report', 'warning', 'Its RADIUS entries are on the router; the report never arrived'],
    expired: n.setupCompletedAt
      ? null
      : ['Setup not completed', 'warning', 'The last link was not confirmed'],
    cancelled: null,
  };
  // A cancelled attempt, or one older than a manual verification, is history only.
  const a = n.status === 'disabled' || n.setupAttemptSuperseded ? null : attempt[n.setupAttempt];
  const oneClick: Record<
    typeof n.oneClick,
    [string, 'success' | 'info' | 'warning' | 'danger', string] | null
  > = {
    none: null,
    // The first badge says it, with the reason.
    not_ready: null,
    operational: [
      'Set up by the panel — Operational',
      'success',
      'Configured by one-click setup; settings read back, test CoA answered and confirmed a minute later',
    ],
    confirming: [
      'Confirming setup',
      'info',
      'One-click setup ran; verification or the second readback is to come',
    ],
    failed: ['One-click setup failed', 'danger', 'Open the router to see which step failed'],
    unconfirmed: [
      'Setup not confirmed',
      'warning',
      'Configured, but not confirmed within 5 minutes: open the router and Retry verify',
    ],
  };
  const m: [string, 'success' | 'info' | 'warning' | 'danger', string] | null =
    n.status === 'disabled'
      ? null
      : n.oneClick !== 'none'
        ? oneClick[n.oneClick]
        : !manual
          ? null
          : n.manualVerification === 'verified'
            ? notReady
              ? null
              : [
                  'Manually configured — Operational',
                  'success',
                  'Configured by hand; RADIUS, PPP AAA and CoA settings read back and an authenticated test CoA answered',
                ]
            : n.manualVerification === 'checking'
              ? ['Verifying manual configuration', 'info', 'Waiting for the router to answer the test CoA']
              : ['Manual verification failed', 'danger', 'Open the router to see which check failed'];
  return (
    <span className="flex flex-wrap gap-1">
      {op}
      {m ? (
        <Badge tone={m[1]} title={m[2]}>
          {m[0]}
        </Badge>
      ) : null}
      {a ? (
        <Badge tone={a[1]} title={a[2]}>
          {a[0]}
        </Badge>
      ) : null}
      {n.apiUnencrypted && n.status !== 'disabled' ? (
        <Badge tone="danger" title="The panel reaches this router over the unencrypted api">
          Unencrypted API
        </Badge>
      ) : null}
    </span>
  );
}
