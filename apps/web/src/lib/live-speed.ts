/** Routers picked on the dashboard "Live network speed" card, remembered per user in this browser. */
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The API accepts at most this many routers in one request (nasIds). */
export const MAX_ROUTER_PICK = 50;

const key = (userId: string) => `isp.live-speed.routers:${userId}`;
const isId = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{24}$/.test(x);
const storage = (): Store | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // blocked storage (privacy settings)
  }
};

/** The saved pick; [] = all routers. Anything unreadable counts as "all routers". */
export function loadRouterPick(userId: string, store: Store | undefined = storage()): string[] {
  try {
    const v: unknown = JSON.parse(store?.getItem(key(userId)) ?? '[]');
    return Array.isArray(v) ? [...new Set(v.filter(isId))].slice(0, MAX_ROUTER_PICK) : [];
  } catch {
    return [];
  }
}

export function saveRouterPick(userId: string, ids: string[], store: Store | undefined = storage()): void {
  try {
    if (ids.length) store?.setItem(key(userId), JSON.stringify(ids));
    else store?.removeItem(key(userId));
  } catch {
    // Full or blocked storage: the pick just is not remembered.
  }
}

/** Adds or removes one router; at most MAX_ROUTER_PICK. */
export function togglePick(pick: readonly string[], id: string): string[] {
  if (pick.includes(id)) return pick.filter((x) => x !== id);
  return pick.length >= MAX_ROUTER_PICK ? [...pick] : [...pick, id];
}
