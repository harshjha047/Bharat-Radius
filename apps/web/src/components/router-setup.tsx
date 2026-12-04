'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleCheck,
  CircleMinus,
  CircleX,
  Download,
  LoaderCircle,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CopyButton, Field } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText, unwrap } from '@/lib/api';
import { cn } from '@/lib/utils';

type StepState = 'ok' | 'pending' | 'warn' | 'fail' | 'skip';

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
      return <LoaderCircle className={cn(c, 'animate-spin text-primary')} aria-label="Waiting" />;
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

const useStatus = (id: string, live: boolean) =>
  useQuery({
    queryKey: ['nas', id, 'setup-status'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/setup/status', { params: { path: { id } } })),
    // Poll while the install is running; stop once Radius has heard the router.
    refetchInterval: (q) => (live && !q.state.data?.done ? 3000 : false),
    refetchIntervalInBackground: false,
  });

/** Script ran · Radius hears the router · API reachable · CoA; with what the router reported. */
export function SetupChecklist({ id, live = false }: { id: string; live?: boolean }) {
  const q = useStatus(id, live);
  const qc = useQueryClient();
  const reported = q.data?.setup?.reportedAt;
  useEffect(() => {
    // The report changes the router's API login, version and dashboard ports.
    if (reported) void qc.invalidateQueries({ queryKey: ['nas', id], exact: false });
  }, [reported, id, qc]);
  if (q.isError) return <p className="text-sm text-danger-text">{errorText(q.error)}</p>;
  if (!q.data) return <Skeleton className="h-40 w-full" />;
  const s = q.data;
  const d = s.discovered;
  return (
    <div className="space-y-3">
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
                    : st.key === 'script' && st.state === 'ok' && reported
                      ? `Reported back ${new Date(reported).toLocaleString()}`
                      : st.detail}
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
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
    </div>
  );
}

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
 * One-line install: options → command to paste into the router terminal → live checklist.
 * Used right after adding a router, after a new secret, and for "Set up again".
 */
export function SetupInstall({ id, reason }: { id: string; reason?: 'new' | 'rotated' | 'repair' }) {
  const status = useStatus(id, false);
  const found = status.data?.discovered;
  const saved = status.data?.options;
  const [opts, setOpts] = useState<{
    hotspotProfiles: string[];
    dhcpServers: string[];
    strictExpired: boolean;
    createApiUser: boolean;
    fallbackIp: string;
    fallbackSecret: string;
  } | null>(null);
  const o = useMemo(
    () =>
      opts ?? {
        hotspotProfiles: saved?.hotspotProfiles ?? [],
        dhcpServers: saved?.dhcpServers ?? [],
        strictExpired: saved?.strictExpired ?? false,
        createApiUser: saved?.createApiUser ?? true,
        fallbackIp: saved?.fallbackIp ?? '',
        fallbackSecret: '',
      },
    [opts, saved],
  );
  const set = (p: Partial<typeof o>) => setOpts({ ...o, ...p });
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
            ...(o.fallbackIp && o.fallbackSecret
              ? { fallback: { ip: o.fallbackIp, secret: o.fallbackSecret, authPort: 1812, acctPort: 1813 } }
              : !o.fallbackIp && saved?.fallbackIp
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
    URL.revokeObjectURL(url);
  };

  if (r && !expired)
    return (
      <div className="space-y-4 text-sm">
        <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
          <li>
            On the router open a terminal: Winbox → <strong>New Terminal</strong>, or SSH.
          </li>
          <li>Paste this one line and press Enter. It downloads the setup, runs it and deletes the file.</li>
        </ol>
        <CodeBox value={r.command} label="Command" />
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Works once, for {clock?.text ?? '15:00'}.</span>
          <Button type="button" variant="ghost" size="sm" onClick={download}>
            <Download /> Router can’t download? Get the file
          </Button>
        </p>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Using the file instead</summary>
          <p className="mt-1">
            Drag <code>{r.fileName}</code> into Winbox → Files, then run{' '}
            <code>/import file-name={r.fileName}</code> and delete the file (it holds the Radius secret).
          </p>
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
            hint="Hotspot customers log in through Radius on these."
            found={found?.hotspotProfiles ?? []}
            value={o.hotspotProfiles}
            onChange={(v) => set({ hotspotProfiles: v })}
          />
          <NameChoice
            label="DHCP servers for Static IP customers"
            hint="These hand out leases only to MACs registered as Static IP customers."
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
                hint={saved?.fallbackIp === o.fallbackIp ? 'Saved. Leave empty to keep it.' : undefined}
              >
                <Input
                  value={o.fallbackSecret}
                  type="password"
                  autoComplete="off"
                  onChange={(e) => set({ fallbackSecret: e.target.value })}
                />
              </Field>
            ) : null}
          </div>
        </div>
      </details>
      {issue.error ? <p className="text-danger-text">{errorText(issue.error)}</p> : null}
      <Button className="w-full" loading={issue.isPending} onClick={() => issue.mutate()}>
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

/** Router list: one badge for the router's state. */
export function SetupBadge({
  n,
}: {
  n: {
    status: string;
    radiusId: number | null;
    setupState: 'none' | 'pending' | 'done';
    lastSeenAt: string | null;
  };
}) {
  if (n.status === 'disabled') return <Badge tone="danger">Disabled</Badge>;
  if (n.radiusId == null) return <Badge title="Waiting for the sync worker">Syncing</Badge>;
  if (n.setupState === 'pending') return <Badge tone="info">Setting up</Badge>;
  if (n.setupState === 'none' && !n.lastSeenAt)
    return (
      <Badge tone="warning" title="Run the one-line setup on the router">
        Needs setup
      </Badge>
    );
  return <Badge tone="success">Active</Badge>;
}
