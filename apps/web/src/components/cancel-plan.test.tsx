// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Subscriber } from '@/lib/queries';

let recharges: object[];
const POST = vi.fn(async (_path: string, _o: { body: unknown }) => ({ data: { id: 's1' } }));
vi.mock('@/lib/api', () => ({
  ApiError: class extends Error {},
  api: {
    GET: async () => ({ data: { items: recharges, nextCursor: null } }),
    POST: (p: string, o: never) => POST(p, o),
  },
  errorText: () => 'failed',
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/auth', () => ({ useCan: () => () => true, useMe: () => ({ data: undefined }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { CancelPlanDialog } = await import('./cancel-plan');
const onDone = vi.fn();
const show = (expiresAt: string | null) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CancelPlanDialog
        s={{ id: 's1', planId: 'p1', expiresAt } as Subscriber}
        planName="Basic 100"
        onClose={vi.fn()}
        onDone={onDone}
      />
    </QueryClientProvider>,
  );
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000 - 1000).toISOString();
beforeEach(() => {
  recharges = [];
  POST.mockClear();
});
afterEach(cleanup);

it('shows the plan, the days lost and that no money comes back; needs a reason of 5 characters', async () => {
  show(inDays(12));
  expect(screen.getByText('Basic 100')).toBeTruthy();
  expect(screen.getByText('12 days')).toBeTruthy();
  expect(screen.getByText(/No money is returned\./)).toBeTruthy();
  const go = screen.getByRole('button', { name: 'Cancel plan' }) as HTMLButtonElement;
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' abc ' } });
  expect(go.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'moving house' } });
  fireEvent.click(go);
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(POST.mock.calls[0]![0]).toBe('/api/v1/subscribers/{id}/cancel-plan');
  expect(POST.mock.calls[0]![1].body).toEqual({ reason: 'moving house' });
  expect(screen.queryByRole('button', { name: 'Refund instead' })).toBeNull();
});

it('offers Refund instead while the latest recharge can still be refunded', async () => {
  recharges = [{ id: 'r1', canRefund: true }];
  show(inDays(12));
  fireEvent.click(await screen.findByRole('button', { name: 'Refund instead' }));
  fireEvent.change(await screen.findByLabelText('Reason'), { target: { value: 'wrong plan' } });
  fireEvent.click(screen.getByRole('button', { name: 'Refund' }));
  await waitFor(() => expect(POST).toHaveBeenCalledTimes(1));
  expect(POST.mock.calls[0]![0]).toBe('/api/v1/recharges/{id}/refund');
});

it('a latest recharge that cannot be refunded offers nothing', async () => {
  recharges = [{ id: 'r1', canRefund: false }];
  show(null);
  expect(screen.getByText('No end date')).toBeTruthy();
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByRole('button', { name: 'Refund instead' })).toBeNull();
});
