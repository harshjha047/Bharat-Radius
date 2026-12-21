import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import RoutersPage from './page';

const state = vi.hoisted(() => ({ items: [] as Record<string, unknown>[] }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === 'nas' ? { items: state.items } : undefined,
    isLoading: false,
    isError: false,
  }),
  useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  useCan: () => () => false,
  useAdvancedAddressing: () => false,
  useMe: () => ({ data: { user: { type: 'staff' } } }),
}));
vi.mock('@/components/radius-target', () => ({
  RadiusTarget: () => null,
  useRadiusTarget: () => ({ data: undefined }),
}));
vi.mock('@/components/router-enroll', () => ({ RouterEnroll: () => null }));
vi.mock('@/components/router-form', () => ({ RouterForm: () => null }));
vi.mock('@/components/router-onboard', () => ({ RouterOnboard: () => null }));
vi.mock('@/components/router-setup', () => ({
  RemoveFromRouter: () => null,
  SetupBadge: () => null,
  SetupInstall: () => null,
}));

const row = (coaPort?: number) => {
  state.items = [{ id: '1', name: 'POP-A', ip: '10.0.0.1', coaPort, location: {}, lastSeenAt: null }];
  const html = renderToStaticMarkup(createElement(RoutersPage));
  const headers = [...html.matchAll(/<th [^>]*>(.*?)<\/th>/g)].map((m) => m[1]);
  const cell = /<td data-label="CoA port" class="([^"]*)">(.*?)<\/td>/.exec(html);
  return { headers, classes: cell?.[1], text: cell?.[2]?.replace(/<[^>]+>/g, '') };
};

describe('routers list CoA port', () => {
  it('shows the configured port next to the IP, outside the phone card', () => {
    const { headers, classes, text } = row(1700);
    expect(headers.indexOf('CoA port')).toBe(headers.indexOf('IP') + 1);
    expect(text).toBe('1700');
    expect(classes).toContain('max-sm:hidden');
  });

  it('shows a dash when the port is absent', () => {
    expect(row().text).toBe('—');
  });
});
