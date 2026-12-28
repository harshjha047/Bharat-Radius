// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const item = (planId: string, over: object) => ({
  planId,
  planName: `Plan ${planId}`,
  planPricePaise: 10_000,
  gstRatePercent: 18,
  walletPricePaise: 8_000,
  customerPricePaise: 13_000,
  yourCostPaise: null,
  active: true,
  custom: true,
  ...over,
});
let rates: object;
const PUT = vi.fn(async (_path: string, _o: { body: unknown }) => ({ data: rates }));
vi.mock('@/lib/api', () => ({
  ApiError: class extends Error {},
  api: { GET: async () => ({ data: rates }), PUT: (p: string, o: never) => PUT(p, o) },
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/billing', () => ({
  TopUpDialog: () => null,
  WalletStateBadge: () => null,
  toPaise: (s: string) => (/^\d+(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null),
}));

const { ResellerRates } = await import('./reseller-billing');
const show = (mine: boolean) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ResellerRates resellerId="r1" mine={mine} />
    </QueryClientProvider>,
  );
afterEach(cleanup);

it('My prices: assigned plans only, own cost read-only, customer price saved with its GST total shown', async () => {
  rates = {
    canSetWalletPrices: false,
    canSetCustomerPrices: true,
    walletModel: 'prepaid',
    sharePercent: null,
    items: [item('a', {}), item('b', { active: false })],
  };
  show(true);
  const price = await screen.findByLabelText('Customer price for Plan a');
  expect(screen.queryByText('Plan b')).toBeNull();
  expect(screen.queryByLabelText('Wallet price for Plan a')).toBeNull();
  expect(screen.queryByText('Billing model')).toBeNull();
  expect(screen.queryByText(/MRP/)).toBeNull();
  expect(screen.getByText('₹80.00')).toBeTruthy();
  fireEvent.change(price, { target: { value: '150' } });
  expect(screen.getByText('₹177.00 with GST')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save (1)' }));
  await waitFor(() => expect(PUT).toHaveBeenCalledTimes(1));
  expect(PUT.mock.calls[0]![1].body).toEqual({ rates: [{ planId: 'a', customerPricePaise: 15_000 }] });
});

it('Prices tab: marks only a price below the parent’s own cost', async () => {
  rates = {
    canSetWalletPrices: true,
    canSetCustomerPrices: false,
    walletModel: 'prepaid',
    sharePercent: null,
    items: [
      item('low', { walletPricePaise: 6_999, yourCostPaise: 7_000 }),
      item('equal', { walletPricePaise: 7_000, yourCostPaise: 7_000 }),
      item('free', { walletPricePaise: 1 }),
    ],
  };
  show(false);
  const low = await screen.findByLabelText('Wallet price for Plan low');
  expect(screen.getAllByText('Below your cost')).toHaveLength(1);
  fireEvent.change(low, { target: { value: '70' } });
  expect(screen.queryByText('Below your cost')).toBeNull();
});
