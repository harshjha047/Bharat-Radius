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

/** Password learning (docs/design/password-learning.md): last hour by state/reason, from PostgreSQL; pending now. */
let learn: { rows: { state: string; reason: string; n: number }[]; pending: number } | null = null;
export function setLearnGauges(rows: { state: string; reason: string; n: number }[], pending: number): void {
  learn = { rows, pending };
}

export function renderMetrics(): string {
  return [
    '# HELP isp_integration_rate_limited_total Integration calls refused with 429.',
    '# TYPE isp_integration_rate_limited_total counter',
    ...[...limited].map(([k, n]) => `isp_integration_rate_limited_total{${k}} ${n}`),
    ...(learn
      ? [
          '# HELP isp_pw_learn_events_1h Password learning rows of the last hour by state and reason.',
          '# TYPE isp_pw_learn_events_1h gauge',
          ...learn.rows.map((r) => `isp_pw_learn_events_1h{state="${r.state}",reason="${r.reason}"} ${r.n}`),
          '# HELP isp_pw_learn_pending Subscribers whose password is still pending.',
          '# TYPE isp_pw_learn_pending gauge',
          `isp_pw_learn_pending ${learn.pending}`,
        ]
      : []),
    '',
  ].join('\n');
}
