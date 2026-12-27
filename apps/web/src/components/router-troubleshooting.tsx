'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorState } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap, type ApiData } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { fmtDateTime, fmtNum } from '@/lib/utils';

/*
 * Everything here is stored results read through the same permission-scoped endpoints as the other router
 * views: opening the tab runs nothing on the router. No login details or shared secrets are rendered.
 */

const REFRESH_MS = 60_000;
const SHOWN = 8;

type Router = Pick<ApiData<'/api/v1/nas/{id}'>, 'id' | 'ip' | 'vendor' | 'lastSeenAt'>;
type SetupStatus = ApiData<'/api/v1/nas/{id}/setup/status'>;
type StepState = SetupStatus['steps'][number]['state'];
type Tone = 'success' | 'warning' | 'danger' | 'neutral' | 'info';

const STATE: Record<StepState, [string, Tone]> = {
  ok: ['OK', 'success'],
  fail: ['Failed', 'danger'],
  warn: ['Needs attention', 'warning'],
  pending: ['Pending', 'info'],
  waiting: ['Waiting for traffic', 'neutral'],
  skip: ['Not checked', 'neutral'],
};

/** Server details quote times as ISO strings; show them like every other time on the page. */
const readable = (text: string) =>
  text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (iso) => fmtDateTime(iso));

function Check({
  label,
  state,
  when,
  detail,
}: {
  label: string;
  state: [string, Tone];
  when: string;
  detail?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
      <span className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm font-semibold text-foreground">{label}</span>
        <Badge tone={state[1]}>{state[0]}</Badge>
      </span>
      <span className="text-xs text-muted-foreground">{when}</span>
      {detail ? <span className="text-[13px] break-words text-body">{detail}</span> : null}
    </li>
  );
}

function Section({ title, about, children }: { title: string; about: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{about}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

/** Loading and failed lookups, so a section never reads as "not checked" when it could not be read. */
function Lookup<T>({
  q,
  children,
}: {
  q: { data: T | undefined; isError: boolean; error: unknown; refetch: () => unknown };
  children: (data: T) => ReactNode;
}) {
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (q.data === undefined) return <Skeleton className="h-24 w-full" />;
  return <>{children(q.data)}</>;
}

const lastPacket = (router: Router) =>
  router.lastSeenAt
    ? `Last accounting packet recorded ${fmtDateTime(router.lastSeenAt)}`
    : 'No accounting packet recorded';

function Reachability({ router, status }: { router: Router; status: ReturnType<typeof useSetupStatus> }) {
  const mikrotik = router.vendor === 'mikrotik';
  const login = useQuery({
    queryKey: ['nas', router.id, 'api'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/api', { params: { path: { id: router.id } } })),
    enabled: mikrotik,
    refetchInterval: REFRESH_MS,
  });
  return (
    <Section title="Reachability" about="Whether the router and this server have heard from each other.">
      {!mikrotik ? (
        <ul className="divide-y divide-divider">
          <Check
            label="Router sends RADIUS"
            state={router.lastSeenAt ? ['Heard from', 'success'] : ['No data', 'neutral']}
            when={lastPacket(router)}
          />
          <Check
            label="Router API and disconnect requests"
            state={['Not checked', 'neutral']}
            when="No automatic check for this router type"
          />
        </ul>
      ) : (
        <Lookup q={status}>
          {(s) => {
            const step = (key: SetupStatus['steps'][number]['key']) => s.steps.find((x) => x.key === key);
            const radius = step('radius');
            const apiStep = step('api');
            const coa = step('coa');
            const health = login.data?.health;
            const coaRan = s.coa.connectivity !== 'unknown';
            // The radius step's own "Last packet" time also counts logins, so it replaces the accounting one.
            const heard = radius?.detail?.startsWith('Last packet ') ? readable(radius.detail) : null;
            return (
              <ul className="divide-y divide-divider">
                {radius ? (
                  <Check
                    label={radius.label}
                    state={STATE[radius.state]}
                    when={heard ?? lastPacket(router)}
                    detail={
                      heard
                        ? null
                        : radius.detail
                          ? readable(radius.detail)
                          : radius.state === 'fail'
                            ? 'Cause unknown: no reason recorded.'
                            : null
                    }
                  />
                ) : null}
                {apiStep ? (
                  <Check
                    label={apiStep.label}
                    state={login.data && !health ? ['Not run', 'neutral'] : STATE[apiStep.state]}
                    when={
                      login.isError
                        ? 'Last check time could not be read'
                        : health
                          ? `Last checked ${fmtDateTime(health.at)}`
                          : login.data
                            ? 'No check recorded'
                            : 'Reading the last check time'
                    }
                    detail={
                      apiStep.detail
                        ? readable(apiStep.detail)
                        : apiStep.state === 'fail'
                          ? 'Cause unknown: no reason recorded.'
                          : null
                    }
                  />
                ) : null}
                {coa ? (
                  <Check
                    label={coa.label}
                    state={!coaRan && s.coa.probe === 'none' ? ['Not run', 'neutral'] : STATE[coa.state]}
                    when={
                      s.coa.lastAt
                        ? `Last disconnect or speed request ${fmtDateTime(s.coa.lastAt)}`
                        : coaRan
                          ? 'Time of the test request is not available'
                          : 'No request recorded'
                    }
                    detail={
                      coa.detail
                        ? readable(coa.detail)
                        : coa.state === 'fail'
                          ? 'Cause unknown: no reason recorded.'
                          : null
                    }
                  />
                ) : null}
              </ul>
            );
          }}
        </Lookup>
      )}
    </Section>
  );
}

const useSetupStatus = (router: Router) =>
  useQuery({
    queryKey: ['nas', router.id, 'setup-status'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/setup/status', { params: { path: { id: router.id } } })),
    enabled: router.vendor === 'mikrotik',
    refetchInterval: REFRESH_MS,
  });

function Verification({ router, status }: { router: Router; status: ReturnType<typeof useSetupStatus> }) {
  return (
    <Section
      title="Setup verification"
      about="Results of reading the router’s settings back. Re-test from the Overview tab."
    >
      {router.vendor !== 'mikrotik' ? (
        <p className="text-sm text-muted-foreground">
          Not checked: setup verification is available for MikroTik routers only.
        </p>
      ) : (
        <Lookup q={status}>
          {(s) => {
            const script = s.steps.find((x) => x.key === 'script');
            const read = s.attempt?.configCheck;
            const manual = s.manual;
            const failed = manual?.checks.filter((c) => c.state === 'fail') ?? [];
            // The automatic check gave up before it could read anything back.
            const gaveUp =
              !read && s.attempt?.verification?.state === 'failed' ? s.attempt.verification : null;
            return (
              <>
                <ul className="divide-y divide-divider">
                  {script ? (
                    <Check
                      label={script.label}
                      state={STATE[script.state]}
                      when={
                        s.attempt?.reportedAt
                          ? `Router reported ${fmtDateTime(s.attempt.reportedAt)}`
                          : 'No report from the router recorded'
                      }
                      detail={script.detail ? readable(script.detail) : null}
                    />
                  ) : null}
                  <Check
                    label="Settings read back after setup"
                    state={
                      read
                        ? read.ok
                          ? STATE.ok
                          : STATE.fail
                        : gaveUp
                          ? ['Could not read', 'warning']
                          : ['Not run', 'neutral']
                    }
                    when={
                      read
                        ? `Last checked ${fmtDateTime(read.at)}`
                        : gaveUp
                          ? 'Time of the attempt is not available'
                          : 'No check recorded'
                    }
                    detail={
                      read && !read.ok
                        ? read.mismatches.length
                          ? `Settings that do not match: ${read.mismatches.join(', ')}`
                          : 'Cause unknown: no reason recorded.'
                        : gaveUp
                          ? readable(gaveUp.message ?? 'Cause unknown: no reason recorded.')
                          : null
                    }
                  />
                  <Check
                    label="Manual configuration check"
                    state={
                      !manual
                        ? ['Not run', 'neutral']
                        : manual.state === 'verified'
                          ? STATE.ok
                          : manual.state === 'failed'
                            ? STATE.fail
                            : STATE.pending
                    }
                    when={
                      manual
                        ? `Last run ${fmtDateTime(manual.finishedAt ?? manual.requestedAt)}`
                        : 'No check recorded'
                    }
                    detail={
                      manual ? (
                        <>
                          {manual.message || 'Cause unknown: no reason recorded.'}
                          {failed.map((c) => (
                            <span key={c.key} className="block">
                              {c.label}: {readable(c.detail || 'Cause unknown: no reason recorded.')}
                            </span>
                          ))}
                        </>
                      ) : null
                    }
                  />
                </ul>
                {s.warnings.length ? (
                  <ul
                    aria-label="Setup warnings"
                    className="space-y-1.5 rounded-lg bg-warning-bg p-3 text-[13px] text-warning-text"
                  >
                    {s.warnings.map((w) => (
                      <li key={w}>{readable(w)}</li>
                    ))}
                  </ul>
                ) : null}
              </>
            );
          }}
        </Lookup>
      )}
    </Section>
  );
}

type Pool = ApiData<'/api/v1/nas/{id}/pools'>['items'][number];

const poolState = (p: Pool): [string, Tone] =>
  p.status === 'inactive'
    ? ['Inactive', 'neutral']
    : !p.sync
      ? ['Never pushed', 'neutral']
      : p.sync.state === 'failed'
        ? ['Push failed', 'danger']
        : p.sync.state === 'manual'
          ? ['Not pushed by panel', 'warning']
          : ['On the router', 'success'];

function Pools({ router }: { router: Router }) {
  const q = useQuery({
    queryKey: ['nas', router.id, 'pools'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/pools', { params: { path: { id: router.id } } })),
    refetchInterval: REFRESH_MS,
  });
  return (
    <Section
      title="IP pools"
      about="The last push of each pool and its current use. A push result is not a live check of the router."
    >
      <Lookup q={q}>
        {(d) => (
          <>
            {d.pushProblem ? <p className="text-[13px] text-muted-foreground">{d.pushProblem}</p> : null}
            {d.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No IP pools saved for this router, so there is nothing to check.
              </p>
            ) : (
              <ul className="divide-y divide-divider">
                {d.items.map((p) => (
                  <Check
                    key={p.id}
                    label={`${p.name} · ${p.cidr}`}
                    state={poolState(p)}
                    when={p.sync ? `Last push ${fmtDateTime(p.sync.at)}` : 'No push recorded'}
                    detail={
                      <>
                        {p.inUse === null
                          ? 'Current use could not be read.'
                          : `${fmtNum(p.inUse)} of ${fmtNum(p.total)} addresses in use${p.inUse >= p.total ? ': pool is full' : ''}.`}
                        {p.sync && p.sync.state !== 'synced'
                          ? ` ${p.sync.message ?? 'Cause unknown: no reason recorded.'}`
                          : ''}
                      </>
                    }
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </Lookup>
    </Section>
  );
}

function Authentication({ router }: { router: Router }) {
  const can = useCan();
  const records = can('sessions.read');
  const summary = useQuery({
    queryKey: ['radius', 'router-problems'],
    queryFn: () => unwrap(api.GET('/api/v1/radius/router-problems')),
    refetchInterval: REFRESH_MS,
  });
  const recent = useQuery({
    queryKey: ['radius', 'auth-log', 'router', router.ip],
    queryFn: () =>
      unwrap(api.GET('/api/v1/radius/auth-log', { params: { query: { nasIp: router.ip, limit: SHOWN } } })),
    enabled: records,
    refetchInterval: REFRESH_MS,
  });
  return (
    <Section title="RADIUS authentication" about="Logins received from this router in the last 24 hours.">
      <Lookup q={summary}>
        {(d) => {
          const r = d.routers.find((x) => x.nasIp === router.ip);
          if (!r)
            return <p className="text-sm text-muted-foreground">No RADIUS summary for this router yet.</p>;
          return (
            <>
              <p className="text-sm text-body">
                {fmtNum(r.accepted24h)} accepted · {fmtNum(r.rejected24h)} rejected ·{' '}
                {r.lastAuthAt ? `last login ${fmtDateTime(r.lastAuthAt)}` : 'no login in the last 24 hours'}
              </p>
              {r.badSecret ? (
                <p className="rounded-lg bg-danger-bg p-3 text-[13px] text-danger-text">
                  Packets were dropped because the router’s shared secret does not match the panel’s. Last
                  seen {fmtDateTime(r.badSecret.lastSeen)}.
                </p>
              ) : r.suspectSecret ? (
                <p className="rounded-lg bg-warning-bg p-3 text-[13px] text-warning-text">
                  Possible shared secret mismatch, not confirmed: several users failed with a wrong password
                  and none were accepted in the last hour.
                </p>
              ) : null}
            </>
          );
        }}
      </Lookup>
      {!records ? (
        <p className="text-sm text-muted-foreground">Your role cannot view individual login records.</p>
      ) : (
        <Lookup q={recent}>
          {(d) =>
            d.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No logins recorded from this router in the last 24 hours. The cause is not known from this.
              </p>
            ) : (
              <>
                <ul className="divide-y divide-divider">
                  {d.items.map((e) => (
                    <Check
                      key={e.id}
                      label={e.username}
                      state={e.accepted ? ['Accepted', 'success'] : ['Rejected', 'danger']}
                      when={fmtDateTime(e.at)}
                      detail={e.reason ?? (e.accepted ? null : 'Cause unknown: no reason recorded.')}
                    />
                  ))}
                </ul>
                <Link
                  href={`/admin/radius-log?nas=${encodeURIComponent(router.ip)}`}
                  className="text-[13px] font-bold"
                >
                  Full log for this router
                </Link>
              </>
            )
          }
        </Lookup>
      )}
    </Section>
  );
}

export function RouterTroubleshooting({ router }: { router: Router }) {
  const status = useSetupStatus(router);
  // The page loads the router once; keep its "last heard from" time current while this tab is open.
  useQuery({
    queryKey: ['nas', router.id],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}', { params: { path: { id: router.id } } })),
    refetchInterval: REFRESH_MS,
  });
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Reachability router={router} status={status} />
      <Verification router={router} status={status} />
      <Pools router={router} />
      <Authentication router={router} />
    </div>
  );
}
