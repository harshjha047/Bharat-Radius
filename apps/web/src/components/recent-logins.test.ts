import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  query: {} as { data?: unknown; isError?: boolean; error?: unknown },
  options: undefined as { refetchInterval?: number } | undefined,
  permissions: [] as string[],
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { refetchInterval?: number }) => {
    state.options = options;
    return { isError: false, ...state.query, refetch: vi.fn() };
  },
}));
vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn(), ApiError: class extends Error {} }));
vi.mock('@/lib/auth', () => ({ useCan: () => (p: string) => state.permissions.includes(p) }));

const { RecentLogins } = await import('./recent-logins');
const html = () => renderToStaticMarkup(createElement(RecentLogins));

const entry = {
  id: '1',
  at: '2026-12-01T10:00:00.000Z',
  username: 'ravi01',
  subscriberId: 'a'.repeat(24),
  accepted: true,
  reason: null,
};

describe('RecentLogins', () => {
  beforeEach(() => {
    state.query = {};
    state.permissions = ['sessions.read', 'subscribers.read'];
  });

  it('lists accepted and rejected logins with the time and any recorded reason', () => {
    state.query = {
      data: {
        items: [entry, { ...entry, id: '2', username: 'meena', accepted: false, reason: 'Wrong password' }],
      },
    };
    const out = html();
    expect(out).toContain('Accepted');
    expect(out).toContain('Rejected');
    expect(out).toContain('dateTime="2026-12-01T10:00:00.000Z"');
    expect(out.match(/Wrong password/g)).toHaveLength(1);
    expect(out).toContain(`href="/admin/subscribers/${entry.subscriberId}"`);
    expect(state.options?.refetchInterval).toBe(60_000);
  });

  it('does not link to the subscriber without permission to view subscribers', () => {
    state.permissions = ['sessions.read'];
    state.query = { data: { items: [entry] } };
    const out = html();
    expect(out).toContain('ravi01');
    expect(out).not.toContain('/admin/subscribers/');
  });

  it('says when there are no logins', () => {
    state.query = { data: { items: [] } };
    expect(html()).toContain('No Radius logins in the last 24 hours.');
  });

  it('shows a failed lookup with a retry, not an empty list', () => {
    state.query = { isError: true, error: new Error('Radius database is unavailable') };
    const out = html();
    expect(out).toContain('Radius database is unavailable');
    expect(out).toContain('Try again');
    expect(out).not.toContain('No Radius logins');
  });
});
