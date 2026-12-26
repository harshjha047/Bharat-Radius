'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { CodeBox } from '@/components/router-setup';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/misc';
import { api, errorText, unwrap } from '@/lib/api';

type Ready = { ok: boolean; at: string | null; reason: string; otherFirst: boolean };

/** Why the router is not Operational; when another RADIUS server is first, the one button that puts ours first. */
export function RouterNotReady({
  id,
  ready,
  canWrite,
}: {
  id: string;
  ready: Ready | null;
  canWrite: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const qc = useQueryClient();
  const move = useMutation({
    meta: { silent: true },
    mutationFn: () => unwrap(api.POST('/api/v1/nas/{id}/radius-first', { params: { path: { id } } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nas'] }),
    onSettled: () => setAsking(false),
  });
  if (!ready || ready.ok) return null;
  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-warning-text/30 bg-warning-bg p-3 text-sm text-warning-text"
    >
      <p className="flex gap-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>
          <span className="font-medium">Not ready for customers.</span> {ready.reason}
          {ready.at ? (
            <span className="block text-xs">
              Last checked {new Date(ready.at).toLocaleString()}. The panel checks at least every hour.
            </span>
          ) : null}
        </span>
      </p>
      {ready.otherFirst && canWrite && !move.data?.command ? (
        <Button type="button" variant="outline" size="sm" onClick={() => setAsking(true)}>
          Put our server first
        </Button>
      ) : null}
      {move.error ? <p className="text-danger-text">{errorText(move.error)}</p> : null}
      {move.data?.command ? (
        <div className="space-y-1.5">
          <p className="text-xs">
            The panel may not change this router. Paste this into the router terminal (Winbox → New Terminal,
            or SSH), then verify the router again.
          </p>
          <CodeBox value={move.data.command} label="Put our server first command" rows={6} />
        </div>
      ) : null}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Put our server first?"
        description="The router will ask our Radius server before the other one. Customers that only the other server knows may not be able to log in. The other server stays on the router."
        confirmLabel="Put our server first"
        loading={move.isPending}
        onConfirm={() => move.mutate()}
      />
    </div>
  );
}
