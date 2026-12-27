/**
 * Is a router ready for customers (Operational), from a read-only look at it: our RADIUS server is the first one for
 * every connected service, those services read back as connected, and PPPoE has a server whose profile has a local
 * address.
 */
import { z } from 'zod';
import type { NasDeviceDoc } from '@isp/db-mongo';
import {
  isOurs,
  manualConfigCheck,
  services,
  yes,
  type ConfigReads,
  type ManualWant,
} from './setup-state.js';

export const READY_EVERY_MS = 3_600_000;

export const readyView = z.object({
  /** Our server is first, every connected service reads back and PPPoE can serve. */
  ok: z.boolean(),
  /** When the panel last looked (it does so every hour, read-only). */
  at: z.string().nullable(),
  /** Why not; empty when ok. */
  reason: z.string(),
  /** Another RADIUS server is before ours: POST /nas/{id}/radius-first moves ours up. */
  otherFirst: z.boolean(),
});
/** The stored state, or null before the first look. With the API login off the panel cannot look: not ready. */
export function readyOf(
  n: Pick<NasDeviceDoc, 'ready' | 'api' | 'apiPush'>,
): z.output<typeof readyView> | null {
  const r = n.ready;
  const at = r?.at?.toISOString() ?? null;
  if (!n.api?.enabled && (at || n.apiPush?.state === 'configured'))
    return {
      ok: false,
      at,
      reason: 'The panel’s login on this router is off, so the panel cannot check it.',
      otherFirst: false,
    };
  return at ? { ok: r!.ok === true, at, reason: r!.reason ?? '', otherFirst: r!.otherFirst === true } : null;
}

type Rows = Record<string, string>[] | null;
export interface ReadyReads extends ConfigReads {
  pppoe: Rows;
  pppProfiles: Rows;
  hotspots: Rows;
  hotspotProfiles: Rows;
  dhcp: Rows;
  addresses: Rows;
}
/** What our RADIUS serves on the router: PPPoE, Hotspots (by profile) and DHCP servers. */
export interface ConnectedServices {
  /** With a PPPoE server that is on: our entry serves ppp on every router "Add router" set up. */
  ppp: boolean;
  hotspotProfiles: string[];
  dhcpServers: string[];
}
export interface ReadyResult {
  ok: boolean;
  /** Why not (empty when ok). */
  reason: string;
  /** Another RADIUS server is before ours for a connected service. */
  otherFirst: boolean;
  /** Connected now or expected: what the next check expects, so a lost one stays reported until it is back. */
  services: ConnectedServices;
}

/** Read-only, in the order readyReads() takes them; never the RADIUS secret. */
export const READY_READS = [
  ['/radius/print', '=.proplist=address,service,authentication-port,accounting-port,disabled,comment'],
  ['/ppp/aaa/print'],
  ['/radius/incoming/print'],
  ['/system/resource/print', '=.proplist=version'],
  [
    '/interface/pppoe-server/server/print',
    '=.proplist=service-name,interface,default-profile,disabled,invalid',
  ],
  ['/ppp/profile/print', '=.proplist=name,local-address'],
  ['/ip/hotspot/print', '=.proplist=name,profile,disabled,invalid'],
  ['/ip/hotspot/profile/print', '=.proplist=name,use-radius,radius-accounting'],
  ['/ip/dhcp-server/print', '=.proplist=name,use-radius,disabled,invalid'],
  // Not a condition of Operational: the router's own addresses, for its fixed pools.
  ['/ip/address/print', '=.proplist=address'],
];
export const readyReads = (r: Rows[]): ReadyReads => ({
  radius: r[0] ?? null,
  pppAaa: r[1] ?? null,
  incoming: r[2] ?? null,
  pppoe: r[4] ?? null,
  pppProfiles: r[5] ?? null,
  hotspots: r[6] ?? null,
  hotspotProfiles: r[7] ?? null,
  dhcp: r[8] ?? null,
  addresses: r[9] ?? null,
});

const running = (x: Record<string, string>) => !yes(x.disabled) && !yes(x.invalid);
const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

export function readyCheck(r: ReadyReads, want: ManualWant, expected: ConnectedServices): ReadyResult {
  const reasons = manualConfigCheck(r, want)
    .checks.filter((c) => c.state === 'fail')
    .map((c) => c.detail);
  const entries = (r.radius ?? []).filter((x) => !yes(x.disabled));
  const serves = (s: string) => entries.some((x) => isOurs(x, want) && services(x.service).includes(s));

  // What is connected now.
  const ppp = serves('ppp');
  const hotspotProfiles = serves('hotspot')
    ? (r.hotspotProfiles ?? [])
        .filter(
          (p) =>
            yes(p['use-radius']) &&
            yes(p['radius-accounting']) &&
            (r.hotspots ?? []).some((h) => h.profile === p.name && running(h)),
        )
        .map((p) => p.name ?? '')
    : [];
  const dhcpServers = serves('dhcp')
    ? (r.dhcp ?? []).filter((d) => yes(d['use-radius']) && running(d)).map((d) => d.name ?? '')
    : [];
  const connected = {
    hotspotProfiles: union(expected.hotspotProfiles, hotspotProfiles),
    dhcpServers: union(expected.dhcpServers, dhcpServers),
  };
  const pppoe = r.pppoe?.filter(running);
  const hasPppoe = ppp && !!pppoe?.length;
  // Not needed on a router that only has Hotspots or DHCP servers through us and never had a PPPoE server.
  const needsPppoe =
    hasPppoe ||
    expected.ppp ||
    (ppp && !pppoe) ||
    !(connected.hotspotProfiles.length || connected.dhcpServers.length);

  // Another server before ours.
  const first = (s: string) => entries.find((x) => services(x.service).includes(s));
  const behind = (
    [
      ['ppp', 'PPPoE', ppp && needsPppoe],
      ['hotspot', 'Hotspot', hotspotProfiles.length > 0],
      ['dhcp', 'DHCP', dhcpServers.length > 0],
    ] as const
  ).filter(([s, , on]) => on && !isOurs(first(s)!, want));
  if (behind.length)
    reasons.push(
      `Another RADIUS server (${first(behind[0]![0])!.address ?? '?'}) is before ours for ${behind.map(([, label]) => label).join(' and ')}.`,
    );

  // PPPoE can serve customers.
  if (needsPppoe && !ppp && r.radius) reasons.push('Our RADIUS entry does not serve PPPoE.');
  if (needsPppoe && ppp) {
    if (!pppoe || !r.pppProfiles) reasons.push('The panel could not read the PPPoE servers and profiles.');
    else if (!pppoe.length) reasons.push('The router has no PPPoE server that is on.');
    else
      for (const s of pppoe) {
        const name = s['default-profile'] ?? 'default';
        if (!r.pppProfiles.find((p) => p.name === name)?.['local-address'])
          reasons.push(
            `PPPoE server ${s['service-name'] || s.interface || '?'} uses profile ${name}, which has no local address.`,
          );
      }
  }

  // Connected before, not any more.
  const lost = (what: string, was: string[], now: string[], unread: boolean) => {
    const gone = was.filter((n) => !now.includes(n));
    if (!gone.length) return;
    reasons.push(
      unread
        ? `The panel could not read the router’s ${what}s.`
        : `${what} ${gone.join(', ')} no longer uses our RADIUS.`,
    );
  };
  lost('Hotspot profile', expected.hotspotProfiles, hotspotProfiles, !r.hotspots || !r.hotspotProfiles);
  lost('DHCP server', expected.dhcpServers, dhcpServers, !r.dhcp);

  return {
    ok: !reasons.length,
    reason: reasons.join(' '),
    otherFirst: behind.length > 0,
    services: { ppp: hasPppoe || expected.ppp, ...connected },
  };
}
