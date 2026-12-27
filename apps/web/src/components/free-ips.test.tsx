// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GET = vi.fn();
vi.mock('@/lib/api', () => ({
  api: { GET: (p: string, o: unknown) => GET(p, o) },
  unwrap: async (r: Promise<unknown>) => r,
}));

const { FreeIps } = await import('./free-ips');

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const router = (id: string, name: string, ip: string, canManage = true) => ({ id, name, ip, canManage });
const free: Record<string, unknown> = {
  [A]: { items: [{ address: '203.0.113.9', pool: 'fx' }], hasPool: true },
  [B]: { items: [], hasPool: false },
};
const show = (lastIp: string | null) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FreeIps listId="ips" lastIp={lastIp} />
    </QueryClientProvider>,
  );
const offered = () =>
  [...document.querySelectorAll('#ips option')].map((o) => (o as HTMLOptionElement).value);

beforeEach(() => {
  GET.mockReset().mockImplementation(async (p: string, o: { params: { path?: { id: string } } }) =>
    p === '/api/v1/nas'
      ? {
          items: [
            router(A, 'North', '192.0.2.1'),
            router(B, 'South', '192.0.2.2'),
            router('c'.repeat(24), 'ISP core', '192.0.2.3', false),
          ],
        }
      : free[o.params.path!.id],
  );
});
afterEach(cleanup);

describe('FreeIps', () => {
  it('lists the free addresses of the router of the last login, without asking for it', async () => {
    show('192.0.2.1');
    await waitFor(() => expect(offered()).toEqual(['203.0.113.9']));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText(/North/)).toBeTruthy();
  });

  it('without a login: the router is picked first, only from the ones the user manages', async () => {
    show(null);
    const select = await screen.findByRole('combobox');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Pick the router first…',
      'North',
      'South',
    ]);
    expect(offered()).toEqual([]);
    fireEvent.change(select, { target: { value: A } });
    await waitFor(() => expect(offered()).toEqual(['203.0.113.9']));
  });

  it('a last login through a router the user does not manage asks for one, and does not name it', async () => {
    show('192.0.2.3');
    expect(await screen.findByRole('combobox')).toBeTruthy();
    expect(screen.queryByText(/ISP core/)).toBeNull();
  });

  it('a router without a Fixed pool says so, with a link to its IP pools', async () => {
    show('192.0.2.2');
    expect(await screen.findByText(/No public addresses saved for this router/)).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe(`/admin/routers/${B}?tab=pools`);
  });
});
