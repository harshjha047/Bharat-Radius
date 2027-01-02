// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const R = 'a'.repeat(24);
let perms = ['imports.run', 'password_learning.manage'];
let type = 'isp_staff';
const urls: URL[] = [];
let answer: (u: URL) => Record<string, unknown>;
const PUT = vi.fn();
vi.mock('@/lib/api', () => ({
  api: { GET: vi.fn(async () => []), PUT: (p: string, o: unknown) => PUT(p, o) },
  unwrap: async (r: Promise<unknown>) => r,
  download: vi.fn(),
  toApiError: async () => new Error('failed'),
  XLSX_MIME: 'application/x',
  authFetch: async (r: Request) => {
    const u = new URL(r.url);
    urls.push(u);
    return new Response(JSON.stringify(answer(u)));
  },
}));
vi.mock('@/lib/auth', () => ({
  useCan: () => (p: string) => perms.includes(p),
  useMe: () => ({ data: { user: { type, resellerId: type === 'reseller' ? R : null } } }),
}));
vi.mock('@/lib/queries', () => ({ usePlans: () => ({ plans: [] }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/password-import', () => ({ PasswordImportCard: () => null }));

const { default: ImportPage } = await import('./page');
const batch = (o: Record<string, unknown> = {}) => ({
  id: null,
  fileName: 'move.xlsx',
  status: 'validated',
  counts: { read: 20, valid: 20, created: 0, failed: 0 },
  errors: [],
  errorsTruncated: false,
  info: [],
  learningClosed: [],
  weakPasswords: null,
  createdAt: null,
  finishedAt: null,
  ...o,
});
const last = () => urls.at(-1)!.searchParams;

function setup() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ImportPage />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('Excel file'), {
    target: { files: [new File(['x'], 'move.xlsx')] },
  });
}
beforeEach(() => {
  perms = ['imports.run', 'password_learning.manage'];
  type = 'isp_staff';
  urls.length = 0;
  answer = () => batch();
  PUT.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

const learn = () => screen.getByLabelText(/Learn passwords from the customer’s router/) as HTMLInputElement;

describe('Import page: learning or the passwords of the sheet', () => {
  it('learning is on by default; switching it off checks the file again', async () => {
    setup();
    expect(learn().checked).toBe(true);
    await screen.findByText('Every row is valid.');
    expect(last().get('pendingPasswords')).toBe('true');
    fireEvent.click(learn());
    await waitFor(() => expect(last().get('pendingPasswords')).toBe('false'));
  });

  it('window closed: an ISP admin reads the warning, opens it from here, and the file is checked again', async () => {
    let open = false;
    answer = () =>
      open
        ? batch()
        : batch({
            counts: { read: 1, valid: 0, created: 0, failed: 0 },
            learningClosed: [{ id: R, code: 'R-0001', name: 'Partner' }],
          });
    PUT.mockImplementation(async () => {
      open = true;
    });
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /Open learning for R-0001/ }));
    expect(PUT).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        /The old RADIUS must be second on the router\. Without it, these customers can’t log in\./,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open the window' }));
    await waitFor(() =>
      expect(PUT).toHaveBeenCalledWith('/api/v1/resellers/{id}/password-learning', {
        params: { path: { id: R } },
        body: { mode: 'confirm', days: 14 },
      }),
    );
    expect(await screen.findByText('Every row is valid.')).toBeTruthy();
  });

  it('window closed: a reseller is told to ask the ISP', async () => {
    perms = ['imports.run'];
    type = 'reseller';
    answer = () => batch({ learningClosed: [{ id: R, code: 'R-0001', name: 'Partner' }] });
    setup();
    expect(await screen.findByText(/Ask your ISP to open it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Open learning/ })).toBeNull();
  });

  it('suspicious passwords: clear warning, and importing needs the tick', async () => {
    answer = () => batch({ weakPasswords: { rows: 3, shared: 2, username: 1 } });
    setup();
    fireEvent.click(learn());
    expect(
      await screen.findByText(/3 of 20 rows share one password or use the username as the password/),
    ).toBeTruthy();
    const go = screen.getByRole('button', { name: /Import 20 subscribers/ }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('I tested these passwords.'));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(last().get('dryRun')).toBe('false'));
    expect(last().get('passwordsTested')).toBe('true');
  });
});
