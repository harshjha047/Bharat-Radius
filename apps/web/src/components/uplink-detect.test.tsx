// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const C = 'c'.repeat(24);
const D = 'd'.repeat(24);
const row = (id: string, name: string, over: object = {}) => ({
  id,
  name,
  apiEnabled: true,
  apiOk: true,
  monitorPorts: 0,
  reason: 'no monitored port',
  canManage: true,
  ...over,
});
const list = {
  routers: [
    row(A, 'Alpha'),
    row(B, 'Bravo'),
    row(C, 'Charlie', { apiEnabled: false, reason: 'no monitored port, no router API login' }),
    row(D, 'Delta', { monitorPorts: 1, reason: null }),
  ],
  noPort: 3,
  noApi: 1,
  detectable: 2,
};
const GET = vi.fn();
const POST = vi.fn();
vi.mock('@/lib/api', () => ({
  api: { GET: (p: string) => GET(p), POST: (p: string, o: unknown) => POST(p, o) },
  unwrap: async (r: Promise<unknown>) => r,
}));

const { UplinkDetect } = await import('./uplink-detect');

function setup() {
  const onClose = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <UplinkDetect onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose };
}
const go = () => screen.getByRole('button', { name: /Detect uplink ports/ }) as HTMLButtonElement;

beforeEach(() => {
  GET.mockReset().mockResolvedValue(list);
  POST.mockReset();
});
afterEach(cleanup);

describe('Detect uplink ports dialog', () => {
  it('ticks every router with an API login and no port; names the ones that need a login first', async () => {
    setup();
    await screen.findByText('Alpha');
    expect(screen.getByText(/3 without a monitored port, 1 without an API/)).toBeTruthy();
    expect(screen.getByText(/need an API login first/).textContent).toContain('Charlie');
    expect(screen.queryByRole('checkbox', { name: 'Delta' })).toBeNull();
    expect(go().textContent).toContain('(2)');
  });

  it('sends only the ticked routers, then lists set / skipped / failed with reasons', async () => {
    const { onClose } = setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Bravo' }));
    expect(go().textContent).toContain('(1)');
    POST.mockResolvedValueOnce({
      results: [{ id: A, name: 'Alpha', outcome: 'set', interface: 'sfp-sfpplus1', reason: null }],
    });
    fireEvent.click(go());
    await screen.findByLabelText('Detect results');
    expect(POST).toHaveBeenCalledWith('/api/v1/nas/uplink-ports/detect', { body: { nasIds: [A] } });
    expect(screen.getByText('Set')).toBeTruthy();
    expect(screen.getByText('sfp-sfpplus1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('nothing to detect: the button is disabled', async () => {
    GET.mockResolvedValueOnce({ ...list, routers: [list.routers[3]], detectable: 0 });
    setup();
    await waitFor(() => expect(screen.getByText(/No router with an API login is missing/)).toBeTruthy());
    expect(go().disabled).toBe(true);
  });
});
