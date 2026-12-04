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

/** Warns when routers would see the panel connect from an address their allow-lists do not have. */
@Injectable()
export class EgressService implements OnApplicationBootstrap {
  private readonly log = new Logger('egress');
  private cached: { at: number; v: Promise<EgressCheck> } | null = null;

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  onApplicationBootstrap() {
    void this.check().then((c) => {
      if (c.listed === false)
        this.log.warn(
          `outbound IP ${c.ip} is not in ROUTER_API_SOURCE_IPS (${this.config.radiusTarget.apiSourceIps.join(',') || 'empty'}): routers will refuse the API`,
        );
    });
  }

  check(): Promise<EgressCheck> {
    if (this.cached && Date.now() - this.cached.at < TTL_MS) return this.cached.v;
    const v = this.lookup();
    this.cached = { at: Date.now(), v };
    return v;
  }

  private async lookup(): Promise<EgressCheck> {
    const url = this.config.routerSetup.egressCheckUrl;
    const checkedAt = new Date().toISOString();
    if (!url) return { ip: null, listed: null, checkedAt };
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
