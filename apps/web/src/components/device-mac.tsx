'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ConfirmDialog, Field } from '@/components/ui/misc';
import { ApiError, api, unwrap } from '@/lib/api';
import type { Subscriber } from '@/lib/queries';
import { toast } from '@/lib/toast';
import { cn, relTime } from '@/lib/utils';

/** AA:BB:CC:DD:EE:FF from any common spelling (- . : or none); null when it is not a MAC. */
export function normMac(v: string): string | null {
  const hex = v.trim().replace(/[-:.]/g, '').toUpperCase();
  return /^[0-9A-F]{12}$/.test(hex) ? hex.match(/../g)!.join(':') : null;
}

export function useDevice(id: string) {
  return useQuery({
    queryKey: ['subscriber', id, 'device'],
    queryFn: () => unwrap(api.GET('/api/v1/subscribers/{id}/device', { params: { path: { id } } })),
    staleTime: 30_000,
  });
}

/** Device MAC RADIUS last saw, with refresh, and "use it" for the MAC lock (current device or a refused new one). */
export function DeviceMac({
  id,
  lock,
  onUse,
  useLabel = 'Lock to this',
}: {
  id: string;
  lock: string | null;
  onUse?: (mac: string) => void;
  useLabel?: string;
}) {
  const q = useDevice(id);
  const d = q.data;
  const link = 'font-medium text-primary underline underline-offset-2 hover:no-underline disabled:opacity-50';
  return (
    <span className="flex flex-col gap-1">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {q.isLoading ? (
          <span className="text-muted-foreground">Loading…</span>
        ) : q.isError ? (
          <span className="text-danger-text">Could not read RADIUS</span>
        ) : d?.mac ? (
          <>
            <span className="select-all font-mono text-foreground" data-testid="device-mac">
              {d.mac}
            </span>
            <span className={cn('text-xs', d.online ? 'text-success-text' : 'text-muted-foreground')}>
              {d.online ? 'online now' : `seen ${relTime(d.seenAt)}`}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">Not seen yet</span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7"
          aria-label="Refresh device MAC"
          title="Refresh"
          disabled={q.isFetching}
          onClick={() => void q.refetch()}
        >
          <RefreshCw className={cn('size-3.5', q.isFetching && 'animate-spin')} />
        </Button>
        {onUse && d?.mac && normMac(d.mac) && normMac(d.mac) !== lock ? (
          <button type="button" className={cn(link, 'text-xs')} onClick={() => onUse(normMac(d.mac!)!)}>
            {useLabel}
          </button>
        ) : null}
      </span>
      {d?.refused ? (
        <span className="text-xs text-warning-text" role="status">
          Login refused from <span className="font-mono">{d.refused.mac}</span> {relTime(d.refused.at)}
          {d.refused.reason ? ` (${d.refused.reason})` : ''}.
          {onUse && normMac(d.refused.mac) ? (
            <>
              {' '}
              <button type="button" className={link} onClick={() => onUse(normMac(d.refused!.mac)!)}>
                Lock to {d.refused.mac}
              </button>
            </>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Add / edit, Reset and Delete the MAC binding straight from the profile, as separate actions (no swipe):
 * Reset clears the saved MAC and binds to the next device that logs in; Delete removes the binding for good.
 * Neither touches the subscriber account. A change reconnects the customer.
 */
export function useMacLockEditor(s: Subscriber) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<'reset' | 'delete' | null>(null);
  const isStatic = s.connectionType === 'static';
  const saved = (next: Subscriber) => {
    qc.setQueryData(['subscriber', s.id], next);
    void qc.invalidateQueries({ queryKey: ['subscribers'] });
    void qc.invalidateQueries({ queryKey: ['subscriber', s.id, 'device'] });
    void qc.invalidateQueries({ queryKey: ['subscriber', s.id, 'history'] });
  };
  const reset = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(api.POST('/api/v1/subscribers/{id}/mac-reset', { params: { path: { id: s.id } } })),
    onSuccess: (next) => {
      saved(next);
      setConfirm(null);
      toast.success('MAC ID reset. The next device that logs in is bound automatically.');
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not reset'),
  });
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (macLock: string | null) =>
      unwrap(
        api.PATCH('/api/v1/subscribers/{id}', {
          params: { path: { id: s.id } },
          body: { network: { macLock } },
        }),
      ),
    onSuccess: (next, macLock) => {
      saved(next);
      setDraft(null);
      setConfirm(null);
      toast.success(
        macLock
          ? `Locked to ${macLock}. The customer is reconnected.`
          : 'MAC ID deleted. Any device can log in; nothing is bound automatically.',
      );
    },
    onError: (e) => {
      const msg = e instanceof ApiError || e instanceof Error ? e.message : 'Could not save';
      if (draft !== null) setError(msg);
      else toast.error(msg);
    },
  });

  const openEdit = (v?: string) => {
    setError(undefined);
    setDraft(v ?? s.network.macLock ?? '');
  };
  const submit = () => {
    if (draft === null) return;
    if (!draft.trim()) {
      if (isStatic) return setError('Required for Static IP');
      return save.mutate(null);
    }
    const mac = normMac(draft);
    if (!mac) return setError('Enter a MAC address, e.g. AA:BB:CC:DD:EE:FF');
    if (mac === s.network.macLock) return setDraft(null);
    save.mutate(mac);
  };

  const dialogs = (
    <>
      <Dialog open={draft !== null} onOpenChange={(o) => (o ? null : setDraft(null))}>
        <DialogContent
          title={isStatic ? 'Customer router MAC' : 'Lock to MAC'}
          description={
            isStatic
              ? 'The DHCP server sends it to RADIUS. Saving reconnects the customer.'
              : 'Logins from other devices are refused. Saving reconnects the customer.'
          }
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
            noValidate
          >
            <Field label="MAC address" htmlFor="mac-lock-edit" error={error}>
              <Input
                id="mac-lock-edit"
                autoFocus
                spellCheck={false}
                autoCapitalize="characters"
                placeholder="e.g. AA:BB:CC:DD:EE:FF"
                value={draft ?? ''}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(undefined);
                }}
              />
            </Field>
            <div className="mt-2">
              <DeviceMac
                id={s.id}
                lock={draft ? normMac(draft) : null}
                onUse={setDraft}
                useLabel="Use this"
              />
            </div>
            <div className={dialogActions}>
              <Button type="button" variant="outline" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button type="submit" loading={save.isPending}>
                Save
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm === 'reset'}
        onOpenChange={(o) => setConfirm(o ? 'reset' : null)}
        title="Reset MAC ID?"
        description="Clears the saved MAC. The next device that logs in with this username is bound automatically. The customer account is not changed; a live session is reconnected."
        confirmLabel="Reset MAC ID"
        loading={reset.isPending}
        onConfirm={() => reset.mutate()}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(o) => setConfirm(o ? 'delete' : null)}
        title="Delete MAC ID?"
        description="Removes the MAC binding for good: any device with the right username and password can log in, and nothing is bound automatically. The customer account is not deleted."
        confirmLabel="Delete MAC ID"
        loading={save.isPending}
        onConfirm={() => save.mutate(null)}
      />
    </>
  );
  const pending = s.network.macBindPendingSince;
  return {
    openEdit,
    openReset: () => setConfirm('reset'),
    openDelete: () => setConfirm('delete'),
    /** Static IP logs in by MAC: edit only. */
    canReset: !isStatic,
    canDelete: !isStatic && (!!s.network.macLock || !!pending),
    pendingSince: pending,
    dialogs,
  };
}
