// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchFn = vi.fn();
vi.mock('@/lib/api', () => ({
  authFetch: (r: Request) => fetchFn(r),
  toApiError: async () => new Error('failed'),
  XLSX_MIME: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { PasswordImportCard } = await import('./password-import');
const reply = (body: object) => ({ ok: true, json: async () => body });
const view = (status: string, valid: number, changed = 0, errors: object[] = []) => ({
  status,
  counts: { read: valid + errors.length, valid, changed },
  errors,
  errorsTruncated: false,
});

function choose() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PasswordImportCard />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('Password file'), {
    target: { files: [new File(['x'], 'pw.xlsx')] },
  });
}

afterEach(() => {
  cleanup();
  fetchFn.mockReset();
});

describe('PasswordImportCard', () => {
  it('checks the file first (dry run), then changes all on confirm', async () => {
    fetchFn
      .mockResolvedValueOnce(reply(view('validated', 3)))
      .mockResolvedValueOnce(reply(view('done', 3, 3)));
    choose();
    const go = await screen.findByRole('button', { name: /Change 3 passwords/ });
    expect((fetchFn.mock.calls[0]![0] as Request).url).toContain('dryRun=true');
    fireEvent.click(go);
    await waitFor(() => expect(screen.getByText(/3 changed/)).toBeTruthy());
    expect((fetchFn.mock.calls[1]![0] as Request).url).toContain('dryRun=false');
  });

  it('a rejected file lists the problems and offers no change button', async () => {
    fetchFn.mockResolvedValueOnce(
      reply(view('rejected', 1, 0, [{ row: 3, column: 'username', message: 'Same username as row 2' }])),
    );
    choose();
    expect(await screen.findByText('Same username as row 2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Change .* passwords/ })).toBeNull();
  });
});
