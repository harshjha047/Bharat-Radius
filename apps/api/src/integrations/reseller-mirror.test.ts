import { describe, expect, it } from 'vitest';
import { RESELLER_PERMISSIONS } from '@isp/shared';
import { API_PREFIX } from '../app.js';
import { permissionsOf } from '../http/endpoint.js';
import { listRoutes } from '../http/openapi.js';
import { MIRRORS, mirrorPath, panelRoute } from './reseller-mirror.js';

/** Panel routes a reseller may call that the reseller app API leaves out on purpose, with the reason. */
const EXCLUDED: readonly [RegExp, string][] = [
  [/^(GET|POST|PATCH) \/tickets/, 'Samadhan owns tickets'],
  [/^(GET|POST) \/users\/:id\/password$/, 'panel user sign-in credentials'],
  [/^POST \/users\/:id\/reset-2fa$/, 'panel user two-factor sign-in'],
  [/^POST \/users\/:id\/unlock$/, 'panel user sign-in lock'],
];

const RESELLER = new Set<string>(RESELLER_PERMISSIONS);
const base = `/${API_PREFIX}/integrations/reseller`;
const MONEY = [
  'POST /wallets/transfer',
  'POST /recharges',
  'POST /recharges/:id/refund',
  'POST /recharges/bulk',
  'POST /payments/cash',
  'POST /payments/link',
  'POST /invoices/:id/credit-note',
  'POST /wallets/topup-requests',
  'POST /wallets/topup-requests/:id/approve',
  'POST /wallets/topup-requests/:id/reject',
  'POST /wallets/topup-requests/:id/cancel',
];

describe('reseller app API: panel parity', () => {
  const routes = listRoutes(API_PREFIX);
  const panel = routes
    .filter(
      (r) =>
        permissionsOf(r.opts).some((p) => RESELLER.has(p)) &&
        (r.opts.auth ?? 'session') === 'session' &&
        !r.opts.platformOnly,
    )
    .map((r) => `${r.method} ${r.path.slice(API_PREFIX.length + 1)}`);
  // Every reseller route names the panel route it wraps in its summary ("panel GET /subscribers/:id").
  const wrapped = new Set(
    routes
      .filter((r) => r.path.startsWith(`${base}/`))
      .flatMap((r) => [...(r.opts.summary ?? '').matchAll(/panel (GET|POST|PUT|PATCH|DELETE) (\/[^\s;)]+)/g)])
      .map((m) => `${m[1]} ${m[2]}`),
  );

  it('every panel route a reseller can call is wrapped, mirrored or excluded with a reason', () => {
    expect(panel.length).toBeGreaterThan(100);
    const uncovered = panel.filter((p) => !wrapped.has(p) && !EXCLUDED.some(([re]) => re.test(p)));
    expect(uncovered).toEqual([]);
  });

  it('mirrors are reseller-permission staff routes, each once, never an excluded one', () => {
    const seen = new Set<string>();
    for (const m of MIRRORS) {
      const p = panelRoute(m.c, m.m);
      const key = `${p.method} /${p.path}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      expect(panel, key).toContain(key);
      expect(
        EXCLUDED.some(([re]) => re.test(key)),
        key,
      ).toBe(false);
    }
    expect(mirrorPath('subscribers/:id/usage')).toBe('customers/:id/usage');
    expect(mirrorPath('subscribers')).toBe('customers');
    expect(mirrorPath('wallets/subscribers')).toBe('wallets/subscribers');
  });

  it('mirrored routes: app-key auth, named app user, GET reads, the rest writes; money POSTs idempotent', () => {
    const want = new Set(
      MIRRORS.map((m) => panelRoute(m.c, m.m)).map((p) => `${p.method} ${base}/${mirrorPath(p.path)}`),
    );
    const mirrored = routes.filter((r) => want.has(`${r.method} ${r.path}`));
    expect(mirrored).toHaveLength(MIRRORS.length);
    for (const r of mirrored) {
      expect(r.opts.auth).toBe('integration');
      expect(r.opts.integration?.actor).toBe(true);
      expect(r.opts.integration?.reseller).toBe(r.method === 'GET' ? 'read' : 'write');
      const panelKey = /\(panel (\S+ \S+)\)$/.exec(r.opts.summary!)![1]!;
      expect(!!r.opts.integration?.idempotent, panelKey).toBe(MONEY.includes(panelKey));
    }
  });
});
