// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const plans = [
  { id: 'cheap', name: 'Basic 100', status: 'active', billingTypes: ['prepaid'] },
  { id: 'fast', name: 'Fast 1 day', status: 'active', billingTypes: ['prepaid'] },
];
/** The answer for the fast plan waits until the test lets it through. */
let answerFast: () => void;
const quoteOf = (planId: string) => ({
  plan: { id: planId, name: planId, validityDays: 1 },
  quantity: 1,
  walletPricePaise: 100,
  walletBalancePaise: 10_000,
  walletUnlimited: false,
  customerPricePaise: 100,
  customerTotalPaise: 100,
  periodStart: '2026-12-31T06:00:00.000Z',
  newExpiresAt: '2026-12-31T18:29:59.000Z',
  walletModel: 'prepaid',
  sharePercent: null,
  canOverride: false,
  maxExpiresAt: null,
  unusedDaysEnding: planId === 'fast' ? 90 : 0,
  currentPlanName: 'Basic 100',
});
vi.mock('@/lib/api', () => ({
  ApiError: class extends Error {},
  api: {
    GET: async (_p: string, o: { params: { query: { planId: string } } }) => {
      const { planId } = o.params.query;
      if (planId === 'fast') await new Promise<void>((r) => (answerFast = r));
      return { data: quoteOf(planId) };
    },
  },
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/auth', () => ({
  useCan: () => () => true,
  useMe: () => ({ data: { user: { type: 'reseller' } } }),
}));
vi.mock('@/lib/queries', () => ({ usePlans: () => ({ plans }), planFitsOwner: () => true }));

const { PaymentLinkDialog, RechargeDialog } = await import('./billing');
const customer = { id: 's1', name: 'Test', planId: 'cheap', status: 'active', billingType: 'prepaid' };
const show = (Dialog: typeof RechargeDialog | typeof PaymentLinkDialog) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Dialog subscriber={customer as never} open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
afterEach(cleanup);

it('the recharge window says how many days end, and cannot be confirmed before it does', async () => {
  show(RechargeDialog);
  await waitFor(() => expect(button('Recharge').disabled).toBe(false));
  expect(screen.queryByText(/will end/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Plan'), { target: { value: 'fast' } });
  await waitFor(() => expect(button('Recharge').disabled).toBe(true));
  answerFast();
  expect(
    await screen.findByText('The new plan starts today. 90 unused days of Basic 100 will end.'),
  ).toBeTruthy();
  expect(button('Recharge').disabled).toBe(false);
});

it('the payment link window says it too', async () => {
  show(PaymentLinkDialog);
  fireEvent.change(await screen.findByLabelText('Plan'), { target: { value: 'fast' } });
  await waitFor(() => expect(button('Create link').disabled).toBe(true));
  answerFast();
  expect(await screen.findByText(/unused days of Basic 100 will end \(90 days today\)/)).toBeTruthy();
});
