'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Info as InfoIcon, Plug, ScrollText, SquareTerminal, Unplug, Users } from 'lucide-react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { toast } from '@/lib/toast';
import { CurrentSecret, useRouterSecrets } from '@/components/current-secret';
import { IpPools } from '@/components/ip-pools';
import { RadiusTarget } from '@/components/radius-target';
import { EditRouterButton, RouterDetails, RouterHistory, VENDOR_LABEL } from '@/components/router-details';
import { usePolledSeries, type TrafficPoint } from '@/components/router-live';
import { NewHotspot } from '@/components/router-services';
import { RemoveFromRouter, SetupChecklist, SetupInstall, StepIcon } from '@/components/router-setup';
import { RouterTroubleshooting } from '@/components/router-troubleshooting';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Input, Select } from '@/components/ui/input';
import { CopyButton, ErrorState, Field, KeyValue, PageHeader } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api, errorText, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { cn, fmtBps } from '@/lib/utils';

const TrafficChart = dynamic(() => import('@/components/traffic-chart'), {
  ssr: false,
  loading: () => <Skeleton className="h-[220px] w-full rounded-xl" />,
});

const MAX_POINTS = 90;

type ApiStep = 'service' | 'allowList' | 'firewall' | 'login';
const STANDARD = { plain: 8728, tls: 8729 };

/** The four things the router must allow, in order; the failing one is highlighted. */
function ApiChecklist({
  step,
  ok,
  tls,
  port,
  sourceIps,
}: {
  step: ApiStep | null;
  ok: boolean | null;
  tls: boolean;
  port: number;
  sourceIps: string[];
}) {
  const svc = tls ? 'api-ssl' : 'api';
  const ips = sourceIps.length ? sourceIps.map((ip) => `${ip}/32`).join(', ') : 'this server’s IP';
  const items: { key: ApiStep; text: ReactNode }[] = [
    {
      key: 'service',
      text: (
        <>
          IP → Services → <code>{svc}</code> is on, port <code>{port}</code>
        </>
      ),
    },
    {
      key: 'allowList',
      text: (
        <>
          Its <strong>Available From</strong> is empty or has {ips}
        </>
      ),
    },
    {
      key: 'firewall',
      text: (
        <>
          IP → Firewall → Filter (input) does not drop {ips} on port <code>{port}</code>
        </>
      ),
    },
    {
      key: 'login',
      text: (
        <>
          The user’s group has the <code>api</code> and <code>read</code> policies (<code>test</code> for
          ping)
        </>
      ),
    },
  ];
  const failAt = items.findIndex((i) => i.key === step);
  return (
    <ol className="space-y-1.5 text-sm">
      {items.map((it, i) => (
        <li
          key={it.key}
          className={cn(
            'flex items-start gap-2 rounded-lg px-2 py-1',
            i === failAt && 'bg-danger-bg text-danger-text',
          )}
        >
          <StepIcon
            state={ok ? 'ok' : failAt < 0 ? 'skip' : i < failAt ? 'ok' : i === failAt ? 'fail' : 'skip'}
            className="mt-0.5"
          />
          <span>{it.text}</span>
        </li>
      ))}
    </ol>
  );
}

function ApiForm({ id }: { id: string }) {
  const secrets = useRouterSecrets(id);
  const qc = useQueryClient();
  const can = useCan();
  const q = useQuery({
    queryKey: ['nas', id, 'api'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/api', { params: { path: { id } } })),
  });
  const a = q.data;
  const [tls, setTls] = useState<boolean | null>(null);
  const [port, setPort] = useState<string | null>(null);
  // New logins require encryption; an existing plain login keeps the admin's earlier choice (F4).
  const useTls = tls ?? (a?.username ? a.tls : true);
  const portValue = port ?? String(a?.username ? a.port : STANDARD.tls);
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (body: {
      enabled: boolean;
      auto: boolean;
      host: string | null;
      port: number;
      tls: boolean;
      username: string;
      password?: string;
      monitorPorts: { interface: string; label?: string }[];
    }) => unwrap(api.PUT('/api/v1/nas/{id}/api', { params: { path: { id } }, body })),
    onSuccess: (r) => {
      setTls(null);
      setPort(null);
      qc.setQueryData(['nas', id, 'api'], r);
      void qc.invalidateQueries({ queryKey: ['nas'] });
      void qc.invalidateQueries({ queryKey: ['router-live', id] });
      if (!r.check || r.check.ok) toast.success(r.check ? r.check.message : 'API login saved.');
    },
  });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const check = save.data?.check ?? null;
  // The last test of this form, else the stored result; both say what that connection verified (CHR-017).
  const health = check ? (save.data?.health ?? null) : (a?.health ?? null);
  const nonStandard = Number(portValue) !== STANDARD.plain && Number(portValue) !== STANDARD.tls;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const password = String(f.get('password') ?? '');
    save.mutate({
      enabled: f.get('enabled') === 'on',
      auto: true,
      host: String(f.get('host') ?? '').trim() || null,
      port: Number(portValue) || STANDARD.plain,
      tls: useTls,
      username: String(f.get('username') ?? '').trim(),
      ...(password ? { password } : {}),
      monitorPorts: (a?.monitorPorts ?? []).map((p) => ({
        interface: p.interface,
        ...(p.label ? { label: p.label } : {}),
      })),
    });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Live graphs login</CardTitle>
        <CardDescription>
          {a?.managed
            ? 'Made by the setup: a login only this server may use. It may change settings only over api-ssl. Nothing to type.'
            : 'A RouterOS user the panel signs in with to read traffic, health and ping. The one-line setup makes one for you.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!a ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <>
            {health ? (
              <div
                className={cn(
                  'flex items-start gap-2 rounded-lg border p-3 text-sm',
                  health.ok
                    ? 'border-success-text/30 bg-success-bg text-success-text'
                    : 'border-danger-text/30 bg-danger-bg text-danger-text',
                )}
                role="status"
              >
                <StepIcon state={health.ok ? 'ok' : 'fail'} className="mt-0.5" />
                <span>
                  {health.ok
                    ? `Connected on port ${a.port} (${new Date(health.at).toLocaleString()}): ${health.security ?? (a.tls ? 'api-ssl, encrypted' : 'api, unencrypted')}`
                    : (health.message ?? 'The router API is not answering.')}
                </span>
              </div>
            ) : null}
            {health && !health.ok ? (
              <ApiChecklist
                step={health.step}
                ok={false}
                tls={useTls}
                port={Number(portValue) || STANDARD.plain}
                sourceIps={a.sourceIps}
              />
            ) : null}
            {a.openToAll ? (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                The router’s api service is open to every address. Adding these IPs to Available From limits
                it to this server only, and cuts off any other API tool you use.
              </p>
            ) : null}
            <form
              key={`${a.username}-${a.port}-${a.tls}`}
              onSubmit={submit}
              className="grid gap-3 sm:grid-cols-2"
            >
              <Field label="Username" htmlFor="api-user">
                <Input
                  id="api-user"
                  name="username"
                  defaultValue={a.username ?? ''}
                  required
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Password"
                htmlFor="api-pw"
                hint={
                  a.hasPassword ? (
                    <>
                      Leave empty to keep the saved one.
                      <CurrentSecret
                        label="Saved"
                        missing="Not saved"
                        load={() => secrets().then((s) => s.apiPassword)}
                      />
                    </>
                  ) : undefined
                }
              >
                <Input id="api-pw" name="password" type="password" autoComplete="new-password" />
              </Field>
              <details className="sm:col-span-2" open={nonStandard || !!a.host}>
                <summary className="cursor-pointer text-sm text-muted-foreground">
                  Advanced: address and port (found automatically)
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Field label="Address" htmlFor="api-host" hint="Empty = the router’s Radius IP.">
                    <Input id="api-host" name="host" defaultValue={a.host ?? ''} />
                  </Field>
                  <Field
                    label="Port"
                    htmlFor="api-port"
                    hint={
                      nonStandard ? (
                        <span className="text-warning-text">
                          Not a standard API port. The panel also tries 8728 and 8729.
                        </span>
                      ) : (
                        'Tried first; 8728 (api) and 8729 (api-ssl) are tried too.'
                      )
                    }
                  >
                    <Input
                      id="api-port"
                      inputMode="numeric"
                      value={portValue}
                      onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
                    />
                  </Field>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={useTls}
                      onChange={(e) => {
                        setTls(e.target.checked);
                        // Follow the checkbox while the port is still a standard one.
                        if (!nonStandard) setPort(String(e.target.checked ? STANDARD.tls : STANDARD.plain));
                      }}
                    />
                    Require encryption (api-ssl)
                  </label>
                  {!useTls ? (
                    <p className="text-xs text-warning-text sm:col-span-2">
                      Unencrypted api allowed: the password and data can be read on the network path. The
                      panel still uses api-ssl when it answers.
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground sm:col-span-2">
                      Encrypted. The router’s certificate is not checked (self-signed), so its identity is not
                      verified.
                    </p>
                  )}
                </div>
              </details>
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input type="checkbox" name="enabled" defaultChecked={a.enabled || !a.username} /> Live graphs
                on
              </label>
              {save.error ? (
                <p className="text-sm text-danger-text sm:col-span-2">{errorText(save.error)}</p>
              ) : null}
              {check && !check.ok ? (
                <details className="text-xs text-muted-foreground sm:col-span-2">
                  <summary className="cursor-pointer">What was tried</summary>
                  <ul className="mt-1 space-y-0.5 font-mono">
                    {check.attempts.map((t) => (
                      <li key={`${t.port}-${t.tls}`}>
                        {t.port} {t.tls ? 'api-ssl' : 'api'}: {t.message}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {can('nas.write') ? (
                <div className="flex justify-end sm:col-span-2">
                  <Button type="submit" loading={save.isPending}>
                    <Plug /> Save and connect
                  </Button>
                </div>
              ) : null}
            </form>
            {a.sourceIps.length ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">Setting up the router by hand?</summary>
                <div className="mt-2 flex items-start justify-between gap-2">
                  <p>
                    This server connects from{' '}
                    {a.sourceIps.map((ip, i) => (
                      <span key={ip}>
                        {i ? ', ' : null}
                        <code>{ip}</code>
                      </span>
                    ))}
                    . Add {a.sourceIps.length > 1 ? 'them' : 'it'} to IP → Services →{' '}
                    <code>{useTls ? 'api-ssl' : 'api'}</code> → Available From (keep the entries already
                    there) and allow {a.sourceIps.length > 1 ? 'them' : 'it'} in the firewall’s input chain.
                  </p>
                  <CopyButton value={a.sourceIps.map((ip) => `${ip}/32`).join(',')} label="Copy IPs" />
                </div>
              </details>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function SetupCard({
  id,
  name,
  state,
}: {
  id: string;
  name: string;
  state: 'none' | 'pending' | 'done' | 'expired';
}) {
  const can = useCan();
  const [open, setOpen] = useState<'install' | 'remove' | null>(null);
  return (
    <Card className="lg:col-span-2">
      <CardHeader className="flex flex-row flex-wrap items-center gap-3">
        <div className="mr-auto">
          <CardTitle>Setup</CardTitle>
          <CardDescription>
            {state === 'none' || state === 'expired'
              ? 'Not set up from the panel yet: paste one line into the router and this fills in.'
              : 'What the router reported and whether everything answers.'}
          </CardDescription>
        </div>
        {can('nas.write') ? (
          <>
            <Button
              variant={state === 'none' || state === 'expired' ? 'default' : 'outline'}
              onClick={() => setOpen('install')}
            >
              <SquareTerminal /> {state === 'done' ? 'Run setup again' : 'Set up on router'}
            </Button>
            {state !== 'none' ? (
              <Button variant="ghost" onClick={() => setOpen('remove')}>
                <Unplug /> Remove from router
              </Button>
            ) : null}
          </>
        ) : null}
      </CardHeader>
      <CardContent>
        <SetupChecklist id={id} live={state === 'pending'} />
      </CardContent>
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent
          wide
          title={open === 'remove' ? `Remove the setup from ${name}` : `Set up ${name} on the router`}
        >
          {open === 'install' ? <SetupInstall id={id} reason="repair" /> : null}
          {open === 'remove' ? <RemoveFromRouter id={id} /> : null}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function Info({ id, ip }: { id: string; ip: string }) {
  const can = useCan();
  const q = useQuery({
    queryKey: ['router-live', id, 'info'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/live/info', { params: { path: { id } } })),
    refetchInterval: 30_000,
    retry: false,
  });
  const online = useQuery({
    queryKey: ['router-live', id, 'online'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/live/online', { params: { path: { id } } })),
    enabled: can('sessions.read'),
    refetchInterval: 30_000,
    retry: false,
  });
  const summary = useQuery({
    queryKey: ['sessions', 'summary'],
    queryFn: () => unwrap(api.GET('/api/v1/sessions/summary')),
    enabled: can('sessions.read'),
    refetchInterval: 30_000,
  });
  const radiusOnline = summary.data?.byNas.find((x) => x.nasIp === ip)?.online ?? 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Router</CardTitle>
      </CardHeader>
      <CardContent>
        {q.isError ? (
          <p className="text-sm text-destructive">{errorText(q.error)}</p>
        ) : !q.data ? (
          <Skeleton className="h-28 w-full" />
        ) : (
          <KeyValue
            items={[
              ['Identity', q.data.identity ?? '—'],
              ['Board', q.data.board ?? '—'],
              ['RouterOS', q.data.version ?? '—'],
              ['Uptime', q.data.uptime ?? '—'],
              ['CPU', q.data.cpuLoadPct === null ? '—' : `${q.data.cpuLoadPct}%`],
              ['Memory used', q.data.memoryUsedPct === null ? '—' : `${q.data.memoryUsedPct}%`],
              ...(online.data
                ? ([
                    [
                      'PPPoE online',
                      `${online.data.pppActive} on the router · ${radiusOnline} in Radius${
                        online.data.pppActive === radiusOnline ? '' : ' (mismatch)'
                      }`,
                    ],
                  ] as [string, string][])
                : []),
            ]}
          />
        )}
      </CardContent>
    </Card>
  );
}

function Traffic({ id, interfaces }: { id: string; interfaces: string[] }) {
  const [iface, setIface] = useState('');
  const chosen = iface || interfaces[0] || '';
  const { data, error } = usePolledSeries(
    ['router-live', id, 'traffic', chosen],
    () =>
      unwrap(
        api.GET('/api/v1/nas/{id}/live/traffic', { params: { path: { id }, query: { interfaces: chosen } } }),
      ),
    (d): TrafficPoint => ({ at: d.at, rx: d.interfaces[0]?.rxBps ?? 0, tx: d.interfaces[0]?.txBps ?? 0 }),
    2000,
    MAX_POINTS,
    !!chosen,
  );
  const list = useMemo(() => data?.series ?? [], [data]);
  const stats = useMemo(() => {
    if (!list.length) return null;
    const avg = (k: 'rx' | 'tx') => list.reduce((n, p) => n + p[k], 0) / list.length;
    const peak = (k: 'rx' | 'tx') => Math.max(...list.map((p) => p[k]));
    return { rxAvg: avg('rx'), txAvg: avg('tx'), rxPeak: peak('rx'), txPeak: peak('tx') };
  }, [list]);
  return (
    <Card className="lg:col-span-2">
      <CardHeader className="flex flex-row flex-wrap items-center gap-3">
        <CardTitle className="mr-auto">Traffic</CardTitle>
        <Select
          value={chosen}
          onChange={(e) => setIface(e.target.value)}
          aria-label="Interface"
          className="w-56"
        >
          {interfaces.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </Select>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <p className="text-sm text-destructive">{errorText(error)}</p> : null}
        <TrafficChart points={list} />
        {stats ? (
          <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            <span>
              RX now <strong>{fmtBps(list.at(-1)!.rx)}</strong>
            </span>
            <span>
              TX now <strong>{fmtBps(list.at(-1)!.tx)}</strong>
            </span>
            <span>
              RX avg / peak{' '}
              <strong>
                {fmtBps(stats.rxAvg)} / {fmtBps(stats.rxPeak)}
              </strong>
            </span>
            <span>
              TX avg / peak{' '}
              <strong>
                {fmtBps(stats.txAvg)} / {fmtBps(stats.txPeak)}
              </strong>
            </span>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Ping({ id }: { id: string }) {
  const [address, setAddress] = useState('8.8.8.8');
  const [target, setTarget] = useState('8.8.8.8');
  const q = usePolledSeries(
    ['router-live', id, 'ping', target],
    () =>
      unwrap(api.GET('/api/v1/nas/{id}/live/ping', { params: { path: { id }, query: { address: target } } })),
    (d) => d.avgMs,
    5000,
  );
  const data = q.data?.last;
  const error = q.error;
  const ms = (q.data?.series ?? []).filter((x): x is number => x !== null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Latency</CardTitle>
        <CardDescription>Ping from the router, 3 packets every 5 s.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTarget(address.trim() || '8.8.8.8');
          }}
        >
          <Input value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Address to ping" />
          <Button type="submit" variant="outline">
            Ping
          </Button>
        </form>
        {error ? <p className="text-sm text-destructive">{errorText(error)}</p> : null}
        {data ? (
          <KeyValue
            items={[
              ['Current', data.avgMs === null ? 'timeout' : `${data.avgMs.toFixed(1)} ms`],
              ['Average', ms.length ? `${(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(1)} ms` : '—'],
              [
                'Min / max',
                ms.length ? `${Math.min(...ms).toFixed(1)} / ${Math.max(...ms).toFixed(1)} ms` : '—',
              ],
              ['Loss (last)', `${data.lossPct}%`],
            ]}
          />
        ) : !error ? (
          <Skeleton className="h-24 w-full" />
        ) : null}
      </CardContent>
    </Card>
  );
}

function MonitoredPorts({ id, interfaces }: { id: string; interfaces: string[] }) {
  const qc = useQueryClient();
  const can = useCan();
  const q = useQuery({
    queryKey: ['nas', id, 'api'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/api', { params: { path: { id } } })),
  });
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const saved = useMemo(
    () => Object.fromEntries((q.data?.monitorPorts ?? []).map((p) => [p.interface, p.label ?? ''])),
    [q.data],
  );
  const ports = draft ?? saved;
  const save = useMutation({
    mutationFn: () => {
      const a = q.data!;
      return unwrap(
        api.PUT('/api/v1/nas/{id}/api', {
          params: { path: { id } },
          body: {
            enabled: a.enabled,
            host: a.host,
            port: a.port,
            tls: a.tls,
            username: a.username ?? '',
            monitorPorts: Object.entries(ports).map(([i, label]) => ({
              interface: i,
              ...(label.trim() ? { label: label.trim() } : {}),
            })),
          },
        }),
      );
    },
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ['nas'] });
      toast.success('Ports saved; they show on the dashboard.');
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ports on the dashboard</CardTitle>
        <CardDescription>Pick the ports to watch (uplink, OLT VLAN …) and give them a name.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {interfaces.map((n) => (
          <div key={n} className="flex items-center gap-2">
            <label className="flex w-40 shrink-0 items-center gap-2 font-mono text-xs">
              <input
                type="checkbox"
                checked={n in ports}
                disabled={!can('nas.write')}
                onChange={(e) =>
                  setDraft(
                    e.target.checked
                      ? { ...ports, [n]: '' }
                      : Object.fromEntries(Object.entries(ports).filter(([k]) => k !== n)),
                  )
                }
              />
              {n}
            </label>
            {n in ports ? (
              <Input
                value={ports[n]}
                placeholder="Label (optional)"
                aria-label={`Label for ${n}`}
                onChange={(e) => setDraft({ ...ports, [n]: e.target.value })}
                className="h-8"
              />
            ) : null}
          </div>
        ))}
        {can('nas.write') ? (
          <div className="flex justify-end">
            <Button
              disabled={!draft || !q.data?.hasPassword}
              loading={save.isPending}
              onClick={() => save.mutate()}
            >
              Save ports
            </Button>
          </div>
        ) : null}
        {save.error ? <p className="text-sm text-destructive">{errorText(save.error)}</p> : null}
      </CardContent>
    </Card>
  );
}

const TABS = ['overview', 'troubleshooting', 'pools', 'history'] as const;
type Tab = (typeof TABS)[number];

export default function RouterPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const asked = useSearchParams().get('tab') as Tab | null;
  const [tab, setTabState] = useState<Tab>(asked && TABS.includes(asked) ? asked : 'overview');
  const setTab = (v: string) => {
    setTabState(v as Tab);
    const u = new URL(window.location.href);
    if (v === 'overview') u.searchParams.delete('tab');
    else u.searchParams.set('tab', v);
    window.history.replaceState(null, '', u);
  };
  const nas = useQuery({
    queryKey: ['nas', id],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}', { params: { path: { id } } })),
  });
  const n = nas.data;
  const ifaces = useQuery({
    queryKey: ['router-live', id, 'interfaces'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/live/interfaces', { params: { path: { id } } })),
    enabled: !!n?.apiEnabled && n.canManage,
    staleTime: 60_000,
    retry: false,
  });
  const names = useMemo(
    () => (ifaces.data ?? []).filter((i) => !i.disabled && !i.name.startsWith('<')).map((i) => i.name),
    [ifaces.data],
  );
  return (
    <>
      <PageHeader
        title={n?.name ?? 'Router'}
        description={n ? `${n.ip}${n.location.popName ? ` · ${n.location.popName}` : ''}` : undefined}
        actions={
          <>
            {n && can('sessions.read') ? (
              <Button variant="outline" asChild>
                <Link href={`/admin/sessions?nas=${encodeURIComponent(n.ip)}`}>
                  <Users /> Online users
                </Link>
              </Button>
            ) : null}
            {n ? (
              <Button variant="outline" asChild>
                <Link href={`/admin/radius-log?nas=${encodeURIComponent(n.ip)}`}>
                  <ScrollText /> Logs
                </Link>
              </Button>
            ) : null}
            {n?.canManage && can('nas.write') ? <EditRouterButton n={n} /> : null}
            <Button variant="outline" asChild>
              <Link href="/admin/routers">
                <ArrowLeft /> Routers
              </Link>
            </Button>
          </>
        }
      />
      {nas.isError ? <ErrorState error={nas.error} onRetry={() => void nas.refetch()} /> : null}
      {!n ? (
        nas.isLoading ? (
          <Skeleton className="h-64 w-full rounded-2xl" />
        ) : null
      ) : !n.canManage ? (
        <Card>
          <CardContent className="space-y-2 py-6 text-sm">
            <Badge tone="neutral">ISP router</Badge>
            <p className="text-muted-foreground">
              Your customers connect through this router. The ISP manages it; you can see your customers’
              logins on it under Logs.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="mb-4">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="troubleshooting">Troubleshooting</TabsTrigger>
            <TabsTrigger value="pools">IP pools</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
          </TabsList>
          <TabsContent value="troubleshooting">
            <RouterTroubleshooting router={n} />
          </TabsContent>
          <TabsContent value="pools">
            <IpPools nasId={id} mikrotik={n.vendor === 'mikrotik'} />
          </TabsContent>
          <TabsContent value="history">
            <RouterHistory id={id} />
          </TabsContent>
          <TabsContent value="overview">
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="lg:col-span-2">
                <RadiusTarget router={{ ip: n.ip, coaPort: n.coaPort }} />
              </div>
              <RouterDetails n={n} />
              {n.vendor !== 'mikrotik' ? (
                <Card>
                  <CardContent className="space-y-2 py-6 text-sm">
                    <Badge tone="neutral">{VENDOR_LABEL[n.vendor]}</Badge>
                    <p className="text-muted-foreground">
                      Point this router’s RADIUS at the host and ports above with its shared secret (Routers →
                      ⋯ → Show secret). One-line setup, live graphs and IP pool push are MikroTik only.
                    </p>
                  </CardContent>
                </Card>
              ) : null}
              {n.vendor === 'mikrotik' ? <SetupCard id={id} name={n.name} state={n.setupState} /> : null}
              {n.vendor === 'mikrotik' ? <ApiForm id={id} /> : null}
              {n.vendor !== 'mikrotik' ? null : n?.apiEnabled ? (
                <Info id={id} ip={n.ip} />
              ) : (
                <Card>
                  <CardContent className="py-8 text-sm text-muted-foreground">
                    <Badge tone="neutral">Live graphs off</Badge>
                    <p className="mt-2">
                      Run the one-line setup (or save an API login) to see traffic, latency and router health
                      here.
                    </p>
                  </CardContent>
                </Card>
              )}
              {n?.apiEnabled ? (
                ifaces.isError ? (
                  <Card className="lg:col-span-2">
                    <CardContent className="py-6 text-sm text-destructive">
                      {errorText(ifaces.error)}
                    </CardContent>
                  </Card>
                ) : names.length ? (
                  <>
                    <Traffic id={id} interfaces={names} />
                    <Ping id={id} />
                    <MonitoredPorts id={id} interfaces={names} />
                    {can('nas.write') ? <NewHotspot id={id} interfaces={names} /> : null}
                  </>
                ) : (
                  <Skeleton className="h-64 w-full rounded-2xl lg:col-span-2" />
                )
              ) : null}
            </div>
          </TabsContent>
        </Tabs>
      )}
    </>
  );
}
