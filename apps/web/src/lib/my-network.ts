/**
 * Blocks of the reseller dashboard's "My network" section the user can switch off. Saved with the
 * dashboard's other hidden ids (user preferences), so the choice follows the user across devices.
 */
export const NETWORK_BLOCKS = [
  { id: 'r-net-online', label: 'Customers online' },
  { id: 'r-net-logins', label: 'Logins' },
  { id: 'r-net-log', label: 'Live log' },
] as const;
export type NetworkBlock = (typeof NETWORK_BLOCKS)[number]['id'];

const ids = new Set<string>(NETWORK_BLOCKS.map((b) => b.id));
/** Not dashboard widgets: the dashboard's Customise dialog must keep them, not drop them as stale. */
export const isNetworkBlock = (id: string) => ids.has(id);

/** The whole saved hidden list with one block switched on or off. */
export function setBlock(hidden: Iterable<string>, id: NetworkBlock, on: boolean): string[] {
  const next = new Set(hidden);
  if (on) next.delete(id);
  else next.add(id);
  return [...next];
}

/**
 * Columns of the section on wide screens: the side column (customers online, routers) is narrow,
 * the others share the rest, so hiding a block lets the remaining ones fill the row.
 */
export function networkGrid(side: boolean, wide: number): string {
  if (side && wide === 2) return 'lg:grid-cols-[220px_minmax(0,1fr)_minmax(0,360px)]';
  if (side && wide === 1) return 'lg:grid-cols-[220px_minmax(0,1fr)]';
  if (!side && wide === 2) return 'lg:grid-cols-2';
  return '';
}
