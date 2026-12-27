import { isIP } from 'node:net';

type Row = Record<string, string>;

/** The interface part of one gateway word: "10.0.0.1%ether1" → ether1, "pppoe-out1" → itself, a bare IP → null. */
function ifaceOf(gw: string | undefined): string | null {
  const first = gw?.split(',')[0]?.trim();
  if (!first) return null;
  const pct = first.lastIndexOf('%');
  if (pct >= 0) return first.slice(pct + 1).trim() || null;
  return isIP(first) ? null : first;
}

/** Every interface a default route leaves by, in any table and also when not active now (read as for uplinkOf). */
export const uplinksOf = (rows: readonly Row[]): string[] => [
  ...new Set(
    rows.flatMap((r) => {
      const status = r['gateway-status'] ?? '';
      return [
        ...[...status.matchAll(/reachable via\s+([^,]+)/g)].map((m) => m[1]!.trim()),
        ...[r['immediate-gw'], r.gateway].flatMap((x) => (x ?? '').split(',').map(ifaceOf)),
        ...status.split(',').map((x) => ifaceOf(/^\s*(\S+) (?:un)?reachable/.exec(x)?.[1])),
      ].filter((x): x is string => !!x);
    }),
  ),
];

/**
 * The interface of the main table's default route, from `/ip/route/print ?dst-address=0.0.0.0/0` rows (RouterOS 6
 * and 7): the active, enabled route with the lowest distance. Null when no route says which interface it leaves by.
 */
export function uplinkOf(rows: readonly Row[]): string | null {
  const routes = rows
    .filter(
      (r) =>
        r.disabled !== 'true' &&
        r.active !== 'false' &&
        !r['routing-mark'] &&
        (!r['routing-table'] || r['routing-table'] === 'main'),
    )
    .sort((a, b) => Number(a.distance ?? 1) - Number(b.distance ?? 1));
  for (const r of routes) {
    // v6: "10.0.0.1 reachable via  ether1" (or "pppoe-out1 reachable"); v7: immediate-gw "10.0.0.1%ether1".
    const via = /reachable via\s+([^,]+)/.exec(r['gateway-status'] ?? '')?.[1]?.trim();
    const iface =
      via ||
      ifaceOf(r['immediate-gw']) ||
      ifaceOf(r.gateway) ||
      ifaceOf(/^(\S+) reachable/.exec(r['gateway-status'] ?? '')?.[1]);
    if (iface) return iface;
  }
  return null;
}
