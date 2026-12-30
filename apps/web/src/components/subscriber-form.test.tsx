// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Subscriber } from '@/lib/queries';

let belowLevel1: boolean;
const plans = ['Basic 100', 'Basic 200'].map((name, i) => ({
  id: `p${i + 1}`,
  name,
  status: 'active',
  validityDays: 30,
  billingTypes: ['prepaid'],
  reseller: null,
}));
vi.mock('@/lib/api', () => ({
  ApiError: class extends Error {},
  api: { GET: () => new Promise(() => {}) },
  errorText: () => 'failed',
  unwrap: async (r: Promise<{ data: unknown }>) => (await r).data,
}));
vi.mock('@/lib/auth', () => ({
  useCan: () => (p: string) => p === 'plans.read',
  useMe: () => ({ data: { user: { type: 'reseller' }, belowLevel1 } }),
  useAdvancedAddressing: () => false,
}));

const { SubscriberForm } = await import('./subscriber-form');
const HINT = 'Choose the new plan in a recharge.';

/** The plan names offered when editing a customer whose period ends in `days` (null: no date). */
function offered(days: number | null, radiusState = days !== null && days < 0 ? 'expired' : 'active') {
  const customer = {
    id: 's1',
    username: 'test1',
    name: 'Test Customer',
    phone: '+919876543210',
    address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    billingType: 'prepaid',
    connectionType: 'pppoe',
    planId: 'p1',
    expiresAt: days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString(),
    radiusState,
    network: {},
    tags: [],
  } as unknown as Subscriber;
  const client = new QueryClient();
  client.setQueryData(['plans', 'all'], { items: plans, nextCursor: null });
  render(
    <QueryClientProvider client={client}>
      <SubscriberForm subscriber={customer} submitting={false} onSubmit={vi.fn()} onCancel={vi.fn()} />
    </QueryClientProvider>,
  );
  return plans.map((p) => p.name).filter((name) => screen.queryByRole('option', { name }));
}

beforeEach(() => {
  belowLevel1 = true;
});
afterEach(cleanup);

it('below level 1, a running period: only the current plan, and where to change it', async () => {
  expect(offered(10)).toEqual(['Basic 100']);
  expect(screen.getByText(HINT)).toBeTruthy();
});

it.each([
  ['expired', -1],
  ['without a date', null],
])('below level 1, %s: every plan', (_what, days) => {
  expect(offered(days)).toEqual(['Basic 100', 'Basic 200']);
  expect(screen.queryByText(HINT)).toBeNull();
});

it('below level 1, just expired while the clock of this computer is behind the server: every plan', () => {
  expect(offered(0.001, 'expired')).toEqual(['Basic 100', 'Basic 200']);
});

it('level 1: every plan, also in a running period', () => {
  belowLevel1 = false;
  expect(offered(10)).toEqual(['Basic 100', 'Basic 200']);
  expect(screen.queryByText(HINT)).toBeNull();
});
