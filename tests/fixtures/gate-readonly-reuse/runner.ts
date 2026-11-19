/** Local fixture child for gate-readonly-connection.test.ts: synthetic creds & TLS origin, no live access. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gateProxy, makeClients, type Clients } from '../../../src/core/clients';
import { Store } from '../../../src/engine/db';
import { gateVenue } from '../../../src/engine/venueGate';
import { buildApp } from '../../../src/server/app';
import { TtlCache } from '../../../src/server/cache';
import { createSignedTransports } from '../../../src/server/signed-transports';

interface RunnerInput {
  mode: 'reuse' | 'asset-timing' | 'asset-timing-baseline' | 'order-routes' | 'idle-close' | 'proxy-fail' | 'proxy-switch' | 'no-proxy' | 'untrusted';
  endpoint?: string;
  nextProxy?: string;
}

const HOST = { host: 'localhost:6688', 'x-arb-token': 'test-token' };
const ADDRESS = '0x' + '1'.repeat(40);

function parseServerTiming(header: unknown): Record<string, number> {
  if (typeof header !== 'string' || !header) return {};
  return Object.fromEntries(header.split(', ').map((part) => {
    const [k, v] = part.split(';dur=');
    return [k, Number(v)];
  }));
}

async function main(): Promise<void> {
  const input = JSON.parse(process.argv[2]) as RunnerInput;
  const dataDir = mkdtempSync(path.join(tmpdir(), 'gate-ro-'));
  let clients: Clients = makeClients({ key: 'offline-key', secret: 'offline-secret' });
  if (input.mode === 'no-proxy' && input.endpoint) clients.api.basePath = input.endpoint;
  const getClients = () => clients;
  const transports = createSignedTransports(getClients, gateProxy);
  const app = buildApp({
    getClients,
    ...(input.mode === 'asset-timing-baseline' ? {} : { withReadClient: (fn) => transports.readOnly.use(fn) }),
    cache: new TtlCache(),
    dataDir,
    authToken: 'test-token',
    engine: {
      store: new Store(':memory:'),
      venue: gateVenue(getClients),
      clock: { now: () => Date.now() },
    },
    borosFetch: async (url) => {
      const target = String(url);
      if (target.includes('/markets')) {
        return new Response(JSON.stringify({ results: [], total: 0, skip: 0 }), { status: 200 });
      }
      if (target.includes('/market-acc-infos-by-root')) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (target.includes('/settlement-events')) {
        return new Response(JSON.stringify({ results: [], resumeToken: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    },
  });
  await app.ready();

  try {
    if (input.mode === 'reuse') {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        statuses.push((await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode);
        statuses.push((await app.inject({ url: '/api/positions?fresh=1', headers: HOST })).statusCode);
        statuses.push((await app.inject({ url: '/api/orders/open?fresh=1', headers: HOST })).statusCode);
      }
      transports.invalidate();
      clients = makeClients({ key: 'second-key', secret: 'second-secret' });
      if (input.endpoint) clients.api.basePath = input.endpoint;
      statuses.push((await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode);
      console.log(JSON.stringify({ statuses, stats: transports.readOnly.stats() }));
    } else if (input.mode === 'asset-timing' || input.mode === 'asset-timing-baseline') {
      const first = await app.inject({ url: `/api/asset-view/${ADDRESS}?fresh=1&rebates=0`, headers: HOST });
      const second = await app.inject({ url: `/api/asset-view/${ADDRESS}?fresh=1&rebates=0`, headers: HOST });
      console.log(JSON.stringify({
        statuses: [first.statusCode, second.statusCode],
        timings: [
          parseServerTiming(first.headers['server-timing']),
          parseServerTiming(second.headers['server-timing']),
        ],
      }));
    } else if (input.mode === 'order-routes') {
      const queryRes = await app.inject({ method: 'GET', url: '/api/orders/ord-123', headers: HOST });
      const cancelRes = await app.inject({ method: 'DELETE', url: '/api/orders/ord-123', headers: HOST });
      console.log(JSON.stringify({
        statuses: [queryRes.statusCode, cancelRes.statusCode],
        readStatsAfterOrders: transports.readOnly.stats(),
      }));
    } else if (input.mode === 'idle-close') {
      const r1 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      // Tell parent via stderr/signal? No — parent closes idle sockets via idleTimeout or after first response!
      await new Promise((r) => setTimeout(r, 80));
      const r2 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      console.log(JSON.stringify({ statuses: [r1, r2] }));
    } else if (input.mode === 'proxy-fail') {
      const r1 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      console.log(JSON.stringify({ statuses: [r1] }));
    } else if (input.mode === 'proxy-switch') {
      const r1 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      process.env.GATE_PROXY = input.nextProxy ?? '';
      const r2 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      process.env.GATE_PROXY = '';
      clients = makeClients({ key: 'offline-key', secret: 'offline-secret' });
      clients.api.basePath = input.endpoint!;
      const r3 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      console.log(JSON.stringify({ statuses: [r1, r2, r3], stats: transports.readOnly.stats() }));
    } else if (input.mode === 'no-proxy') {
      const r1 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      const r2 = (await app.inject({ url: '/api/positions?fresh=1', headers: HOST })).statusCode;
      console.log(JSON.stringify({ statuses: [r1, r2], stats: transports.readOnly.stats() }));
    } else if (input.mode === 'untrusted') {
      const r1 = (await app.inject({ url: '/api/account?fresh=1', headers: HOST })).statusCode;
      console.log(JSON.stringify({ statuses: [r1] }));
    }
  } finally {
    await app.close();
    await transports.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
