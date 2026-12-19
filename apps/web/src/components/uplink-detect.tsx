'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ErrorState } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, unwrap } from '@/lib/api';
import type { paths } from '@/lib/api-types';
import { plural } from '@/lib/utils';

type Result =
  paths['/api/v1/nas/uplink-ports/detect']['post']['responses'][200]['content']['application/json'];

/** The API takes at most this many routers per call. */
export const UPLINK_DETECT_MAX = 50;

const TONE = { set: 'success', skipped: 'neutral', failed: 'danger' } as const;
const LABEL = { set: 'Set', skipped: 'Skipped', failed: 'Failed' } as const;

/**
 * "Detect uplink ports": routers with an API login and no monitored port (all ticked, at most 50) get their default
 * route's interface as the monitored port, so the Live network speed card can show them. Never replaces a port.
 */
export function UplinkDetect({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['nas', 'uplink-ports'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/uplink-ports')),
  });
  const candidates = (list.data?.routers ?? []).filter((r) => r.canManage && r.apiEnabled && !r.monitorPorts);
  const needApi = (list.data?.routers ?? []).filter((r) => r.canManage && !r.apiEnabled && !r.monitorPorts);
  /** null = the default: every candidate (first 50). */
  const [sel, setSel] = useState<Set<string> | null>(null);
  const picked = sel ?? new Set(candidates.slice(0, UPLINK_DETECT_MAX).map((r) => r.id));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on && next.size < UPLINK_DETECT_MAX) next.add(id);
    else next.delete(id);
    setSel(next);
  };
  const [result, setResult] = useState<Result | null>(null);
  const detect = useMutation({
    mutationFn: (nasIds: string[]) =>
      unwrap(api.POST('/api/v1/nas/uplink-ports/detect', { body: { nasIds } })),
    onSuccess: (r) => {
      setResult(r);
      void qc.invalidateQueries({ queryKey: ['nas'] });
      void qc.invalidateQueries({ queryKey: ['network', 'live-speed'] });
    },
  });

  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  if (!list.data) return <Skeleton className="h-40 w-full" aria-label="Loading routers" />;

  if (result)
    return (
      <div className="space-y-4 text-sm">
        <ul className="divide-y rounded-lg border" aria-label="Detect results">
          {result.results.map((r) => (
            <li key={r.id} className="flex items-start gap-3 p-3">
              <Badge tone={TONE[r.outcome]}>{LABEL[r.outcome]}</Badge>
              <span className="min-w-0">
                <span className="font-medium">{r.name}</span>
                {r.interface ? <code className="ml-2 text-xs">{r.interface}</code> : null}
                {r.reason ? <span className="block text-xs text-muted-foreground">{r.reason}</span> : null}
              </span>
            </li>
          ))}
        </ul>
        <Button className="w-full" onClick={onClose}>
          Done
        </Button>
      </div>
    );

  const { noPort, noApi, routers } = list.data;
  return (
    <div className="space-y-4 text-sm">
      <p>
        {plural(routers.length, 'active router')}: {noPort} without a monitored port, {noApi} without an API
        login. The panel reads each router’s default route and watches the interface it leaves by, labelled
        “Uplink (auto)”. Routers that already have a port are left alone.
      </p>
      {needApi.length ? (
        <p className="text-muted-foreground">
          {plural(needApi.length, 'router')} need an API login first (open the router → Live → API login):{' '}
          {needApi.map((r) => r.name).join(', ')}.
        </p>
      ) : null}
      {candidates.length ? (
        <fieldset className="max-h-72 space-y-1 overflow-y-auto rounded-lg border p-3">
          <legend className="px-1 text-xs text-muted-foreground">
            Routers to detect ({picked.size} of {candidates.length}, at most {UPLINK_DETECT_MAX} at once)
          </legend>
          {candidates.map((r) => (
            <label key={r.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={picked.has(r.id)}
                disabled={!picked.has(r.id) && picked.size >= UPLINK_DETECT_MAX}
                onChange={(e) => toggle(r.id, e.target.checked)}
              />
              {r.name}
              {r.apiOk === false ? (
                <span className="text-xs text-warning-text">API failing lately</span>
              ) : null}
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="text-muted-foreground">No router with an API login is missing a monitored port.</p>
      )}
      <Button
        className="w-full"
        disabled={!picked.size || detect.isPending}
        onClick={() => detect.mutate([...picked])}
      >
        {detect.isPending ? 'Asking the routers…' : `Detect uplink ports (${picked.size})`}
      </Button>
    </div>
  );
}
