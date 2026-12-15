import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/server/app';
import { TtlCache } from '../../src/server/cache';
import { credentialIdentity } from '../../src/server/readScope';
import { riskReportRoutes } from '../../src/server/routes/riskReport';
import type { RiskScope } from '../../src/core/risk';

const NOW = 1800000000;
const ADDRESS = '0x' + '1'.repeat(40);
const POOL = ADDRESS + '000002ffffff';
const HOST = { host: 'localhost:6688', 'x-arb-token': 'synthetic-token' };

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function setupExpiringFixture(
  oppHandler: (req: unknown, reply: any) => Promise<unknown> | unknown,
  onSupplement?: () => void,
) {
  vi.stubEnv('BOROS_ACCOUNT_ID', '0');
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  const deps = { cache: new TtlCache() } as AppDeps;
  const scope: RiskScope = { credentialId: credentialIdentity(deps), address: ADDRESS, accountId: 0, pool: 'account' };
  const meta = { ts: NOW * 1000, observedAt: NOW * 1000, credentialId: scope.credentialId, coverageComplete: true };
  const legs = ['HYPERLIQUID', 'BINANCE'].map((exchange, i) => ({
    exchange,
    symbol: exchange + '_FUTURE_ETH_' + (i ? 'USDT' : 'USDC'),
    quote: i ? 'USDT' : 'USDC',
    side: i ? 'LONG' : 'SHORT',
    qty: 3,
    value: 9000,
  }));
  const boros = legs.map((p, i) => ({
    marketAcc: POOL, marketId: 128 + i, venue: p.exchange, side: p.side,
    base: 'ETH', tokenId: 2, sizeBase: '3', sizeToken: 3, maturity: NOW + 10 * 86400,
    entryApr: i ? 0.04 : 0.08, markApr: i ? 0.04 : 0.08,
    mtmUsd: 0, mtmUsdExact: '0', notionalUsd: 9000, notionalUsdExact: '9000', settleFeeApr: 0.001,
  }));
  const account = {
    userId: 'gate-user', marginBalance: '200', initialMargin: '100', maintenanceMargin: '50',
    assets: [{ coin: 'USDT', exchangeType: 'BINANCE', liability: '0', upnl: '0' }, { coin: 'USDC', exchangeType: 'HYPERLIQUID', liability: '0', upnl: '0' }],
  };
  const snapshots: Record<string, unknown> = {
    '/account': account,
    '/positions': {
      positions: legs.map((p, i) => ({ symbol: p.symbol, positionQty: i ? '3' : '-3', markPrice: '3000', upnl: '0', updateTime: String(NOW * 1000) })),
      exposure: [{ base: 'ETH', legs }],
    },
    '/account/interest': {
      account,
      buckets: [{ coin: 'USDT', venue: 'BINANCE', borrow: 0, interestPerDayUsd: 0 }, { coin: 'USDC', venue: 'HYPERLIQUID', borrow: 0, interestPerDayUsd: 0 }],
    },
    '/boros/collateral': {
      address: ADDRESS, accountId: 0, observedAt: NOW * 1000, stale: false,
      tokens: [{ symbol: 'ETH', tokenId: 2, priceUsd: 3000, cross: { marketAcc: POOL, activePositions: 2, netBalance: 0.1, netBalanceExact: '0.1', initialMargin: 0.04, maintenanceMargin: 0.02, availableInitialMargin: 0.04, imCoverage: 2.5, mmCoverage: 5 }, isolated: [] }],
    },
    [`/asset-view/${ADDRESS}`]: {
      assets: [], warnings: [],
      coverage: { borosPositionsComplete: true, borosTxnsComplete: true, backfilling: false },
      risk: {
        version: 2, address: ADDRESS, accountId: 0, observedAt: NOW * 1000, stale: false, positionsComplete: true, positions: boros,
        settlements: { pools: [], complete: true, fromSec: NOW - 86400, throughSec: NOW, reason: 'complete ledger' },
        settlement: { netEth: 0, complete: true, fromSec: NOW - 86400, throughSec: NOW, reason: 'complete ledger' },
      },
    },
    '/risk/evidence': {
      scope, metrics: {},
      baseline: { boros: { '128': -3, '129': 3 }, perps: { HYPERLIQUID_FUTURE_ETH_USDC: -3, BINANCE_FUTURE_ETH_USDT: 3 }, opened_at: NOW - 86400, observed_at: NOW, evidence: 'fixture' },
      fundingGapStartedAt: null, reason: '',
    },
    '/deals': [],
    '/orders/open': [],
    '/alerts': [],
    '/health': { status: 'ok' },
    '/slices': { slices: [], contracts: [] },
  };

  const server = Fastify();
  app = server;
  server.decorateReply('ok', function (data: unknown, options?: { observedAt?: number; coverageComplete?: boolean }) {
    return this.send({ ok: true, data, meta: { ...meta, ...options } });
  });
  for (const [routePath, data] of Object.entries(snapshots)) {
    server.get('/api' + routePath, async (_req, reply) => {
      if (routePath === '/risk/evidence') onSupplement?.();
      return reply.send({ ok: true, data, meta: { ...meta, observedAt: Date.now() } });
    });
  }
  server.get('/api/opportunities', oppHandler);
  server.register(riskReportRoutes(deps), { prefix: '/api' });
  await server.ready();
  return { url: `/api/risk/report?address=${ADDRESS}&fresh=1` };
}

describe('risk report opportunities isolation', () => {
  // The next-period opportunity check is hidden from Risk (visibleRiskChecks),
  // so the report no longer reads /opportunities at all: a hanging quote
  // cannot delay or degrade it. Its rule/metrics stay measured only via
  // standalone /risk/evidence, like the atomic-rollover precheck.
  it('never reads /opportunities, however long the quote would take', async () => {
    let oppCalled = 0;
    const f = await setupExpiringFixture(async () => {
      oppCalled++;
      return new Promise<never>(() => {}); // hangs forever if ever read
    });

    const res = await app!.inject({ url: f.url, headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(oppCalled).toBe(0);
    const r = res.json().data;
    expect(r.complete).toBe(true);
    expect(r.errors).toEqual({});
    expect(r.diagnostics.sources.opportunities).toBeUndefined();
    expect(r.checks.find((c: any) => c.id === 'rollover.next_net_apr')).toBeUndefined();

    // Unrelated checks keep their measured verdicts.
    expect(r.checks.find((c: any) => c.id === 'data.age_seconds').status).toBe('OK');
    expect(r.checks.find((c: any) => c.id === 'gate.im_coverage').status).toBe('OK');
    expect(r.checks.find((c: any) => c.id === 'rollover.days_to_maturity').status).toBe('WARNING');
  });
});
