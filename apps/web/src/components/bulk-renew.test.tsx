// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const item = (id: string, name: string, status: 'eligible' | 'skipped', reason: string | null = null) => ({
  subscriber: { id, name, username: null, customerNo: id.slice(0, 4) },
  status,
  reason,
  plan: { id: 'p'.repeat(24), name: 'Fibre 100' },
  walletPricePaise: status === 'eligible' ? 10_000 : 0,
  customerPricePaise: 10_000,
  taxPaise: 1_800,
  customerTotalPaise: 11_800,
  currentExpiresAt: '2026-12-20T18:29:59.000Z',
  newExpiresAt: status === 'eligible' ? '2027-01-19T18:29:59.000Z' : null,
});
const previewOf = (over: object = {}) => ({
  items: [item(A, 'Asha Rao', 'eligible'), item(B, 'Bala Iyer', 'skipped', 'postpaid')],
  eligible: 1,
  skipped: 1,
  payment: 'wallet',
  walletTotalPaise: 10_000,
  customerTotalPaise: 11_800,
  totalPaise: 10_000,
  walletBalancePaise: 50_000,
  walletUnlimited: false,
  shortfallPaise: 0,
  previewHash: '1'.repeat(64),
  ...over,
});

class FakeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
const POST = vi.fn();
vi.mock('@/lib/api', () => ({
  api: { POST: (p: string, o: unknown) => POST(p, o) },
  unwrap: async (r: Promise<unknown>) => r,
  ApiError: FakeApiError,
}));
vi.mock('@/lib/auth', () => ({
  useMe: () => ({ data: { user: { type: 'reseller' } } }),
  useCan: () => () => true,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { BulkRenewDialog } = await import('./bulk-renew');

function setup() {
  const onDone = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <BulkRenewDialog ids={[A, B]} open onOpenChange={() => {}} onDone={onDone} />
    </QueryClientProvider>,
  );
  return { onDone };
}
const confirm = () => screen.getByRole('button', { name: /Confirm/ }) as HTMLButtonElement;

beforeEach(() => POST.mockReset());
afterEach(cleanup);

describe('bulk renewal dialog', () => {
  it('skeleton while previewing, then the table, skipped list with reasons, total and balance', async () => {
    let answer!: (v: unknown) => void;
    POST.mockReturnValueOnce(new Promise((r) => (answer = r)));
    setup();
    expect(screen.getByLabelText('Loading the preview')).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    answer(previewOf());
    await screen.findByText('Asha Rao');
    expect(screen.getByText('Bala Iyer: Postpaid (pays invoices)')).toBeTruthy();
    expect(screen.getByText('Skipped (1)')).toBeTruthy();
    expect(confirm().disabled).toBe(false);
    expect(confirm().textContent).toContain('renew 1');
    expect(POST).toHaveBeenCalledWith('/api/v1/recharges/bulk/preview', { body: { subscriberIds: [A, B] } });
  });

  it('a short wallet: the shortfall is shown and Confirm is disabled', async () => {
    POST.mockResolvedValueOnce(previewOf({ walletBalancePaise: 4_000, shortfallPaise: 6_000 }));
    setup();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('short by');
    expect(confirm().disabled).toBe(true);
  });

  it('stale preview: the fresh one from the 409 replaces it; confirming again sends its hash; then the summary', async () => {
    POST.mockResolvedValueOnce(previewOf());
    const { onDone } = setup();
    await screen.findByText('Asha Rao');
    const fresh = previewOf({ previewHash: '2'.repeat(64), totalPaise: 12_000 });
    POST.mockRejectedValueOnce(
      new FakeApiError(409, 'PREVIEW_STALE', 'Something changed', { preview: fresh }),
    );
    fireEvent.click(confirm());
    await screen.findByText(/Something changed since the preview/);
    expect(POST.mock.calls[1]![1]).toMatchObject({
      body: { previewTotalPaise: 10_000, previewHash: '1'.repeat(64) },
    });
    const firstKey = (POST.mock.calls[1]![1] as { headers: Record<string, string> }).headers[
      'idempotency-key'
    ];
    POST.mockResolvedValueOnce({
      batchId: 'c'.repeat(24),
      renewed: 1,
      skipped: 1,
      recharges: [
        { subscriberId: A, rechargeId: 'd'.repeat(24), invoiceId: 'e'.repeat(24), newExpiresAt: '' },
      ],
      amountPaise: 12_000,
      totalPaise: 12_000,
      replayed: false,
    });
    fireEvent.click(confirm());
    await screen.findByText(/Renewed 1 customer on their current plan; 1 customer skipped/);
    const second = POST.mock.calls[2]![1] as { body: object; headers: Record<string, string> };
    expect(second.body).toMatchObject({ previewTotalPaise: 12_000, previewHash: '2'.repeat(64) });
    // A new attempt after a refusal gets a new Idempotency-Key.
    expect(second.headers['idempotency-key']).not.toBe(firstKey);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });
});
