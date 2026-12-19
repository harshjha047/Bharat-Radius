// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const R = 'a'.repeat(24);
const GET = vi.fn();
const PUT = vi.fn();
const DELETE = vi.fn();
let manage = true;
vi.mock('@/lib/api', () => ({
  api: {
    GET: (p: string, o: unknown) => GET(p, o),
    PUT: (p: string, o: unknown) => PUT(p, o),
    DELETE: (p: string, o: unknown) => DELETE(p, o),
    POST: vi.fn(),
  },
  unwrap: async (r: Promise<unknown>) => r,
}));
vi.mock('@/lib/auth', () => ({ useCan: () => (p: string) => p !== 'password_learning.manage' || manage }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { PasswordLearningCard } = await import('./password-learning');
const closed = {
  open: false,
  mode: null,
  until: null,
  openedAt: null,
  endedAt: null,
  counts: { pending: 2, learned: 0 },
};
const items = {
  items: [
    {
      id: 'b'.repeat(24),
      username: 'synthetic.user',
      name: 'S',
      state: 'pending',
      learnedAt: null,
      mac: null,
      mode: null,
    },
  ],
  nextCursor: null,
};

function setup() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PasswordLearningCard resellerId={R} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  manage = true;
  GET.mockReset().mockImplementation(async (p: string) => (p.endsWith('/subscribers') ? items : closed));
  PUT.mockReset().mockResolvedValue({
    ...closed,
    open: true,
    mode: 'confirm',
    until: '2027-01-02T00:00:00Z',
  });
  DELETE.mockReset();
});
afterEach(cleanup);

describe('PasswordLearningCard', () => {
  it('ISP admin: opens for 14 days by default in the chosen mode; pending customers are listed', async () => {
    setup();
    expect(await screen.findByText('synthetic.user')).toBeTruthy();
    expect(screen.getByText(/2 pending/)).toBeTruthy();
    expect((screen.getByLabelText(/Days/) as HTMLInputElement).value).toBe('14');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() =>
      expect(PUT).toHaveBeenCalledWith('/api/v1/resellers/{id}/password-learning', {
        params: { path: { id: R } },
        body: { mode: 'confirm', days: 14 },
      }),
    );
  });

  it('the length is capped at 30 days', async () => {
    setup();
    const days = (await screen.findByLabelText(/Days/)) as HTMLInputElement;
    fireEvent.change(days, { target: { value: '45' } });
    expect(days.value).toBe('30');
  });

  it('without the permission (e.g. the reseller): lists only, no window controls', async () => {
    manage = false;
    setup();
    expect(await screen.findByText('synthetic.user')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByLabelText(/Days/)).toBeNull();
  });
});
