/**
 * Prometheus counters of this API process, served on GET /metrics (outside /api, so not reachable through the
 * proxy). Labels stay low-cardinality: never a key id, customer or address.
 */
const limited = new Map<string, number>();

/** One integration call refused with 429. reason: key | route | customer | cooldown | sensitive | verify | reseller. */
export function countRateLimited(scope: string, reason: string): void {
  const k = `scope="${scope}",reason="${reason}"`;
  limited.set(k, (limited.get(k) ?? 0) + 1);
}

export function renderMetrics(): string {
  return [
    '# HELP isp_integration_rate_limited_total Integration calls refused with 429.',
    '# TYPE isp_integration_rate_limited_total counter',
    ...[...limited].map(([k, n]) => `isp_integration_rate_limited_total{${k}} ${n}`),
    '',
  ].join('\n');
}
