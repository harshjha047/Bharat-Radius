'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ui/misc';
import { api, unwrap } from '@/lib/api';
import { useAdvancedAddressing, useCan } from '@/lib/auth';
import type { Subscriber } from '@/lib/queries';
import { toast } from '@/lib/toast';

/**
 * Fixed public IP of a subscriber on a Public fixed plan: assign the next free (or a chosen) address from a
 * router's fixed pools, or release it. Either way the live session is disconnected so the router dials again.
 */
export function FixedIp({ s, fixedPlan }: { s: Subscriber; fixedPlan: boolean }) {
  const qc = useQueryClient();
  // Without advanced addressing: the static IP as text, no assign or release.
  const advanced = useAdvancedAddressing();
  const write = useCan()('subscribers.write') && advanced;
  const [nasId, setNasId] = useState('');
  const [address, setAddress] = useState('');
  const [releasing, setReleasing] = useState(false);
  const routers = useQuery({
    queryKey: ['nas', 'all'],
    queryFn: () => unwrap(api.GET('/api/v1/nas', { params: { query: { limit: 200 } } })),
    enabled: write && (fixedPlan || !!s.network.fixedNasId),
  });
  const free = useQuery({
    queryKey: ['nas', nasId, 'fixed-free'],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/nas/{id}/fixed-ips/free', { params: { path: { id: nasId }, query: { limit: 20 } } }),
      ),
    enabled: !!nasId,
  });
  const done = (msg: string) => {
    void qc.invalidateQueries({ queryKey: ['subscriber', s.id] });
    void qc.invalidateQueries({ queryKey: ['subscribers'] });
    toast.success(msg);
  };
  const assign = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/subscribers/{id}/fixed-ip', {
          params: { path: { id: s.id } },
          body: { nasId, ...(address.trim() ? { address: address.trim() } : {}) },
        }),
      ),
    onSuccess: (u) => done(`Fixed IP ${u.network.staticIp ?? ''} assigned; the customer reconnects`),
  });
  const release = useMutation({
    mutationFn: () =>
      unwrap(api.DELETE('/api/v1/subscribers/{id}/fixed-ip', { params: { path: { id: s.id } } })),
    onSuccess: () => {
      setReleasing(false);
      done('Fixed IP released');
    },
  });
  const routerName = (id: string | null) =>
    routers.data?.items.find((r) => r.id === id)?.name ?? 'its router';

  if (s.network.fixedNasId)
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-mono">{s.network.staticIp}</span>
        <span className="text-muted-foreground">fixed, via {routerName(s.network.fixedNasId)}</span>
        {write ? (
          <Button size="sm" variant="outline" onClick={() => setReleasing(true)}>
            Release
          </Button>
        ) : null}
        <ConfirmDialog
          open={releasing}
          onOpenChange={setReleasing}
          title={`Release ${s.network.staticIp ?? ''}?`}
          description="The address becomes free for another customer, and this customer is disconnected (a Public fixed plan then refuses the login until a new address is assigned)."
          confirmLabel="Release"
          destructive
          loading={release.isPending}
          onConfirm={() => release.mutate()}
        />
      </span>
    );
  if (!fixedPlan || !write)
    return s.network.staticIp ? <span className="font-mono">{s.network.staticIp}</span> : <>Pool</>;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Select
        aria-label="Router for the fixed IP"
        value={nasId}
        onChange={(e) => {
          setNasId(e.target.value);
          setAddress('');
        }}
        className="w-auto"
      >
        <option value="">Router…</option>
        {routers.data?.items.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </Select>
      <Input
        aria-label="Address (empty = next free)"
        placeholder="Next free"
        list="fixed-free"
        className="w-40 font-mono"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
        disabled={!nasId}
      />
      <datalist id="fixed-free">
        {free.data?.items.map((f) => (
          <option key={f.address} value={f.address}>
            {f.pool}
          </option>
        ))}
      </datalist>
      <Button size="sm" disabled={!nasId || assign.isPending} onClick={() => assign.mutate()}>
        Assign fixed IP
      </Button>
    </span>
  );
}
