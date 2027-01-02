// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const R = 'a'.repeat(24);
const GET = vi.fn();
const download = vi.fn(async () => {});
vi.mock('@/lib/api', () => ({
  api: { GET: (p: string, o: unknown) => GET(p, o) },
  unwrap: async (r: Promise<unknown>) => r,
  download: (...a: unknown[]) => download(...(a as [])),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { MoveReadyCard, CheckListCard } = await import('./move-lists');
const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {ui}
    </QueryClientProvider>,
  );
beforeEach(() => {
  GET.mockReset().mockImplementation(async (p: string, o: { params: { query?: { list?: string } } }) => {
    if (p.endsWith('/check-list'))
      return {
        count: 1,
        items: [
          {
            id: 'c'.repeat(24),
            username: 'town.user',
            name: 'T',
            phone: '+919200000001',
            address: 'Noida, Noida',
            problems: ['Address is only the town'],
          },
        ],
      };
    const list = o.params.query!.list;
    return {
      counts: { ready: 4, waiting: 2, unknown: 1 },
      items: [
        list === 'unknown'
          ? { id: null, username: 'ghost', name: null, note: 'Last asked today' }
          : {
              id: 'b'.repeat(24),
              username: 'late.user',
              name: 'L',
              note: 'Expired here, but online through the old system',
            },
      ],
    };
  });
});
afterEach(cleanup);

it('shows the three numbers, the reason of each waiting customer, and downloads the open list', async () => {
  wrap(<MoveReadyCard resellerId={R} />);
  expect(await screen.findByText('Expired here, but online through the old system')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Ready (4)' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Not here (1)' }));
  expect(await screen.findByText('ghost')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Excel/ }));
  await waitFor(() =>
    expect(download).toHaveBeenCalledWith(
      `/api/v1/resellers/${R}/ready-to-move/export?list=unknown`,
      'move-unknown.xlsx',
    ),
  );
});

it('check list: what is wrong, and a link to correct it', async () => {
  wrap(<CheckListCard resellerId={R} />);
  expect(await screen.findByText('Address is only the town')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'town.user' }).getAttribute('href')).toBe(
    `/admin/subscribers/${'c'.repeat(24)}`,
  );
});
