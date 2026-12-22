import { isValidElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// One subscriber holding two current sessions.
const SUMMARY = { online: 2, onlineUsers: 1, stale: 0, byNas: [] };

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({
    data: queryKey.join('/') === 'sessions/summary' ? SUMMARY : undefined,
    isLoading: false,
    isError: false,
  }),
  useMutation: vi.fn(),
  useQueryClient: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn() }));
vi.mock('@/lib/auth', () => ({ useCan: () => () => true }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/dashboard-widgets', () => ({
  useSubscriberSummary: () => ({ data: undefined, isLoading: false, isError: false }),
}));
vi.mock('@/components/stat-card', () => ({ StatCard: () => null, StatCardSkeleton: () => null }));

const { glanceWidget, useGlanceCards } = await import('./at-a-glance');
const { layoutFor } = await import('./dashboard-config');

const propsOf = (node: ReactNode) => {
  if (!isValidElement<{ value: string }>(node)) throw new Error('not an element');
  return node.props;
};

describe.each([
  ['staff', 'stat-'],
  ['reseller', 'r-stat-'],
] as const)('%s dashboard cards', (kind, prefix) => {
  const cards = useGlanceCards(kind);
  const widgets = cards.map(glanceWidget);
  const status = [`${prefix}suspended`, `${prefix}disabled`, `${prefix}terminated`];
  const visible = (order: string[], hidden: string[]) =>
    widgets.filter(layoutFor(widgets, order, new Set(hidden)).isShown).map((w) => w.id);

  it('counts a subscriber with two current sessions as one online', () => {
    const online = cards.find((c) => c.id === `${prefix}online`)!;
    expect(propsOf(online.render()).value).toBe('1');
  });

  it('shows Suspended, Disabled and Terminated by default', () => {
    expect(visible([], [])).toEqual(expect.arrayContaining(status));
  });

  it('keeps them off for a user who saved them as hidden', () => {
    const shown = visible([`${prefix}total`], status);
    expect(shown).not.toContain(status[0]);
    expect(shown).not.toContain(status[1]);
  });
});
