'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { CodeBox } from '@/components/router-setup';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Select } from '@/components/ui/input';
import { Field } from '@/components/ui/misc';
import { api, errorText, unwrap } from '@/lib/api';

type Command = { key: string; title: string; detail: string; command: string };
function Commands({ items = [] }: { items?: Command[] | undefined }) {
  return items.map((c) => (
    <div key={c.key} className="space-y-1.5">
      <p className="text-sm font-medium">{c.title}</p>
      <p className="text-xs text-muted-foreground">
        {c.detail} Paste it into the router terminal (Winbox → New Terminal, or SSH).
      </p>
      <CodeBox value={c.command} label={`${c.title} commands`} rows={8} />
    </div>
  ));
}

/** A new Hotspot from a free port and an address block. The router page only; the server refuses a port in use. */
export function NewHotspot({ id, interfaces }: { id: string; interfaces: string[] }) {
  const [port, setPort] = useState('');
  const [cidr, setCidr] = useState('');
  const qc = useQueryClient();
  const create = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/nas/{id}/hotspot', {
          params: { path: { id } },
          body: { port, cidr: cidr.trim() },
        }),
      ),
    // Its pool and the router's state show at once.
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nas'] }),
  });
  const r = create.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>New Hotspot</CardTitle>
        <CardDescription>
          Pick a free port and a private address block. The panel creates the address, pool, DHCP, Hotspot
          with Radius and NAT.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Port" htmlFor="hotspot-port">
              <Select
                id="hotspot-port"
                required
                value={port}
                onChange={(e) => {
                  create.reset();
                  setPort(e.target.value);
                }}
              >
                <option value="">Choose a port</option>
                {interfaces.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </Select>
            </Field>
            <Field label="Address block" htmlFor="hotspot-cidr">
              <Input
                id="hotspot-cidr"
                required
                value={cidr}
                placeholder="10.50.0.0/24"
                onChange={(e) => {
                  create.reset();
                  setCidr(e.target.value);
                }}
              />
            </Field>
          </div>
          {create.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {errorText(create.error)}
            </p>
          ) : null}
          {r?.done ? (
            <p role="status" className="text-sm">
              <Badge tone="success">Ready</Badge> Customers on {port} can log in.
            </p>
          ) : null}
          {r && !r.done ? (
            <p className="text-xs text-muted-foreground">
              {r.note} Paste them, then press Create Hotspot again to finish.
            </p>
          ) : null}
          <Commands items={r?.commands} />
          <Button type="submit" size="sm" loading={create.isPending}>
            Create Hotspot
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

/** After "Add router": the Hotspots and DHCP servers found on it. A tick connects one; nothing without a tick. */
export function RouterServices({ id }: { id: string }) {
  const [hotspots, setHotspots] = useState<string[]>([]);
  const [dhcp, setDhcp] = useState<string[]>([]);
  const q = useQuery({
    queryKey: ['nas', id, 'services'],
    queryFn: () => unwrap(api.GET('/api/v1/nas/{id}/services', { params: { path: { id } } })),
    retry: false,
  });
  const connect = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/nas/{id}/services', {
          params: { path: { id } },
          body: { hotspotProfiles: hotspots, dhcpServers: dhcp },
        }),
      ),
    onSuccess: (r) => {
      // Commands stay on screen with their ticks; connected ones show their badge after the reload.
      if (r.commands.length) return;
      setHotspots([]);
      setDhcp([]);
      void q.refetch();
    },
  });
  if (q.isPending)
    return <p className="text-sm text-muted-foreground">Looking for Hotspots and DHCP servers…</p>;
  if (q.isError)
    return (
      <p className="text-sm text-warning-text">
        Hotspots and DHCP servers could not be read: {errorText(q.error)}{' '}
        <button type="button" className="underline" onClick={() => void q.refetch()}>
          Try again
        </button>
      </p>
    );
  const { hotspots: hs, dhcpServers, note } = q.data;
  if (!hs.length && !dhcpServers.length) return null;
  const row = (key: string, label: string, radius: boolean, picked: string[], set: (v: string[]) => void) => (
    <label key={key} className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={radius || picked.includes(key)}
        disabled={radius || connect.isPending}
        onChange={(e) => {
          connect.reset();
          set(e.target.checked ? [...picked, key] : picked.filter((x) => x !== key));
        }}
      />
      <span>{label}</span>
      {radius ? <Badge tone="success">Uses our Radius</Badge> : null}
    </label>
  );
  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div>
        <p className="text-sm font-medium">Also connect to Radius</p>
        <p className="text-xs text-muted-foreground">
          Found on the router. Only what you tick is switched. {note}
        </p>
      </div>
      {hs.length ? (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">Hotspots</legend>
          {hs.map((h) =>
            row(
              h.profile,
              `${h.servers.map((s) => `${s.name} (${s.interface})`).join(', ')} · profile ${h.profile}`,
              h.radius,
              hotspots,
              setHotspots,
            ),
          )}
        </fieldset>
      ) : null}
      {dhcpServers.length ? (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">
            DHCP servers for Static IP customers
          </legend>
          {dhcpServers.map((d) => row(d.name, `${d.name} (${d.interface})`, d.radius, dhcp, setDhcp))}
          <p className="text-xs text-warning-text">
            A ticked DHCP server gives addresses only to MACs registered as Static IP customers. Do not tick
            the one your Hotspot or office devices use.
          </p>
        </fieldset>
      ) : null}
      {connect.error ? <p className="text-sm text-danger-text">{errorText(connect.error)}</p> : null}
      <Commands items={connect.data?.commands} />
      <Button
        type="button"
        variant="outline"
        size="sm"
        loading={connect.isPending}
        disabled={!hotspots.length && !dhcp.length}
        onClick={() => connect.mutate()}
      >
        {q.data.canWrite ? 'Connect ticked' : 'Get the commands'}
      </Button>
    </div>
  );
}
