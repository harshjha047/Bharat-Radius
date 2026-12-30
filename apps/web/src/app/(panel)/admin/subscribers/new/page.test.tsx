// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let belowLevel1: boolean;
let mayRecharge: boolean;
const replace = vi.fn();
const POST = vi.fn(async (_path: string, o: { body: Record<string, unknown> }) => ({
  data: {
    id: 's1',
    name: 'Test Customer',
    username: 'test1',
    status: 'active',
    planId: 'p1',
    reseller: null,
    ...(o.body.pppoePassword ? {} : { pppoePassword: 'made-up-pw' }),
  },
}));
const plan = {
  id: 'p1',
  name: 'Basic 100',
  status: 'active',
  validityDays: 30,
  billingTypes: ['prepaid', 'postpaid'],
  reseller: null,
};
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/api', () => ({
  ApiError: class extends Error {},
  api: {
    // A quote that never answers: the window itself is what is tested here.
    GET: (p: string) =>
      p === '/api/v1/plans'
        ? Promise.resolve({ data: { items: [plan], nextCursor: null } })
        : new Promise(() => {}),
    POST: (p: string, o: never) => POST(p, o),
  },
  errorText: () => 'failed',
  idem: () => ({}),
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/auth', () => ({
  useCan: () => (p: string) => p === 'plans.read' || (p === 'recharges.create' && mayRecharge),
  useMe: () => ({ data: { user: { type: 'reseller' }, belowLevel1 } }),
  useAdvancedAddressing: () => false,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const { default: Page } = await import('./page');
const LATER = 'The customer goes online after the first recharge.';

async function save(password = '') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Page />
    </QueryClientProvider>,
  );
  await screen.findByRole('option', { name: 'Basic 100' });
  for (const [label, value] of [
    ['PPPoE username', 'test1'],
    ['PPPoE password', password],
    ['Plan', 'p1'],
    ['Name', 'Test Customer'],
    ['Mobile', '9876543210'],
    ['Address', '1 Main Rd'],
    ['PIN code', '110001'],
    ['City', 'Delhi'],
    ['State', 'Delhi'],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const seen = {
    date: screen.queryByLabelText('Valid until'),
    later: screen.queryByText(LATER),
    postpaid: screen.queryByRole('option', { name: 'Postpaid' }),
  };
  fireEvent.click(screen.getByRole('button', { name: 'Create subscriber' }));
  await waitFor(() => expect(POST).toHaveBeenCalledTimes(1));
  return { seen, body: POST.mock.calls[0]![1].body };
}

beforeEach(() => {
  belowLevel1 = true;
  mayRecharge = true;
  POST.mockClear();
  replace.mockClear();
});
afterEach(cleanup);

it('below level 1: no date and no postpaid; the recharge window opens after the password', async () => {
  const { seen, body } = await save();
  expect(seen.date).toBeNull();
  expect(seen.later).toBeTruthy();
  expect(seen.postpaid).toBeNull();
  expect(body).not.toHaveProperty('expiresAt');
  expect(await screen.findByText('Subscriber created')).toBeTruthy();
  expect(screen.queryByText('Recharge Test Customer')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to recharge' }));
  expect(await screen.findByText('Recharge Test Customer')).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
  // Closing it without a recharge leads to the customer.
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/subscribers/s1'));
});

it('below level 1 with a typed password: the recharge window opens at once', async () => {
  await save('typed-pw');
  expect(await screen.findByText('Recharge Test Customer')).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
});

it('below level 1 without the recharge permission: straight to the customer', async () => {
  mayRecharge = false;
  await save('typed-pw');
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/subscribers/s1'));
  expect(screen.queryByText('Recharge Test Customer')).toBeNull();
});

it('level 1 and staff: the date from the plan, postpaid, and no recharge window, as before', async () => {
  belowLevel1 = false;
  const { seen, body } = await save('typed-pw');
  expect(seen.date).toBeTruthy();
  expect(seen.later).toBeNull();
  expect(seen.postpaid).toBeTruthy();
  expect(body.expiresAt).toBeTruthy();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/subscribers/s1'));
  expect(screen.queryByText('Recharge Test Customer')).toBeNull();
});
