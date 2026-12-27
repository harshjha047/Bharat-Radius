/**
 * Hotspots and DHCP servers of a router, over its API: which ones there are, and connecting the picked ones to RADIUS.
 * The same settings as the setup script's sections (HOTSPOT_SECTION, DHCP_SECTION). Nothing else is ever changed.
 */
import { AppError } from '../../errors.js';
import { isOurs, type ManualWant } from '../setup-state.js';
import type { RouterOsReply } from './client.js';

type Run = (words: string[]) => Promise<RouterOsReply>;

export interface ServicePick {
  hotspotProfiles: string[];
  dhcpServers: string[];
}
export interface RouterServices {
  /** Per profile in use: RADIUS is a setting of the profile, so every Hotspot on it is connected together. */
  hotspots: { profile: string; servers: { name: string; interface: string }[]; radius: boolean }[];
  dhcpServers: { name: string; interface: string; radius: boolean }[];
  /** The panel's own user has the write policy. */
  canWrite: boolean;
}

const words = (s: string | undefined) => (s ?? '').split(/[,;]/).filter(Boolean);
/** v7's use-radius=accounting (DHCP) is not on: static IPs from RADIUS need yes. */
const on = (v: string | undefined) => v === 'yes' || v === 'true';

/** Enabled RADIUS entries for this server (never asks for the secret). */
const radiusEntries = async (run: Run, radiusIp: string) =>
  (await run(['/radius/print', `?address=${radiusIp}`, '=.proplist=.id,service,comment,disabled'])).re.filter(
    (r) => !on(r.disabled),
  );

type Entry = Record<string, string>;
const lacking = (entries: Entry[], need: string[]) =>
  need.filter((s) => !entries.some((r) => words(r.service).includes(s)));
/** The entry that takes the missing services: only one the panel made. */
function ourEntry(entries: Entry[], radiusIp: string, missing: string[]): Entry {
  const ours = entries.find((r) => (r.comment ?? '').includes('isp-radius'));
  if (!ours)
    throw new AppError(
      409,
      'CONFLICT',
      entries.length
        ? `The RADIUS entry for ${radiusIp} was not made by the panel, so it is left as it is. On the router, add ${missing.join(' and ')} to its service, then try again.`
        : `The router has no RADIUS entry for ${radiusIp}. Set up the router first.`,
    );
  return ours;
}

/** Read-only: the entry that has to take Hotspot logins too, as it is now; null when one serves them already. */
export async function hotspotEntry(run: Run, radiusIp: string): Promise<Entry | null> {
  const entries = await radiusEntries(run, radiusIp);
  return lacking(entries, ['hotspot']).length ? ourEntry(entries, radiusIp, ['hotspot']) : null;
}

/** Read-only. `username` = the panel's login on this router. */
export async function readServices(run: Run, radiusIp: string, username: string): Promise<RouterServices> {
  const entries = await radiusEntries(run, radiusIp);
  const served = (s: string) => entries.some((r) => words(r.service).includes(s));
  const servers = (await run(['/ip/hotspot/print', '=.proplist=name,interface,profile'])).re;
  const profiles = (await run(['/ip/hotspot/profile/print', '=.proplist=name,use-radius'])).re;
  const dhcp = (await run(['/ip/dhcp-server/print', '=.proplist=name,interface,use-radius'])).re;
  const [user] = (await run(['/user/print', `?name=${username}`, '=.proplist=group'])).re;
  const [group] = user?.group
    ? (await run(['/user/group/print', `?name=${user.group}`, '=.proplist=policy'])).re
    : [];
  return {
    hotspots: profiles
      .map((p) => ({
        profile: p.name ?? '',
        servers: servers
          .filter((s) => s.profile === p.name)
          .map((s) => ({ name: s.name ?? '', interface: s.interface ?? '' })),
        radius: on(p['use-radius']) && served('hotspot'),
      }))
      .filter((p) => p.servers.length),
    dhcpServers: dhcp.map((d) => ({
      name: d.name ?? '',
      interface: d.interface ?? '',
      radius: on(d['use-radius']) && served('dhcp'),
    })),
    canWrite: words(group?.policy).includes('write'),
  };
}

/**
 * Connects exactly the picked ones and reads them back. The RADIUS entry serves them first, so a run that stops
 * half-way never leaves a Hotspot asking a server that is not there. Safe to repeat.
 */
export async function connectServices(run: Run, radiusIp: string, pick: ServicePick): Promise<void> {
  const profiles = (await run(['/ip/hotspot/profile/print', '=.proplist=.id,name'])).re;
  const dhcp = (await run(['/ip/dhcp-server/print', '=.proplist=.id,name'])).re;
  const idOf = (rows: Record<string, string>[], name: string) => {
    const id = rows.find((r) => r.name === name)?.['.id'];
    if (!id) throw new AppError(400, 'VALIDATION_FAILED', `"${name}" is not on the router any more`);
    return id;
  };
  const profileIds = pick.hotspotProfiles.map((n) => idOf(profiles, n));
  const dhcpIds = pick.dhcpServers.map((n) => idOf(dhcp, n));

  const need = [...(profileIds.length ? ['hotspot'] : []), ...(dhcpIds.length ? ['dhcp'] : [])];
  const entries = await radiusEntries(run, radiusIp);
  const missing = lacking(entries, need);
  if (missing.length) {
    const ours = ourEntry(entries, radiusIp, missing);
    const service = [...words(ours.service), ...missing].join(',');
    await run(['/radius/set', `=.id=${ours['.id']!}`, `=service=${service}`]);
  }
  for (const id of profileIds)
    await run([
      '/ip/hotspot/profile/set',
      `=.id=${id}`,
      '=use-radius=yes',
      '=radius-accounting=yes',
      '=radius-interim-update=5m',
    ]);
  for (const id of dhcpIds) await run(['/ip/dhcp-server/set', `=.id=${id}`, '=use-radius=yes']);

  const after = await readServices(run, radiusIp, '');
  const lost = [
    ...pick.hotspotProfiles.filter((n) => after.hotspots.some((h) => h.profile === n && !h.radius)),
    ...pick.dhcpServers.filter((n) => after.dhcpServers.some((d) => d.name === n && !d.radius)),
  ];
  if (lost.length)
    throw new AppError(
      502,
      'ROUTER_UNAVAILABLE',
      `The router did not keep the RADIUS setting of ${lost.join(', ')}`,
    );
}

/** Moves our enabled RADIUS entries just before the first other entry. Nothing else changes. */
export async function putServerFirst(run: Run, want: ManualWant): Promise<void> {
  const rows = (
    await run(['/radius/print', '=.proplist=.id,address,authentication-port,accounting-port,disabled'])
  ).re;
  const mine = rows.filter((r) => isOurs(r, want) && !on(r.disabled));
  if (!mine.length)
    throw new AppError(
      409,
      'CONFLICT',
      `The router has no RADIUS entry for ${want.radiusIp}. Set it up first.`,
    );
  const at = rows.findIndex((r) => !mine.includes(r));
  if (at < 0) return;
  for (const r of mine.filter((x) => rows.indexOf(x) > at))
    await run(['/radius/move', `=numbers=${r['.id']!}`, `=destination=${rows[at]!['.id']!}`]);
}
