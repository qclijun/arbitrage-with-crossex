/**
 * Read-only A/B of the engine signed transport: baseline (a fresh TLS connection
 * per request) against the signed pool (keep-alive). Groups alternate
 * baseline -> pool. Each request is getCrossexOrder on a given order; it never
 * creates, cancels or changes anything. Uses the .env credentials and GATE_PROXY
 * in the current directory, the same way the server does.
 *
 *   npx tsx scripts/signed_pool_bench.ts <venueOrderId> [samplesPerGroup=100] [groups=3] [maxSockets=4]
 */
import { gateProxy, makeClientsIfConfigured, requireClients } from '../src/core/clients';
import { EngineTransport } from '../src/core/engine-transport';

const [order, nArg = '100', groupsArg = '3', socketsArg = '4'] = process.argv.slice(2);
if (!order) throw new Error('usage: signed_pool_bench.ts <venueOrderId> [samplesPerGroup] [groups] [maxSockets]');
const N = Number(nArg), GROUPS = Number(groupsArg), SOCKETS = Number(socketsArg);
const GAP_MS = 150; // the engine's default maker fast-poll gap
const clients = requireClients(makeClientsIfConfigured());
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const ms = (x: number | undefined) => (x === undefined ? '-' : x.toFixed(0));
type Name = 'baseline' | 'pool';
const res: Record<Name, { warm: number[]; cold: number[]; err: number }> = {
  baseline: { warm: [], cold: [], err: 0 }, pool: { warm: [], cold: [], err: 0 },
};

async function run(name: Name, group: number): Promise<void> {
  // A new transport per group, so each group's first request is a cold connection.
  const t = new EngineTransport(() => clients, gateProxy);
  t.configure(name === 'pool' ? { maxSockets: SOCKETS } : null);
  const r = res[name];
  const warm: number[] = [];
  for (let i = 0; i < N; i++) {
    const s = performance.now();
    try {
      await t.use(c => c.getCrossexOrder(order));
      (i === 0 ? r.cold : warm).push(performance.now() - s);
    } catch (e) {
      r.err++;
      console.error(`${name} group ${group} #${i}: ${(e as Error).message}`);
    }
    await sleep(GAP_MS);
  }
  await t.close();
  r.warm.push(...warm);
  console.log(`group ${group} ${name}: n=${warm.length} p50 ${ms(q(warm, 0.5))} p95 ${ms(q(warm, 0.95))} cold ${ms(r.cold.at(-1))}`);
}

void (async () => {
  for (let g = 1; g <= GROUPS; g++) {
    await run('baseline', g);
    await run('pool', g);
  }
  for (const [name, r] of Object.entries(res)) {
    console.log(`${name}: n=${r.warm.length} err=${r.err} p50 ${ms(q(r.warm, 0.5))} p95 ${ms(q(r.warm, 0.95))}`
      + ` max ${ms(Math.max(...r.warm))} cold ${r.cold.map(ms).join('/')}`);
  }
})();
