/**
 * Load test for the integration customer reads (LAB or STAGING only, synthetic data). Open loop: RATE calls a second
 * for DURATION seconds, spread over customers and routes; reports latency percentiles and status counts.
 *
 *   # on the lab: synthetic customers, an integration key, their ids
 *   node dist/cli.js seed-scale --tenant <lab-slug> --count 20000
 *   node dist/cli.js integration-create --tenant <lab-slug> --name load --scopes customer --rps 5000 --burst 10000
 *   mongosh "$MONGO_URL" --quiet --eval 'db.subscribers.find({tags:"scale-test"},{_id:1}).limit(5000)
 *     .forEach(s=>print(s._id.toHexString()))' > ids.txt
 *   # from any machine that reaches the lab
 *   LOAD_TARGET=lab BASE_URL=https://lab.example IDS_FILE=ids.txt KEY=brk_... RATE=1200 DURATION=300 \
 *     node --experimental-strip-types scripts/integration-load.ts
 *
 * Run it at 3x (RATE=3600) with a key at the default limit to see 429 (not 5xx) once the key bucket is empty.
 * API CPU and Mongo ops/s come from the lab host while it runs: `docker stats isp-api` and
 * `mongosh --eval 'db.serverStatus().opcounters'` before and after (difference / DURATION).
 */
import { readFileSync } from 'node:fs';

const env = process.env;
if (env.LOAD_TARGET !== 'lab' && env.LOAD_TARGET !== 'staging') {
  console.error('Set LOAD_TARGET=lab or LOAD_TARGET=staging. Never run this against production.');
  process.exit(2);
}
const base = new URL('/api/v1/integrations/customers/', env.BASE_URL ?? '').toString();
const key = env.KEY ?? '';
const ids = readFileSync(env.IDS_FILE ?? 'ids.txt', 'utf8')
  .split(/\s+/)
  .filter((x) => /^[0-9a-f]{24}$/.test(x));
const rate = Number(env.RATE ?? 1200);
const duration = Number(env.DURATION ?? 300);
const maxInFlight = Number(env.MAX_IN_FLIGHT ?? 4000);
const routes = (env.ROUTES ?? ',snapshot,sessions,usage,device').split(',');
if (!key.startsWith('brk_') || !ids.length || !(rate > 0) || !(duration > 0)) {
  console.error('Need KEY=brk_..., IDS_FILE with customer ids, RATE > 0, DURATION > 0.');
  process.exit(2);
}

const latencies: number[] = [];
const status = new Map<string, number>();
const count = (k: string) => status.set(k, (status.get(k) ?? 0) + 1);
let inFlight = 0;
let sent = 0;

async function one(i: number) {
  const id = ids[i % ids.length]!;
  const route = routes[Math.floor(i / ids.length) % routes.length]!;
  const t = performance.now();
  inFlight++;
  try {
    const r = await fetch(`${base}${id}${route ? `/${route}` : ''}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    await r.arrayBuffer();
    latencies.push(performance.now() - t);
    count(String(r.status));
  } catch {
    count('network-error');
  } finally {
    inFlight--;
  }
}

// Due calls from elapsed time (timers fire late, e.g. every 15.6 ms on Windows), so the rate holds.
let issued = 0;
const started = performance.now();
await new Promise<void>((done) => {
  const timer = setInterval(() => {
    const elapsed = Math.min(performance.now() - started, duration * 1000);
    for (const due = Math.floor((rate * elapsed) / 1000); issued < due; issued++) {
      if (inFlight >= maxInFlight) count('client-saturated');
      else void one(sent++);
    }
    if (elapsed >= duration * 1000) {
      clearInterval(timer);
      done();
    }
  }, 10);
});
while (inFlight > 0) await new Promise((r) => setTimeout(r, 50));

latencies.sort((a, b) => a - b);
const pct = (p: number) =>
  latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0;
const total = [...status.values()].reduce((a, b) => a + b, 0);
const errors = [...status]
  .filter(([k]) => k.startsWith('5') || k === 'network-error')
  .reduce((a, [, n]) => a + n, 0);
console.log(
  JSON.stringify(
    {
      target: env.LOAD_TARGET,
      rate,
      duration,
      sent,
      achievedPerSec: Math.round(sent / duration),
      p50ms: Math.round(pct(50)),
      p95ms: Math.round(pct(95)),
      p99ms: Math.round(pct(99)),
      errorRate: total ? errors / total : 0,
      status: Object.fromEntries(status),
    },
    null,
    2,
  ),
);
