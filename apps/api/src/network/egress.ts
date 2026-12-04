import { isIPv4 } from 'node:net';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';

export interface EgressCheck {
  /** This server's outbound IPv4 as seen on the internet; null when unknown. */
  ip: string | null;
  /** ip is in ROUTER_API_SOURCE_IPS (routers allow it); null when either is unknown. */
  listed: boolean | null;
  checkedAt: string;
}

const TTL_MS = 3_600_000;

/**
 * Warns when routers would see the panel connect from an address their allow-lists do not have. Off unless
 * EGRESS_CHECK_URL is set; readers get the cached result and never wait for the outside call (F12).
 */
@Injectable()
export class EgressService implements OnApplicationBootstrap {
  private readonly log = new Logger('egress');
  private last: EgressCheck | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshedAt = 0;

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  onApplicationBootstrap() {
    this.peek();
  }

  /** The cached result (null before the first check); starts a background refresh when stale. */
  peek(): EgressCheck | null {
    if (this.config.routerSetup.egressCheckUrl && !this.refreshing && Date.now() - this.refreshedAt > TTL_MS)
      this.refreshing = this.lookup()
        .then((v) => {
          this.last = v;
          if (v.listed === false)
            this.log.warn(
              `outbound IP ${v.ip} is not in ROUTER_API_SOURCE_IPS (${this.config.radiusTarget.apiSourceIps.join(',') || 'empty'}): routers will refuse the API`,
            );
        })
        .finally(() => {
          this.refreshedAt = Date.now();
          this.refreshing = null;
        });
    return this.last;
  }

  private async lookup(): Promise<EgressCheck> {
    const url = this.config.routerSetup.egressCheckUrl!;
    const checkedAt = new Date().toISOString();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const ip = (await r.text()).trim();
      if (!r.ok || !isIPv4(ip)) return { ip: null, listed: null, checkedAt };
      const list = this.config.radiusTarget.apiSourceIps;
      return { ip, listed: list.length ? list.includes(ip) : false, checkedAt };
    } catch {
      return { ip: null, listed: null, checkedAt };
    }
  }
}
