// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const { toast } = await import('@/lib/toast');

const list = { items: [] as unknown[], canPush: true, pushProblem: null };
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
  vi.clearAllMocks();
  GET.mockReset().mockImplementation(async (p: string) =>
    p.endsWith('/check') ? check : p.endsWith('/script') ? '/ip pool add name=pool-1' : list,
  );
  POST.mockReset().mockResolvedValue({ status: 'active', sync: { state: 'synced' } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <IpPools nasId={R} mikrotik />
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

  const saved = (state: string, message: string) => ({
    id: 'p1',
    name: 'pool-1',
    status: 'active',
    sync: { state, message, at: '2026-01-01T00:00:00Z' },
  });
  const add = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Add/ }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'pool-1' } });
    fireEvent.change(screen.getByLabelText('Address block'), { target: { value: '100.64.0.0/24' } });
    fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
  };

  it('on a router the panel cannot change: the commands, no error; checked from the same window', async () => {
    POST.mockResolvedValue(saved('manual', 'this one uses the unencrypted api: paste the commands'));
    await add();
    expect(
      await screen.findByText('Saved. Paste this on the router, then press Check the router.'),
    ).toBeTruthy();
    expect(screen.getByText('/ip pool add name=pool-1')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();

    const dialog = within(screen.getByRole('dialog'));
    const press = () => fireEvent.click(dialog.getByRole('button', { name: /Check the router/ }));
    // Not pasted yet: the window stays, still no error.
    const item = { ...saved('manual', 'paste'), cidr: '100.64.0.0/24', total: 254, inUse: 0, use: 'dynamic' };
    POST.mockResolvedValue({ ...list, items: [item] });
    press();
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    // Read back: Live on the page, with the NAT warning.
    POST.mockResolvedValue({ ...list, items: [{ ...item, sync: { ...item.sync, state: 'synced' } }] });
    press();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('Live')).toBeTruthy();
    expect(screen.getByText(/No NAT rule on the router covers/)).toBeTruthy();
  });

  it('a real failure still shows the error and no commands', async () => {
    POST.mockResolvedValue(saved('failed', 'Router did not answer'));
    await add();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Router did not answer'));
    expect(screen.queryByText(/Paste this on the router/)).toBeNull();
  });
});
