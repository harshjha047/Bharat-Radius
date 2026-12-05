import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  normalizeFingerprint,
  RouterOsConnection,
  RouterOsError,
  SentenceReader,
  encodeSentence,
} from './client.js';
import { candidates, withPin } from './probe.js';

/** A throwaway self-signed certificate made at test time (no key material in the repo). */
let dir = '';
let key = '';
let cert = '';
let haveOpenssl = true;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pin-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=isp-radius-api.test',
        '-keyout',
        join(dir, 'k.pem'),
        '-out',
        join(dir, 'c.pem'),
      ],
      { stdio: 'ignore' },
    );
    key = readFileSync(join(dir, 'k.pem'), 'utf8');
    cert = readFileSync(join(dir, 'c.pem'), 'utf8');
  } catch {
    haveOpenssl = false;
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** api-ssl that accepts any login. */
async function apiSsl() {
  const server = tls.createServer({ key, cert }, (sock) => {
    const r = new SentenceReader();
    sock.on('data', (d) => {
      for (const s of r.push(d)) sock.write(encodeSentence(['!done', s.find((w) => w.startsWith('.tag='))!]));
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { port: (server.address() as { port: number }).port, close: () => server.close() };
}

describe('api-ssl certificate pinning (CHR-008)', () => {
  it('connects when the certificate matches the pin (RouterOS hex or Node colon form), refuses another', async () => {
    if (!haveOpenssl) return;
    const s = await apiSsl();
    const fp = new X509Certificate(cert).fingerprint256; // "AB:CD:…"
    const t = { host: '127.0.0.1', port: s.port, tls: true, username: 'u', password: 'p' };
    try {
      const routerOsForm = normalizeFingerprint(fp);
      expect(routerOsForm).toMatch(/^[0-9a-f]{64}$/);
      (await RouterOsConnection.open({ ...t, pin: routerOsForm })).close();
      (await RouterOsConnection.open({ ...t, pin: fp })).close();
      // unpinned (no fingerprint recorded) still works: encrypted, identity not verified
      (await RouterOsConnection.open(t)).close();
      const err = await RouterOsConnection.open({ ...t, pin: 'ab'.repeat(32) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RouterOsError);
      expect((err as RouterOsError).kind).toBe('tls');
      expect((err as RouterOsError).message).toMatch(/fingerprint changed/);
    } finally {
      s.close();
    }
  });

  it('the pin goes only to TLS candidates on the pinned port; never adds plain', () => {
    const pin = { port: 8729, fingerprint: 'ab'.repeat(32) };
    expect(withPin(candidates({ port: 8729, tls: true }), pin)).toEqual([
      { port: 8729, tls: true, pin: pin.fingerprint },
    ]);
    expect(withPin(candidates({ port: 9000, tls: true }), pin)).toEqual([
      { port: 9000, tls: true },
      { port: 8729, tls: true, pin: pin.fingerprint },
    ]);
    expect(withPin(candidates({ port: 8728, tls: false }), pin).filter((t) => !t.tls)).toEqual([
      { port: 8728, tls: false },
    ]);
    expect(withPin(candidates({ port: 8729, tls: true }), null)).toEqual([{ port: 8729, tls: true }]);
  });
});
