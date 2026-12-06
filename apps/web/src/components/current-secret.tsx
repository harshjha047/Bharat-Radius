'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '@/lib/api';
import { toast } from '@/lib/toast';

const link = 'font-medium text-foreground underline underline-offset-2 hover:no-underline';

/**
 * "Current: •••• Show" under a password field: reveals the saved value on demand (each reveal is audited
 * server-side), then shows it with Copy and Hide. `load` resolves null when nothing readable is saved.
 */
export function CurrentSecret({
  load,
  label = 'Current',
  missing = 'Not readable',
  testId,
}: {
  load: () => Promise<string | null>;
  label?: string;
  missing?: string;
  testId?: string;
}) {
  const [shown, setShown] = useState<string | null | undefined>(undefined);
  const reveal = useMutation({
    meta: { silent: true },
    mutationFn: load,
    onSuccess: (v) => setShown(v),
    onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not show it'),
  });
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>{label}:</span>
      {shown === undefined ? (
        <>
          <span aria-hidden>••••••••</span>
          <button type="button" className={link} disabled={reveal.isPending} onClick={() => reveal.mutate()}>
            {reveal.isPending ? 'Showing…' : 'Show'}
          </button>
        </>
      ) : shown === null ? (
        <span>{missing}</span>
      ) : (
        <>
          <span className="select-all font-mono break-all text-foreground" data-testid={testId}>
            {shown}
          </span>
          <button
            type="button"
            className={link}
            onClick={() =>
              void navigator.clipboard
                ?.writeText(shown)
                .then(() => toast.success('Copied'))
                .catch(() => undefined)
            }
          >
            Copy
          </button>
          <button type="button" className={link} onClick={() => setShown(undefined)}>
            Hide
          </button>
        </>
      )}
    </span>
  );
}

export type RouterSecrets = {
  radiusSecret: string;
  apiPassword: string | null;
  fallbackSecret: string | null;
};

/**
 * One audited reveal for all of a router's saved credentials, shared by every field on the page for a minute,
 * then dropped from memory.
 */
export function useRouterSecrets(id: string) {
  const qc = useQueryClient();
  return (): Promise<RouterSecrets> =>
    qc.fetchQuery({
      queryKey: ['nas', id, 'secrets'],
      queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/secret', { params: { path: { id } } })),
      staleTime: 60_000,
      gcTime: 60_000,
    });
}
