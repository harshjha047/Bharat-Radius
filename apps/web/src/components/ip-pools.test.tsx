// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const R = 'a'.repeat(24);
const GET = vi.fn();
const POST = vi.fn();
vi.mock('@/lib/api', () => ({
  api: { GET: (p: string) => GET(p), POST: (p: string, o: unknown) => POST(p, o), PATCH: vi.fn() },
  unwrap: async (r: Promise<unknown>) => r,
  errorText: (e: unknown) => String(e),
}));
vi.mock('@/lib/auth', () => ({ useCan: () => () => true, useAdvancedAddressing: () => true }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const { IpPools } = await import('./ip-pools');

const list = { items: [], canPush: true, pushProblem: null };
const check = {
  checked: true,
  problem: null,
  missing: [],
  onRouter: [
    { name: 'office', ranges: '192.0.2.10-192.0.2.20', panel: false },
    { name: 'home', ranges: '100.64.0.1-100.64.0.254', panel: true },
  ],
  noNat: ['home'],
};

beforeEach(() => {
  GET.mockReset().mockImplementation(async (p: string) => (p.endsWith('/check') ? check : list));
  POST.mockReset().mockResolvedValue({ status: 'active', sync: { state: 'synced' } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <IpPools nasId={R} />
    </QueryClientProvider>,
  );
});
afterEach(cleanup);

describe('IpPools', () => {
  it('shows the pools already on the router and a private pool without NAT', async () => {
    expect(await screen.findByText('192.0.2.10-192.0.2.20')).toBeTruthy();
    expect(screen.getByText(/No NAT rule on the router covers home/)).toBeTruthy();
  });

  it('asks for name, block and kind; the rest is under More, and the default is left to the server', async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Add/ }));
    const more = (await screen.findByText('More')).closest('details')!;
    expect(more.open).toBe(false);
    const fields = [...more.closest('form')!.querySelectorAll('input,select,textarea')];
    expect(fields.filter((f) => !more.contains(f)).map((f) => f.id)).toEqual(['p-name', 'p-cidr', 'p-tag']);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'pool-1' } });
    fireEvent.change(screen.getByLabelText('Address block'), { target: { value: '203.0.113.0/26' } });
    fireEvent.submit(more.closest('form')!);
    await waitFor(() => expect(POST).toHaveBeenCalled());
    const body = (POST.mock.calls[0]![1] as { body: Record<string, unknown> }).body;
    expect(body).toMatchObject({ name: 'pool-1', cidr: '203.0.113.0/26', tag: 'public' });
    expect(body.default).toBeUndefined();
  });
});
