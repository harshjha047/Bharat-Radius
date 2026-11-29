import { createHmac, timingSafeEqual } from 'node:crypto';

/** What a KYC file link carries: the document, its ISP, the app and the app user it was issued to, expiry. */
export interface KycLinkClaims {
  /** kyc_documents._id */
  d: string;
  /** tenantId */
  t: string;
  /** integration client id */
  c: string;
  /** app user id and name (for the audit log of each open) */
  a: string;
  n: string;
  /** expiry, unix seconds */
  e: number;
}

const b64 = (b: Buffer) => b.toString('base64url');

/** Short-lived, tamper-proof file links (HMAC-SHA256 over the claims); the API serves the file, never a bucket. */
export class KycLinks {
  private readonly key: Buffer;

  constructor(signingKey: string) {
    this.key = createHmac('sha256', signingKey).update('integration-kyc-link-v1').digest();
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.key).update(payload).digest();
  }

  sign(c: KycLinkClaims): string {
    const payload = b64(Buffer.from(JSON.stringify(c)));
    return `${payload}.${b64(this.mac(payload))}`;
  }

  /** Claims when the token is genuine and unexpired; null otherwise. */
  verify(token: string, nowSecs = Math.floor(Date.now() / 1000)): KycLinkClaims | null {
    const [payload, sig, extra] = token.split('.');
    if (!payload || !sig || extra !== undefined) return null;
    const want = this.mac(payload);
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    let c: KycLinkClaims;
    try {
      c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as KycLinkClaims;
    } catch {
      return null;
    }
    if (typeof c.e !== 'number' || c.e < nowSecs) return null;
    if (![c.d, c.t, c.c].every((x) => typeof x === 'string' && /^[0-9a-f]{24}$/.test(x))) return null;
    if (typeof c.a !== 'string' || typeof c.n !== 'string') return null;
    return c;
  }
}
