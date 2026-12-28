import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { config, proxy } from './proxy';

const DEMO_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

const headersOf = (path: string) => proxy(new NextRequest(`https://panel.example${path}`)).headers;

describe('proxy headers', () => {
  it('sends the demo policy and noindex for the TR-069 demo files', () => {
    for (const path of ['/tr069-demo/index.html', '/tr069-demo/support.js', '/tr069-demo/vendor/react.js']) {
      const h = headersOf(path);
      expect(h.get('content-security-policy')).toBe(DEMO_CSP);
      expect(h.get('x-robots-tag')).toBe('noindex');
    }
  });

  it('keeps the nonce policy everywhere else, look-alike paths included', () => {
    const paths = ['/', '/login', '/admin', '/admin/tr069', '/tr069-demo', '/tr069-demo-2/index.html'];
    for (const path of [...paths, '/admin/tr069-demo/index.html', '/%74r069-demo/index.html']) {
      const h = headersOf(path);
      expect(h.get('content-security-policy'), path).toMatch(
        /^default-src 'self'; script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'.*; frame-ancestors 'none'; /,
      );
      expect(h.get('content-security-policy'), path).not.toContain('sandbox');
      expect(h.get('x-robots-tag'), path).toBeNull();
    }
  });

  it('never serves the demo without its policy, not even to a prefetch', () => {
    const url = '/tr069-demo/index.html';
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    expect(unstable_doesMiddlewareMatch({ config, url, headers: { purpose: 'prefetch' } })).toBe(true);
  });
});
