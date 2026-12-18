// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every API call goes through these two spies; answers are synthetic. The "server" keeps what PUT saved.
const GET = vi.fn(async (path: string, _o?: unknown) => ({
  data: path === '/api/v1/auth/preferences' ? saved : (answers[path] ?? {}),
}));
const PUT = vi.fn(async (_path: string, o: { body: { dashboardHidden: string[] } }) => {
  saved = { dashboardHidden: o.body.dashboardHidden, dashboardOrder: [] };
  return { data: saved };
});
let saved: { dashboardHidden: string[]; dashboardOrder: string[] } = {
  dashboardHidden: [],
  dashboardOrder: [],
};
const answers: Record<string, unknown> = {
  '/api/v1/sessions/summary': { onlineUsers: 7, byNas: [] },
  '/api/v1/nas': { items: [] },
  '/api/v1/radius/tail': { events: [] },
  '/api/v1/radius/auth-log/summary': { accepted: 3, rejected: 1, byHour: [] },
};
let perms = new Set(['sessions.read', 'nas.read']);

vi.mock('@/lib/api', () => ({
  api: { GET: (p: string, o?: unknown) => GET(p, o as never), PUT: (p: string, o: never) => PUT(p, o) },
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/auth', () => ({ useCan: () => (p: string) => perms.has(p) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('next/dynamic', () => ({ default: () => () => <div data-testid="chart" /> }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: { href: string; children: ReactNode }) => (
    <a href={href} {...p}>
      {children}
    </a>
  ),
}));

const { ResellerNetwork } = await import('./reseller-dashboard');

const PREFS = ['me', 'preferences'];
const called = (path: string) => GET.mock.calls.some((c) => c[0] === path);

function setup(hidden: string[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The dashboard mounts its sections only after preferences loaded: same here.
  saved = { dashboardHidden: hidden, dashboardOrder: [] };
  qc.setQueryData(PREFS, saved);
  const ui = () => (
    <QueryClientProvider client={qc}>
      <ResellerNetwork />
    </QueryClientProvider>
  );
  const r = render(ui());
  return { qc, rerender: () => r.rerender(ui()) };
}
const tailQuery = (qc: QueryClient) => qc.getQueryCache().find({ queryKey: ['radius', 'tail', 'dashboard'] });

beforeEach(() => {
  GET.mockClear();
  PUT.mockClear();
  perms = new Set(['sessions.read', 'nas.read']);
});
afterEach(cleanup);

describe('My network blocks', () => {
  it('all three on by default; Customers online keeps its link to sessions', async () => {
    setup([]);
    await waitFor(() => expect(called('/api/v1/radius/tail')).toBe(true));
    expect(called('/api/v1/radius/auth-log/summary')).toBe(true);
    expect(screen.getByText('Customers online').closest('a')?.getAttribute('href')).toBe('/admin/sessions');
    expect(screen.getByRole('heading', { name: 'Live log' })).toBeTruthy();
  });

  it('a hidden block mounts nothing: no request, no query, no polling timer', async () => {
    const { qc } = setup(['r-net-log']);
    await waitFor(() => expect(called('/api/v1/radius/auth-log/summary')).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('heading', { name: 'Live log' })).toBeNull();
    expect(called('/api/v1/radius/tail')).toBe(false);
    // No query means no refetchInterval timer for it.
    expect(tailQuery(qc)).toBeUndefined();
  });

  it('nothing at all runs when every block is hidden and there is no routers list', async () => {
    perms = new Set(['sessions.read']);
    const setInterval = vi.spyOn(globalThis, 'setInterval');
    setup(['r-net-online', 'r-net-logins', 'r-net-log']);
    await new Promise((r) => setTimeout(r, 50));
    expect(GET).not.toHaveBeenCalled();
    expect(setInterval).not.toHaveBeenCalled();
    setInterval.mockRestore();
  });

  it('all off: an empty state with Customize', () => {
    setup(['r-net-online', 'r-net-logins', 'r-net-log']);
    expect(screen.getByText('Customers online, logins and the live log are all hidden.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Customize/ })).toHaveLength(2);
  });

  it('Customize saves via the preferences call, starts the block again and survives a re-render', async () => {
    const { qc, rerender } = setup(['r-net-log', 'r-wallet']);
    expect(called('/api/v1/radius/tail')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Live log' }));
    await waitFor(() => expect(PUT).toHaveBeenCalledTimes(1));
    // The whole saved list, with the block switched back on and the dashboard's own ids kept.
    expect(PUT.mock.calls[0]![1].body.dashboardHidden).toEqual(['r-wallet']);
    await waitFor(() => expect(called('/api/v1/radius/tail')).toBe(true));
    expect(tailQuery(qc)).toBeDefined();
    rerender();
    expect(screen.getByRole('heading', { name: 'Live log' })).toBeTruthy();
    expect(qc.getQueryData<{ dashboardHidden: string[] }>(PREFS)?.dashboardHidden).toEqual(['r-wallet']);
  });
});
