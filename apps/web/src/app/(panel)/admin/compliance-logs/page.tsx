'use client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, Search } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ResellerPicker, type ResellerRef } from '@/components/reseller-picker';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { Input, Select } from '@/components/ui/input';
import { ErrorState, Field, PageHeader } from '@/components/ui/misc';
import { SegmentedList, SegmentedTrigger, Tabs } from '@/components/ui/tabs';
import { api, download, unwrap, type ApiData, type paths } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { toast } from '@/lib/toast';
import { fmtDateTime, fmtNum } from '@/lib/utils';

type Kind = 'session' | 'nat';
type Preview = ApiData<'/api/v1/compliance/logs'>;
type LogsQuery = NonNullable<paths['/api/v1/compliance/logs']['get']['parameters']['query']>;

const MAX_DAYS: Record<Kind, number> = { session: 31, nat: 7 };
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const daysBefore = (d: string, n: number) =>
  new Date(new Date(`${d}T00:00:00Z`).getTime() - n * 86_400_000).toISOString().slice(0, 10);
/** "2026-08-30T00:14:00.018+05:30" → "30-08-2026 00:14:00" */
const show = (iso: string | null) =>
  iso ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)} ${iso.slice(11, 19)}` : 'Online';
/** With milliseconds: connections are many per second. */
const showMs = (iso: string) => `${show(iso)}${iso.slice(19, 23)}`;
const dmy = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;

interface Filters {
  from: string;
  to: string;
  fromTime: string;
  toTime: string;
  nasIp: string;
  username: string;
  ip: string;
  mac: string;
  srcIp: string;
  srcPort: string;
  dstIp: string;
  dstPort: string;
  natIp: string;
  natPort: string;
  protocol: string;
}
const EMPTY = {
  fromTime: '',
  toTime: '',
  nasIp: '',
  username: '',
  ip: '',
  mac: '',
  srcIp: '',
  srcPort: '',
  dstIp: '',
  dstPort: '',
  natIp: '',
  natPort: '',
  protocol: '',
};
const SESSION_KEYS = ['nasIp', 'username', 'ip', 'mac'] as const;
const NAT_KEYS = [
  'fromTime',
  'toTime',
  'nasIp',
  'srcIp',
  'srcPort',
  'dstIp',
  'dstPort',
  'natIp',
  'natPort',
  'protocol',
] as const;

function queryOf(kind: Kind, f: Filters, reseller: ResellerRef | null): Record<string, string> {
  const q: Record<string, string> = { type: kind, from: f.from, to: f.to };
  for (const k of kind === 'session' ? SESSION_KEYS : NAT_KEYS) if (f[k].trim()) q[k] = f[k].trim();
  if (kind === 'session' && reseller) q.resellerId = reseller.id;
  return q;
}

export default function ComplianceLogsPage() {
  const can = useCan();
  const today = istToday();
  const [kind, setKind] = useState<Kind>('session');
  const [f, setF] = useState<Filters>({ from: daysBefore(today, 6), to: today, ...EMPTY });
  const [reseller, setReseller] = useState<ResellerRef | null>(null);
  const [applied, setApplied] = useState<Record<string, string> | null>(null);
  const set = (k: keyof Filters) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const routers = useQuery({
    queryKey: ['nas', 'all'],
    queryFn: () => unwrap(api.GET('/api/v1/nas', { params: { query: { limit: 200 } } })),
    staleTime: 5 * 60_000,
  });
  const natRouters = useQuery({
    queryKey: ['compliance', 'nat-routers'],
    queryFn: () => unwrap(api.GET('/api/v1/compliance/nat-routers')),
    enabled: can('compliance.export'),
  });
  const preview = useQuery({
    queryKey: ['compliance', 'logs', applied],
    queryFn: () =>
      unwrap(api.GET('/api/v1/compliance/logs', { params: { query: applied as unknown as LogsQuery } })),
    enabled: !!applied,
    staleTime: Infinity,
    retry: false,
  });
  const dl = useMutation({
    mutationFn: (q: Record<string, string>) =>
      download(
        `/api/v1/compliance/logs/export?${new URLSearchParams(q).toString()}`,
        `${q.type === 'nat' ? 'NAT' : 'Session'}_Logs.xlsx`,
      ),
    onSuccess: () => toast.success('Download started'),
    onError: (e) => toast.error(e instanceof Error ? e.message : 'Download failed'),
  });

  const span = Math.round((Date.parse(f.to) - Date.parse(f.from)) / 86_400_000) + 1;
  const rangeError =
    !f.from || !f.to
      ? 'Pick both dates'
      : span < 1 || (kind === 'nat' && span === 1 && f.fromTime && f.toTime && f.toTime < f.fromTime)
        ? '"To" is before "From"'
        : span > MAX_DAYS[kind]
          ? `Up to ${MAX_DAYS[kind]} days at a time for ${kind === 'nat' ? 'NAT' : 'session'} logs`
          : f.to > today
            ? 'Dates cannot be in the future'
            : null;

  const switchKind = (k: Kind) => {
    setKind(k);
    setApplied(null);
    if (k === 'nat' && span > MAX_DAYS.nat) setF((x) => ({ ...x, from: x.to }));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (rangeError) return;
    setApplied(queryOf(kind, f, reseller));
  };

  if (!can('compliance.export')) {
    return (
      <>
        <PageHeader title="Compliance logs" />
        <ErrorState error={new Error('You do not have permission to download compliance logs.')} />
      </>
    );
  }

  const data: Preview | undefined = preview.data;
  return (
    <>
      <PageHeader
        title="Compliance logs"
        description="Session and NAT logs for DoT / law-enforcement requests. Download as Excel, one sheet per day. Every search and download is recorded in the audit log."
      />
      <Tabs value={kind} onValueChange={(v) => switchKind(v as Kind)} className="mb-4">
        <SegmentedList aria-label="Log type">
          <SegmentedTrigger value="session">Session logs</SegmentedTrigger>
          <SegmentedTrigger value="nat">NAT logs</SegmentedTrigger>
        </SegmentedList>
      </Tabs>

      <form onSubmit={submit} className="mb-4 space-y-4 rounded-2xl border bg-card p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="From" htmlFor="cl-from" error={rangeError ?? undefined}>
            <Input id="cl-from" type="date" max={today} value={f.from} onChange={set('from')} />
          </Field>
          <Field label="To" htmlFor="cl-to" hint={`IST days, up to ${MAX_DAYS[kind]} at a time`}>
            <Input id="cl-to" type="date" max={today} value={f.to} onChange={set('to')} />
          </Field>
          <Field label="Router" htmlFor="cl-nas">
            <Select id="cl-nas" value={f.nasIp} onChange={set('nasIp')}>
              <option value="">All routers</option>
              {routers.data?.items.map((n) => (
                <option key={n.id} value={n.ip}>
                  {n.name} · {n.ip}
                </option>
              ))}
            </Select>
          </Field>
          {kind === 'session' ? (
            <>
              <Field label="User Id" htmlFor="cl-user">
                <Input
                  id="cl-user"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Any"
                  value={f.username}
                  onChange={set('username')}
                />
              </Field>
              <Field label="Framed IP" htmlFor="cl-ip">
                <Input
                  id="cl-ip"
                  inputMode="decimal"
                  placeholder="e.g. 10.100.144.97"
                  value={f.ip}
                  onChange={set('ip')}
                />
              </Field>
              <Field label="MAC" htmlFor="cl-mac">
                <Input id="cl-mac" placeholder="AA:BB:CC:DD:EE:FF" value={f.mac} onChange={set('mac')} />
              </Field>
              <Field
                label="Reseller / LCO"
                htmlFor="cl-res"
                className="sm:col-span-2"
                hint="Includes its whole branch"
              >
                <ResellerPicker id="cl-res" value={reseller} onChange={setReseller} noneLabel="All" />
              </Field>
            </>
          ) : (
            <>
              <Field label="From time (IST)" htmlFor="cl-fromtime" hint="On the first day. Empty = 00:00:00">
                <Input id="cl-fromtime" type="time" step={1} value={f.fromTime} onChange={set('fromTime')} />
              </Field>
              <Field label="To time (IST)" htmlFor="cl-totime" hint="On the last day. Empty = 23:59:59">
                <Input id="cl-totime" type="time" step={1} value={f.toTime} onChange={set('toTime')} />
              </Field>
              <Field label="Protocol" htmlFor="cl-proto">
                <Select id="cl-proto" value={f.protocol} onChange={set('protocol')}>
                  <option value="">Any</option>
                  <option value="TCP">TCP</option>
                  <option value="UDP">UDP</option>
                  <option value="ICMP">ICMP</option>
                </Select>
              </Field>
              <Field label="NAT (public) IP" htmlFor="cl-natip">
                <Input
                  id="cl-natip"
                  inputMode="decimal"
                  placeholder="e.g. 43.228.166.193"
                  value={f.natIp}
                  onChange={set('natIp')}
                />
              </Field>
              <Field label="NAT port" htmlFor="cl-natport">
                <Input
                  id="cl-natport"
                  inputMode="numeric"
                  placeholder="Any"
                  value={f.natPort}
                  onChange={set('natPort')}
                />
              </Field>
              <Field label="Source (customer) IP" htmlFor="cl-srcip">
                <Input
                  id="cl-srcip"
                  inputMode="decimal"
                  placeholder="e.g. 10.100.144.61"
                  value={f.srcIp}
                  onChange={set('srcIp')}
                />
              </Field>
              <Field label="Source port" htmlFor="cl-srcport">
                <Input
                  id="cl-srcport"
                  inputMode="numeric"
                  placeholder="Any"
                  value={f.srcPort}
                  onChange={set('srcPort')}
                />
              </Field>
              <Field label="Destination IP" htmlFor="cl-dstip">
                <Input
                  id="cl-dstip"
                  inputMode="decimal"
                  placeholder="Any"
                  value={f.dstIp}
                  onChange={set('dstIp')}
                />
              </Field>
              <Field label="Destination port" htmlFor="cl-dstport">
                <Input
                  id="cl-dstport"
                  inputMode="numeric"
                  placeholder="Any"
                  value={f.dstPort}
                  onChange={set('dstPort')}
                />
              </Field>
            </>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={!!rangeError || preview.isFetching}>
            <Search className="size-4" aria-hidden />
            {preview.isFetching ? 'Searching…' : 'Search'}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!!rangeError || dl.isPending}
            onClick={() => dl.mutate(queryOf(kind, f, reseller))}
          >
            <Download className="size-4" aria-hidden />
            {dl.isPending ? 'Preparing file…' : 'Download Excel'}
          </Button>
        </div>
      </form>

      {!applied ? (
        <p className="text-sm text-muted-foreground">
          Set the dates and filters, then Search to preview or Download Excel for the full file.
        </p>
      ) : preview.isError ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : (
        <div className="space-y-3">
          {data ? (
            <div className="space-y-2 text-sm">
              <p>
                <strong className="tabular-nums">
                  {fmtNum(data.total)}
                  {data.overLimit ? '+' : ''}
                </strong>{' '}
                {data.type === 'nat' ? 'NAT entries' : 'sessions'}
                {data.total > (data.type === 'nat' ? data.nat.length : data.sessions.length)
                  ? ` · showing the first ${fmtNum(data.type === 'nat' ? data.nat.length : data.sessions.length)}; Download Excel for all`
                  : ''}
              </p>
              {data.overLimit ? (
                <p className="rounded-xl border border-[#f5d9a8] bg-warning-bg px-3 py-2 text-warning-text">
                  More than {fmtNum(data.maxRows)} rows: too many for one file. Narrow the dates or add a
                  filter (IP, user, router) before downloading.
                </p>
              ) : null}
              {data.type === 'nat' && !data.natConfigured ? (
                <p className="rounded-xl border border-[#f5d9a8] bg-warning-bg px-3 py-2 text-warning-text">
                  The NAT log archive is not set up on this server yet (Compliance logs runbook).
                </p>
              ) : data.type === 'nat' && data.natMissingDays.length ? (
                <p className="rounded-xl border border-[#f5d9a8] bg-warning-bg px-3 py-2 text-warning-text">
                  No NAT log on the server for {data.natMissingDays.map(dmy).join(', ')}. Days older than 60
                  days are kept off-site: ask your server admin to bring them back (logs-maint.sh fetch), then
                  search again. Routers that send no connection records have none.
                </p>
              ) : null}
            </div>
          ) : null}
          {kind === 'session' ? (
            <DataTable
              caption="Session logs"
              loading={preview.isLoading}
              rows={data?.sessions}
              rowKey={(r) => `${r.username}-${r.start}-${r.nasIp}`}
              empty="No sessions for these filters."
              columns={[
                {
                  key: 'user',
                  header: 'User Id',
                  cell: (r) => <span className="font-mono text-xs">{r.username}</span>,
                },
                { key: 'name', header: 'Customer', cell: (r) => r.name ?? '—' },
                { key: 'phone', header: 'Phone', hideOnMobile: true, cell: (r) => r.phone ?? '—' },
                {
                  key: 'mac',
                  header: 'MAC',
                  hideOnMobile: true,
                  cell: (r) => <span className="font-mono text-xs">{r.mac ?? '—'}</span>,
                },
                {
                  key: 'ip',
                  header: 'Framed IP',
                  cell: (r) => <span className="font-mono text-xs">{r.framedIp ?? '—'}</span>,
                },
                {
                  key: 'nas',
                  header: 'NAS IP',
                  hideOnMobile: true,
                  cell: (r) => <span className="font-mono text-xs">{r.nasIp}</span>,
                },
                {
                  key: 'min',
                  header: 'Min.',
                  className: 'text-right tabular-nums',
                  cell: (r) => fmtNum(r.minutes),
                },
                {
                  key: 'mb',
                  header: 'MB',
                  className: 'text-right tabular-nums',
                  cell: (r) => fmtNum(r.volumeMb),
                },
                { key: 'start', header: 'Start', className: 'whitespace-nowrap', cell: (r) => show(r.start) },
                { key: 'end', header: 'End', className: 'whitespace-nowrap', cell: (r) => show(r.end) },
                { key: 'reseller', header: 'Reseller', hideOnMobile: true, cell: (r) => r.reseller ?? '—' },
                { key: 'lco', header: 'LCO', hideOnMobile: true, cell: (r) => r.lco ?? '—' },
              ]}
            />
          ) : (
            <DataTable
              caption="NAT logs"
              loading={preview.isLoading}
              rows={data?.nat}
              rowKey={(r) => `${r.at}-${r.src}-${r.dst}-${r.nat}`}
              empty="No NAT entries for these filters."
              columns={[
                {
                  key: 'customer',
                  header: 'Customer',
                  className: 'whitespace-nowrap',
                  cell: (r) =>
                    r.username ? (
                      <>
                        {r.customer ? `${r.customer.name} · ${r.customer.customerNo}` : r.username}
                        {r.customer ? (
                          <span className="block text-xs text-muted-foreground">
                            {r.username} · {r.customer.phone}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-muted-foreground">Not found</span>
                    ),
                },
                {
                  key: 'at',
                  header: 'Start',
                  className: 'whitespace-nowrap',
                  cell: (r) => showMs(r.at),
                },
                {
                  key: 'end',
                  header: 'End',
                  className: 'whitespace-nowrap',
                  cell: (r) => (r.end ? showMs(r.end) : r.open ? 'Still open' : '—'),
                },
                {
                  key: 'src',
                  header: 'Source',
                  cell: (r) => <span className="font-mono text-xs">{r.src}</span>,
                },
                {
                  key: 'nat',
                  header: 'Translated (public)',
                  cell: (r) => <span className="font-mono text-xs">{r.nat}</span>,
                },
                {
                  key: 'dst',
                  header: 'Destination',
                  cell: (r) => <span className="font-mono text-xs">{r.dst}</span>,
                },
                { key: 'proto', header: 'Protocol', cell: (r) => r.protocol },
                {
                  key: 'router',
                  header: 'Router',
                  hideOnMobile: true,
                  cell: (r) => r.routerName ?? r.router,
                },
              ]}
            />
          )}
        </div>
      )}

      <section className="mt-6 space-y-2" aria-labelledby="cl-last-nat">
        <h2 id="cl-last-nat" className="text-sm font-semibold">
          NAT logs by router
        </h2>
        {natRouters.isError ? (
          <ErrorState error={natRouters.error} onRetry={() => void natRouters.refetch()} />
        ) : natRouters.data && !natRouters.data.configured ? (
          <p className="text-sm text-muted-foreground">
            The NAT log archive is not set up on this server yet (Compliance logs runbook).
          </p>
        ) : (
          <DataTable
            caption="Last NAT log received from each router"
            loading={natRouters.isLoading}
            rows={natRouters.data?.items}
            rowKey={(r) => r.ip}
            empty="No routers yet."
            columns={[
              { key: 'name', header: 'Router', cell: (r) => r.name },
              { key: 'ip', header: 'IP', cell: (r) => <span className="font-mono text-xs">{r.ip}</span> },
              {
                key: 'last',
                header: 'Last NAT log received',
                className: 'whitespace-nowrap',
                cell: (r) => (r.lastNatLogAt ? fmtDateTime(r.lastNatLogAt) : 'Never'),
              },
            ]}
          />
        )}
      </section>
    </>
  );
}
