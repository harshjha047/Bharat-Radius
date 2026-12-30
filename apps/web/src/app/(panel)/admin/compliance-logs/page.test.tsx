// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const row = {
  at: '2026-12-30T23:00:00.123+05:30',
  end: '2026-12-31T00:40:00.456+05:30',
  open: false,
  bytes: 1500,
  router: '198.51.100.4',
  routerName: 'POP-A',
  protocol: 'TCP',
  src: '100.64.0.5:51515',
  nat: '203.0.113.9:40001',
  dst: '192.0.2.1:443',
  username: 'anu',
  customer: {
    id: 'x',
    username: 'anu',
    customerNo: 'C1',
    name: 'Test Anu',
    phone: '1',
    address: 'a',
    email: null,
  },
};
const GET = vi.fn(async (path: string, _o?: { params: { query: Record<string, string> } }) => {
  if (path !== '/api/v1/compliance/logs') return { configured: true, items: [] };
  return {
    type: 'nat',
    sessions: [],
    nat: [
      row,
      { ...row, src: '100.64.0.6:1', username: null, customer: null, end: null, open: true },
      { ...row, src: '100.64.0.7:1', end: null, bytes: null },
    ],
    total: 3,
    overLimit: false,
    maxRows: 100_000,
    natConfigured: true,
    natMissingDays: [],
  };
});
vi.mock('@/lib/auth', () => ({ useCan: () => () => true }));
vi.mock('@/lib/api', () => ({ api: { GET }, unwrap: (x: unknown) => x, download: vi.fn() }));
vi.mock('@/components/reseller-picker', () => ({ ResellerPicker: () => null }));

const { default: Page } = await import('./page');
afterEach(cleanup);

describe('compliance logs, NAT', () => {
  it('searches by public IP, port and exact time, and shows "Not found" instead of a guess', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>,
    );
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'NAT logs' }), { button: 0 });
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type('From', '2026-12-30');
    type('To', '2026-12-30');
    type('From time (IST)', '23:15:00');
    type('To time (IST)', '23:14:59');
    expect(screen.getByText('"To" is before "From"')).toBeTruthy();
    type('To time (IST)', '23:15:01');
    type('NAT (public) IP', '203.0.113.9');
    type('NAT port', '40001');
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getAllByText(/Test Anu/).length).toBeGreaterThan(0));
    expect(GET.mock.calls.find((c) => c[0] === '/api/v1/compliance/logs')![1]!.params.query).toEqual({
      type: 'nat',
      from: '2026-12-30',
      to: '2026-12-30',
      fromTime: '23:15', // a time field drops :00
      toTime: '23:15:01',
      natIp: '203.0.113.9',
      natPort: '40001',
    });
    const text = document.body.textContent!;
    for (const s of [
      '30-12-2026 23:00:00.123',
      '31-12-2026 00:40:00.456',
      'Still open',
      'Not found',
      'POP-A',
    ])
      expect(text).toContain(s);
  });
});
