import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn(), errorText: (e: unknown) => String(e) }));
vi.mock('@/lib/auth', () => ({ useCan: () => () => true }));

const { onboardSteps, RouterOnboard } = await import('./router-onboard');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { OneClickResult, SetupBadge, tlsTriedText } = await import('./router-setup');
const { RouterNotReady } = await import('./router-ready');

const AT = '2026-12-01T10:00:00.000Z';
const push = (o: Record<string, unknown> = {}) => ({
  id: 'p1',
  state: 'configured' as const,
  at: AT,
  username: 'noc-eng',
  routerOs: '6.49.20 (long-term)',
  transport: { port: 8728, tls: false, security: 'api, unencrypted' },
  tlsTried: { port: 8729, kind: 'portClosed' },
  plainUsed: true,
  attempts: [],
  steps: [],
  failedStep: null,
  message: 'Configured over the unencrypted API on port 8728.',
  warnings: ['Unencrypted: the API login and the router data crossed the network unencrypted.'],
  confirm: { state: 'scheduled' as const, at: null, message: null },
  outcome: 'confirming' as const,
  operational: false,
  ...o,
});
const manual = (state: 'checking' | 'verified' | 'failed') => ({
  source: 'api-push' as const,
  state,
  method: 'manual' as const,
  message: state === 'checking' ? 'Waiting for the router to answer the test CoA.' : '',
  requestedAt: '2026-12-01T10:00:05.000Z',
  finishedAt: null,
  lastVerifiedAt: null,
  checks: [],
  connection: null,
  routerOs: null,
});
const states = (s: ReturnType<typeof onboardSteps>) => s.map((x) => `${x.key}:${x.state}`);

describe('one-click setup progress', () => {
  it('adding, then pushing, then each check in turn', () => {
    expect(states(onboardSteps({ routerId: null, busy: 'add' }, undefined))).toEqual([
      'add:pending',
      'push:skip',
      'verify:skip',
      'confirm:skip',
    ]);
    expect(states(onboardSteps({ routerId: 'r', busy: 'push' }, undefined))).toEqual([
      'add:ok',
      'push:pending',
      'verify:skip',
      'confirm:skip',
    ]);
    expect(
      states(onboardSteps({ routerId: 'r', busy: null }, { push: push(), manual: manual('checking') })),
    ).toEqual(['add:ok', 'push:ok', 'verify:pending', 'confirm:pending']);
    expect(
      states(
        onboardSteps(
          { routerId: 'r', busy: null },
          {
            push: push({ confirm: { state: 'ok', at: AT, message: 'still in place' } }),
            manual: manual('verified'),
          },
        ),
      ),
    ).toEqual(['add:ok', 'push:ok', 'verify:ok', 'confirm:ok']);
  });

  it('a refused push fails its step; the panel user not logging in fails verification', () => {
    const refused = push({ state: 'failed', failedStep: null, transport: null, outcome: 'failed' });
    expect(states(onboardSteps({ routerId: 'r', busy: null }, { push: refused, manual: null }))).toEqual([
      'add:ok',
      'push:fail',
      'verify:skip',
      'confirm:skip',
    ]);
    const ownLogin = push({ state: 'failed', failedStep: 'readback', outcome: 'failed' });
    expect(states(onboardSteps({ routerId: 'r', busy: null }, { push: ownLogin, manual: null }))).toEqual([
      'add:ok',
      'push:ok',
      'verify:fail',
      'confirm:skip',
    ]);
  });

  it('a Verify from before this push does not count', () => {
    const old = { ...manual('verified'), requestedAt: '2026-12-01T09:00:00.000Z' };
    expect(onboardSteps({ routerId: 'r', busy: null }, { push: push(), manual: old })[2]!.state).toBe(
      'pending',
    );
  });
});

describe('one-click setup result', () => {
  it('says TLS was tried, how it ended, and that plain was used', () => {
    expect(tlsTriedText(push())).toBe(
      'Encrypted (api-ssl) was tried first on port 8729: nothing listens there. The unencrypted api was used instead.',
    );
    expect(tlsTriedText(push({ tlsTried: null, plainUsed: false }))).toBeNull();
  });

  it('plain: red Unencrypted API badge and the delete-the-temporary-user advice', () => {
    const html = renderToStaticMarkup(createElement(OneClickResult, { p: push() }));
    expect(html).toContain('Unencrypted API');
    expect(html).toContain('delete or disable the temporary admin API user');
    expect(html).toContain('Confirming setup');
  });

  it('encrypted and operational: no unencrypted warning', () => {
    const html = renderToStaticMarkup(
      createElement(OneClickResult, {
        p: push({
          transport: { port: 8729, tls: true, security: 'api-ssl, encrypted' },
          tlsTried: null,
          plainUsed: false,
          warnings: [
            'The panel did not keep your login: you can delete the API user you made for this setup.',
          ],
          outcome: 'operational',
        }),
      }),
    );
    expect(html).toContain('Set up by the panel — Operational');
    expect(html).toContain('Encrypted (api-ssl)');
    expect(html).not.toContain('Unencrypted');
    expect(html).toContain('you can delete the API user');
  });

  it('router list badge: one-click outcome and Unencrypted API', () => {
    const n = {
      status: 'active',
      radiusId: 1,
      setupCompletedAt: null,
      setupAttempt: 'none' as const,
      setupAttemptSuperseded: false,
      configMethod: 'manual' as const,
      manualVerification: 'verified' as const,
      oneClick: 'operational' as const,
      ready: null,
      apiUnencrypted: true,
      lastSeenAt: null,
      apiHealth: { ok: true },
    };
    const html = renderToStaticMarkup(createElement(SetupBadge, { n }));
    expect(html).toContain('Set up by the panel — Operational');
    expect(html).toContain('Unencrypted API');
    expect(html).not.toContain('Manually configured');
  });

  it('router list badge: not ready replaces every green one and gives the reason', () => {
    const reason = 'Hotspot profile hsp no longer uses our RADIUS.';
    const html = renderToStaticMarkup(
      createElement(SetupBadge, {
        n: {
          status: 'active',
          radiusId: 1,
          setupCompletedAt: null,
          setupAttempt: 'none',
          setupAttemptSuperseded: false,
          configMethod: 'manual',
          manualVerification: 'verified',
          oneClick: 'not_ready',
          ready: { ok: false, reason },
          apiUnencrypted: false,
          lastSeenAt: '2026-12-01T10:00:00.000Z',
          apiHealth: { ok: true },
        },
      }),
    );
    expect(html).toContain('Not ready');
    expect(html).toContain(reason);
    expect(html).not.toMatch(/Operational|Active/);
  });

  it('"Put our server first" shows only when another server is first and the user may change routers', () => {
    const show = (otherFirst: boolean, canWrite: boolean, ok = false) =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(RouterNotReady, {
            id: 'x',
            canWrite,
            ready: { ok, at: null, reason: 'Another RADIUS server is before ours.', otherFirst },
          }),
        ),
      );
    expect(show(true, true)).toContain('Put our server first');
    expect(show(true, true)).toContain('Another RADIUS server is before ours.');
    expect(show(false, true)).not.toContain('Put our server first');
    expect(show(true, false)).not.toContain('Put our server first');
    expect(show(false, true, true)).toBe('');
  });
});

describe('C-1: not confirmed within 5 minutes', () => {
  const stuck = push({ outcome: 'unconfirmed' });

  it('open steps turn to a warning instead of spinning', () => {
    expect(
      states(onboardSteps({ routerId: 'r', busy: null }, { push: stuck, manual: manual('checking') })),
    ).toEqual(['add:ok', 'push:ok', 'verify:warn', 'confirm:warn']);
  });

  it('Not confirmed badge and Retry verify (only when a retry is offered)', () => {
    const run = vi.fn();
    const html = renderToStaticMarkup(
      createElement(OneClickResult, { p: stuck, retry: { run, pending: false, error: null } }),
    );
    expect(html).toContain('Not confirmed');
    expect(html).toContain('Retry verify');
    expect(html).toContain('could not confirm it within 5 minutes');
    expect(renderToStaticMarkup(createElement(OneClickResult, { p: stuck }))).not.toContain('Retry verify');
    expect(
      renderToStaticMarkup(
        createElement(OneClickResult, { p: push(), retry: { run, pending: false, error: null } }),
      ),
    ).not.toContain('Retry verify');
  });

  it('router list: Setup not confirmed', () => {
    const html = renderToStaticMarkup(
      createElement(SetupBadge, {
        n: {
          status: 'active',
          radiusId: 1,
          setupCompletedAt: null,
          setupAttempt: 'none' as const,
          setupAttemptSuperseded: false,
          configMethod: 'none' as const,
          manualVerification: 'none' as const,
          oneClick: 'unconfirmed' as const,
          ready: null,
          apiUnencrypted: false,
          lastSeenAt: null,
          apiHealth: { ok: true },
        },
      }),
    );
    expect(html).toContain('Setup not confirmed');
  });
});

describe('one-click add form', () => {
  it('name, IP, user name, password; the port under More; no version or SSL field', () => {
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(RouterOnboard, { onOpen: () => {}, onClassic: () => {}, onCancel: () => {} }),
      ),
    );
    const ids = [...html.matchAll(/<input[^>]*id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['o-name', 'o-ip', 'o-user', 'o-pw', 'o-port']);
    expect(html).toMatch(/<details[^>]*>.*<summary[^>]*>More<\/summary>.*id="o-port"/s);
    expect(html).toMatch(/id="o-pw"[^>]*type="password"|type="password"[^>]*id="o-pw"/);
    expect(html).not.toMatch(/RouterOS version|api-ssl<\/option>|Use api-ssl|<select/i);
    expect(html).toContain('does not keep it');
  });
});
