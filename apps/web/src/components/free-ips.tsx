'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { Select } from '@/components/ui/input';
import { api, unwrap } from '@/lib/api';

/** As many as the API gives at once; any other free address can be typed. */
const LIMIT = 100;

/**
 * Offers the free addresses of a router's Fixed pools to the input whose `list` is `listId`. The router: the one of
 * the customer's last login (`lastIp`), else picked here.
 */
export function FreeIps({ listId, lastIp }: { listId: string; lastIp: string | null }) {
  const [picked, setPicked] = useState('');
  const routers = useQuery({
    queryKey: ['nas', 'all'],
    queryFn: () => unwrap(api.GET('/api/v1/nas', { params: { query: { limit: 200 } } })),
  });
  const mine = routers.data?.items.filter((r) => r.canManage) ?? [];
  const last = mine.find((r) => r.ip === lastIp);
  const id = last?.id ?? picked;
  const free = useQuery({
    queryKey: ['nas', id, 'fixed-free', LIMIT],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/nas/{id}/fixed-ips/free', {
          params: { path: { id }, query: { limit: LIMIT } },
        }),
      ),
    enabled: !!id,
  });
  if (!mine.length) return null;
  const d = free.data;
  const on = last ? ` on ${last.name}` : '';
  return (
    <>
      {last ? null : (
        <Select
          aria-label="Router for the free addresses"
          value={picked}
          onChange={(e) => setPicked(e.target.value)}
        >
          <option value="">Pick the router first…</option>
          {mine.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </Select>
      )}
      <datalist id={listId}>
        {d?.items.map((f) => (
          <option key={f.address} value={f.address}>
            {f.pool}
          </option>
        ))}
      </datalist>
      {free.isError ? (
        <p className="text-xs text-danger-text">Could not list the free addresses. {free.error.message}</p>
      ) : d && !d.hasPool ? (
        <p className="text-xs text-muted-foreground">
          No public addresses saved for this router.{' '}
          <Link className="text-primary underline" href={`/admin/routers/${id}?tab=pools`}>
            Its IP pools
          </Link>
        </p>
      ) : d ? (
        <p className="text-xs text-muted-foreground">
          {d.items.length
            ? `Free public addresses${on}: pick one from the list${d.items.length === LIMIT ? ` (the first ${LIMIT})` : ''}, or type one.`
            : `No free public address left${on}.`}
        </p>
      ) : null}
    </>
  );
}
