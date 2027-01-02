// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const R = 'a'.repeat(24);
const GET = vi.fn();
const PUT = vi.fn();
const DELETE = vi.fn();
const POST = vi.fn();
let manage = true;
let windowOpen = false;
vi.mock('@/lib/api', () => ({
  api: {
    GET: (p: string, o: unknown) => GET(p, o),
    PUT: (p: string, o: unknown) => PUT(p, o),
    DELETE: (p: string, o: unknown) => DELETE(p, o),
    POST: (p: string, o: unknown) => POST(p, o),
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
  windowOpen = false;
  GET.mockReset().mockImplementation(async (p: string) =>
    p.endsWith('/subscribers')
      ? items
      : p.endsWith('/again')
        ? { count: 7 }
        : { ...closed, open: windowOpen, mode: windowOpen ? 'confirm' : null },
  );
  POST.mockReset().mockResolvedValue({ count: 7 });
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
    // Confirm mode: nothing opens before the warning is read.
    expect(
      await screen.findByText(
        /The old RADIUS must be second on the router\. Without it, these customers can’t log in\./,
      ),
    ).toBeTruthy();
    expect(PUT).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open the window' }));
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

  it('learn again: shows the number first, and asks before it does anything', async () => {
    windowOpen = true;
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Learn passwords again (7)' }));
    expect(await screen.findByText(/7 customers who have never logged in here/)).toBeTruthy();
    expect(POST).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Learn 7 passwords again' }));
    await waitFor(() =>
      expect(POST).toHaveBeenCalledWith('/api/v1/resellers/{id}/password-learning/again', {
        params: { path: { id: R } },
      }),
    );
  });

  it('learn again needs an open window', async () => {
    setup();
    const b = (await screen.findByRole('button', {
      name: 'Learn passwords again (7)',
    })) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
  });

  it('without the permission (e.g. the reseller): lists only, no window controls', async () => {
    manage = false;
    setup();
    expect(await screen.findByText('synthetic.user')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByLabelText(/Days/)).toBeNull();
  });
});
