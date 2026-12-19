// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const C = 'c'.repeat(24);
type Q = { nasIds?: string; choices?: string };
type Call = { query: Q; signal: AbortSignal };

/** Synthetic live-speed answers; `hold` keeps the next matching request pending until aborted. */
let choices: { id: string; name: string; monitored: boolean; reason: string | null }[] = [];
let hold: ((q: Q) => boolean) | null = null;
const calls: Call[] = [];
const GET = vi.fn((_path: string, o: { params: { query: Q }; signal: AbortSignal }) => {
  const call = { query: o.params.query, signal: o.signal };
  calls.push(call);
  if (hold?.(call.query)) return new Promise<never>(() => {});
  const ids = call.query.nasIds?.split(',') ?? choices.filter((c) => c.monitored).map((c) => c.id);
  return Promise.resolve({
    data: {
      at: new Date().toISOString(),
      rxBps: 1000,
      txBps: 500,
      routers: ids.map((id) => ({ id, name: id.slice(0, 3), rxBps: 500, txBps: 250, ok: true })),
      ...(call.query.choices === '1' ? { choices } : {}),
    },
  });
});

vi.mock('@/lib/api', () => ({
  api: { GET: (p: string, o: never) => GET(p, o) },
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
  ApiError: class extends Error {},
}));
let canWrite = true;
vi.mock('@/lib/auth', () => ({
  useMe: () => ({ data: { user: { id: 'u-test' } } }),
  useCan: () => (p: string) => p !== 'nas.write' || canWrite,
}));
vi.mock('@/lib/queries', () => ({ usePlans: () => ({ data: undefined }) }));
vi.mock('next/dynamic', () => ({ default: () => () => <div data-testid="chart" /> }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));

const { LiveSpeedCard } = await import('./dashboard-widgets');

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <LiveSpeedCard />
    </QueryClientProvider>,
  );
}
const picker = () => screen.getByRole('button', { name: 'Routers in the chart' }) as HTMLButtonElement;
/** Radix opens the menu on pointer down (primary button). */
const openPicker = () => fireEvent.pointerDown(picker(), { button: 0, ctrlKey: false, pointerType: 'mouse' });

beforeEach(() => {
  GET.mockClear();
  calls.length = 0;
  hold = null;
  localStorage.clear();
});
afterEach(cleanup);

describe('Live network speed router picker', () => {
  it('is visible while loading (disabled) and asks for the router list on first load only', async () => {
    choices = [
      { id: A, name: 'Alpha', monitored: true, reason: null },
      { id: B, name: 'Bravo', monitored: true, reason: null },
    ];
    setup();
    expect(picker().disabled).toBe(true);
    await waitFor(() => expect(picker().disabled).toBe(false));
    expect(calls[0]!.query).toEqual({ choices: '1' });
    expect(screen.getByText('Monitored ports on 2 routers · updates every 3 s')).toBeTruthy();
  });

  it('with one monitored router: still shown, disabled, with the reason as a tooltip', async () => {
    choices = [
      { id: A, name: 'Alpha', monitored: true, reason: null },
      { id: B, name: 'Bravo', monitored: false, reason: 'no monitored port' },
    ];
    setup();
    await waitFor(() => expect(screen.getByText(/Monitored ports on 1 router/)).toBeTruthy());
    expect(picker().disabled).toBe(true);
    expect(picker().parentElement?.getAttribute('title')).toBe('Only one router has a monitored port');
    // The fix is one click away: Routers → Detect uplink ports.
    expect(screen.getByRole('link', { name: 'Detect uplink ports' }).getAttribute('href')).toBe(
      '/admin/routers?detect=1',
    );
  });

  it('no link for someone who may not change routers', async () => {
    canWrite = false;
    choices = [
      { id: A, name: 'Alpha', monitored: true, reason: null },
      { id: B, name: 'Bravo', monitored: false, reason: 'no monitored port' },
    ];
    try {
      setup();
      await waitFor(() => expect(picker().parentElement?.getAttribute('title')).toBeTruthy());
      expect(screen.queryByRole('link', { name: 'Detect uplink ports' })).toBeNull();
    } finally {
      canWrite = true;
    }
  });

  it('a new pick aborts the request in flight and starts a new query for that pick', async () => {
    choices = [
      { id: A, name: 'Alpha', monitored: true, reason: null },
      { id: B, name: 'Bravo', monitored: true, reason: null },
      { id: C, name: 'Charlie', monitored: false, reason: 'no monitored port' },
    ];
    setup();
    await waitFor(() => expect(picker().disabled).toBe(false));
    // Opening the picker asks for the list again; keep that request in flight.
    hold = (q) => q.choices === '1';
    openPicker();
    await waitFor(() => expect(calls.at(-1)!.query.choices).toBe('1'));
    const inFlight = calls.at(-1)!;
    // The list from the first load is shown; a router without a monitored port cannot be picked.
    const charlie = await screen.findByRole('menuitemcheckbox', { name: /Charlie/ });
    expect(charlie.getAttribute('aria-disabled')).toBe('true');
    hold = null;
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Alpha/ }));
    await waitFor(() => expect(calls.some((c) => c.query.nasIds === A)).toBe(true));
    expect(inFlight.signal.aborted).toBe(true);
    await waitFor(() => expect(screen.getByText(/Monitored ports on 1 router/)).toBeTruthy());
    expect(JSON.parse(localStorage.getItem('isp.live-speed.routers:u-test')!)).toEqual([A]);
  });
});
