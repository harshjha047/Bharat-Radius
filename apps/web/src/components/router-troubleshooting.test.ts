import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Result = { data?: unknown; isError?: boolean; error?: unknown };
const state = vi.hoisted(() => ({
  results: {} as Record<string, Result>,
  enabled: {} as Record<string, boolean>,
  permissions: [] as string[],
}));

const ID = 'a'.repeat(24);
const nameOf = (key: unknown[]) =>
  key[0] === 'nas' ? String(key[2] ?? 'router') : key[1] === 'auth-log' ? 'logins' : 'summary';

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey, enabled }: { queryKey: unknown[]; enabled?: boolean }) => {
    const name = nameOf(queryKey);
    state.enabled[name] = enabled !== false;
    return { data: undefined, isError: false, ...state.results[name], refetch: vi.fn() };
  },
}));
vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn(), ApiError: class extends Error {} }));
vi.mock('@/lib/auth', () => ({ useCan: () => (p: string) => state.permissions.includes(p) }));

const { RouterTroubleshooting } = await import('./router-troubleshooting');

const router = { id: ID, ip: '10.0.0.1', vendor: 'mikrotik' as const, lastSeenAt: null };
const html = (r: Record<string, unknown> = router) =>
  renderToStaticMarkup(createElement(RouterTroubleshooting, { router: r as typeof router }));
const count = (text: string, part: string) => text.split(part).length - 1;

const step = (key: string, s: string, detail: string | null = null) => ({
  key,
  state: s,
  label: `${key} step`,
  detail,
});
const status = (o: Record<string, unknown> = {}) => ({
  steps: [step('script', 'skip'), step('radius', 'skip'), step('api', 'pending'), step('coa', 'skip')],
  warnings: [],
  attempt: null,
  manual: null,
  coa: { connectivity: 'unknown', lastOperation: null, lastAt: null, probe: 'none' },
  ...o,
});
const summary = (o: Record<string, unknown> = {}) => ({
  routers: [
    {
      nasIp: router.ip,
      accepted24h: 0,
      rejected24h: 0,
      lastAuthAt: null,
      badSecret: null,
      suspectSecret: false,
      ...o,
    },
  ],
});

beforeEach(() => {
  state.permissions = ['nas.read', 'sessions.read'];
  state.enabled = {};
  state.results = {
    'setup-status': { data: status() },
    api: { data: { health: null, username: 'panel-reader', host: '10.9.9.9' } },
    pools: { data: { items: [], pushProblem: null } },
    summary: { data: summary() },
    logins: { data: { items: [] } },
  };
});

describe('RouterTroubleshooting', () => {
  it('says which checks have not run', () => {
    const out = html();
    // API login, settings read-back and manual check, then the test request.
    expect(count(out, 'Not run')).toBe(4);
    expect(out).toContain('No accounting packet recorded');
    expect(out).toContain('No IP pools saved for this router');
    expect(out).toContain('The cause is not known from this.');
  });

  it('shows check times and recorded reasons, and says when a cause is unknown', () => {
    state.results['setup-status'] = {
      data: status({
        steps: [step('api', 'fail', 'The router refused the connection')],
        coa: { connectivity: 'failed', lastOperation: 'timeout', lastAt: null, probe: 'timeout' },
      }),
    };
    state.results.api = { data: { health: { at: '2026-12-01T10:00:00.000Z' } } };
    state.results.pools = {
      data: {
        pushProblem: null,
        items: [
          {
            id: '1',
            name: 'pool-a',
            cidr: '100.64.0.0/30',
            status: 'active',
            inUse: 2,
            total: 2,
            sync: { state: 'failed', at: '2026-12-01T09:00:00.000Z', message: null },
          },
        ],
      },
    };
    state.results.logins = {
      data: {
        items: [
          {
            id: '1',
            username: 'ravi',
            accepted: false,
            reason: 'Wrong password',
            at: '2026-12-01T08:00:00Z',
          },
          { id: '2', username: 'meena', accepted: false, reason: null, at: '2026-12-01T08:00:00Z' },
        ],
      },
    };
    const out = html();
    expect(out).toContain('Last checked 1 Dec 2026');
    expect(out).toContain('The router refused the connection');
    expect(out).toContain('Last push 1 Dec 2026');
    expect(out).toContain('pool is full');
    expect(out).toContain('Wrong password');
    // The failed push and the reasonless reject.
    expect(count(out, 'Cause unknown: no reason recorded.')).toBe(2);
  });

  it('keeps an untested request apart from a pending one, and shows why checks failed', () => {
    state.results['setup-status'] = {
      data: status({
        steps: [step('coa', 'pending', 'Not tested yet: Re-test sends a harmless test request.')],
        attempt: {
          reportedAt: null,
          configCheck: null,
          verification: { state: 'failed', message: 'API login refused' },
        },
        manual: {
          state: 'failed',
          message: 'Not verified',
          requestedAt: '2026-12-01T10:00:00.000Z',
          finishedAt: null,
          checks: [{ key: 'ppp-aaa', state: 'fail', label: 'PPP AAA', detail: 'use-radius is off' }],
        },
      }),
    };
    const out = html();
    expect(out).not.toContain('>Pending<');
    expect(out).toContain('Could not read');
    expect(out).toContain('API login refused');
    expect(out).toContain('use-radius is off');
  });

  it('does not present a suspected secret mismatch as confirmed', () => {
    state.results.summary = { data: summary({ suspectSecret: true }) };
    expect(html()).toContain('Possible shared secret mismatch, not confirmed');
  });

  it('reports a failed lookup instead of an unrun check', () => {
    const failed = { isError: true, error: new Error('Lookup failed') };
    state.results = { 'setup-status': failed, pools: failed, summary: failed, logins: failed };
    const out = html();
    expect(out).toContain('Try again');
    expect(out).not.toContain('Not run');
    expect(out).not.toContain('No IP pools saved');
    expect(out).not.toContain('No logins recorded');
  });

  it('does not ask for login records without permission', () => {
    state.permissions = ['nas.read'];
    expect(html()).toContain('Your role cannot view individual login records.');
    expect(state.enabled.logins).toBe(false);
  });

  it('shows no router login details', () => {
    const out = html();
    expect(out).not.toContain('panel-reader');
    expect(out).not.toContain('10.9.9.9');
  });

  it('skips MikroTik-only checks for other routers', () => {
    const out = html({ ...router, vendor: 'other' });
    expect(out).toContain('MikroTik routers only');
    expect(state.enabled['setup-status']).toBe(false);
    expect(state.enabled.api).toBe(false);
  });
});
