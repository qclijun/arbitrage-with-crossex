import { spawnSync } from 'node:child_process';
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

describe('risk report opportunities timeout isolation', () => {
  it('keeps normal opportunities metrics and verdicts identical when fast', async () => {
    const f = await setupExpiringFixture(async (_req, reply) => reply.ok({
      meta: { notionalUsd: 9000, exitMode: 'roll', borosEntry: 'market' },
      warnings: [],
      groups: [{
        tokenId: 2, underlying: 'ETH', maturity: NOW + 40 * 86400,
        markets: [{ marketId: 130, bookStatus: 'ok' }, { marketId: 131, bookStatus: 'ok' }],
        pairs: [{
          base: 'ETH', netFixedApr: 0.04,
          shortLeg: { venue: 'HYPERLIQUID', crossexSymbol: 'HYPERLIQUID_FUTURE_ETH_USDC' },
          longLeg: { venue: 'BINANCE', crossexSymbol: 'BINANCE_FUTURE_ETH_USDT' },
          borosLegs: [{ marketId: 130, side: 'SHORT' }, { marketId: 131, side: 'LONG' }],
        }],
      }],
    }));

    const res = await app!.inject({ url: f.url, headers: HOST });
    expect(res.statusCode).toBe(200);
    const r = res.json().data;
    expect(r.complete).toBe(true);
    expect(r.errors).toEqual({});
    const oppCheck = r.checks.find((c: any) => c.id === 'rollover.next_net_apr');
    expect(oppCheck.status).toBe('OK');
    expect(oppCheck.metrics['rollover.next_net_apr'].value).toBe(0.04);
    expect(oppCheck.metrics['rollover.depth_coverage_ratio'].value).toBe(1);
  });

  it('caps opportunities wait and degrades only rollover.next_net_apr to UNKNOWN on timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let releaseOpp: (() => void) | undefined;
    let oppAborted = false;
    let oppEntered!: () => void;
    const oppStarted = new Promise<void>((resolve) => { oppEntered = resolve; });

    const f = await setupExpiringFixture(async (req: any) => {
      req.raw.on('close', () => { oppAborted = true; });
      oppEntered();
      await new Promise<void>((done) => { releaseOpp = done; });
      return { ok: false };
    });

    const pending = app!.inject({ url: f.url, headers: HOST });
    await oppStarted;
    await vi.advanceTimersByTimeAsync(15_001);
    const res = await pending;
    releaseOpp?.();

    expect(res.statusCode).toBe(200);
    expect(oppAborted).toBe(true);
    const envelope = res.json();
    const r = envelope.data;
    expect(r.complete).toBe(true);
    expect(r.errors).toEqual({});
    expect(r.diagnostics.sources.opportunities[0].result).toBe('timeout');

    const oppCheck = r.checks.find((c: any) => c.id === 'rollover.next_net_apr');
    expect(oppCheck.status).toBe('UNKNOWN');
    expect(oppCheck.metrics['rollover.next_net_apr'].value).toBeNull();
    expect(oppCheck.metrics['rollover.depth_coverage_ratio'].value).toBeNull();
    expect(oppCheck.reason).toMatch(/timed out/i);

    // Unrelated checks keep their measured verdicts (never polluted by data.stale)
    expect(r.checks.find((c: any) => c.id === 'data.age_seconds').status).toBe('OK');
    expect(r.checks.find((c: any) => c.id === 'gate.im_coverage').status).toBe('OK');
    expect(r.checks.find((c: any) => c.id === 'rollover.days_to_maturity').status).toBe('WARNING');

    // Read-only Python report (risk_report.sanitize) matches the same verdict
    const py = spawnSync('python3', ['-c', `import json, sys
sys.path.insert(0, 'scripts')
import risk_report
raw = json.load(sys.stdin)
sanitized = risk_report.sanitize(raw['data'])
opp = next(c for c in sanitized['checks'] if c['id'] == 'rollover.next_net_apr')
print(json.dumps({'opp_status': opp['status'], 'opp_val': opp['metrics']['rollover.next_net_apr']['value'], 'data_status': next(c for c in sanitized['checks'] if c['id'] == 'data.age_seconds')['status']}))`],
      { input: JSON.stringify(envelope), encoding: 'utf8', timeout: 10_000 });
    expect(py.status, py.stderr).toBe(0);
    expect(JSON.parse(py.stdout)).toEqual({ opp_status: 'UNKNOWN', opp_val: null, data_status: 'OK' });
  });

  it('shrinks opportunities timeout to fit remaining 40s report soft budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const startMs = NOW * 1000;
    let releaseOpp: (() => void) | undefined;
    let oppEntered!: () => void;
    const oppStarted = new Promise<void>((resolve) => { oppEntered = resolve; });

    const f = await setupExpiringFixture(async () => {
      oppEntered();
      await new Promise<void>((done) => { releaseOpp = done; });
      return { ok: false };
    }, () => {
      vi.mocked(Date.now).mockReturnValue(startMs + 33_000);
    });

    const pending = app!.inject({ url: f.url, headers: HOST });
    await oppStarted;
    // Remaining budget is 40_000 - 33_000 = 7_000 ms (well below 15_000 ms)
    await vi.advanceTimersByTimeAsync(7_001);
    const res = await pending;
    releaseOpp?.();

    expect(res.statusCode).toBe(200);
    const r = res.json().data;
    expect(r.diagnostics.sources.opportunities[0].result).toBe('timeout');
    expect(r.checks.find((c: any) => c.id === 'rollover.next_net_apr').status).toBe('UNKNOWN');
  });

  it('skips opportunities immediately when 40s report soft budget is already exhausted', async () => {
    const startMs = NOW * 1000;
    let oppCalled = 0;
    const f = await setupExpiringFixture(async (_req, reply) => {
      oppCalled++;
      return reply.ok({});
    }, () => {
      vi.mocked(Date.now).mockReturnValue(startMs + 41_000);
    });

    const res = await app!.inject({ url: f.url, headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(oppCalled).toBe(0);
    const r = res.json().data;
    expect(r.complete).toBe(true);
    expect(r.errors).toEqual({});
    expect(r.diagnostics.sources.opportunities[0].result).toBe('timeout');
    const oppCheck = r.checks.find((c: any) => c.id === 'rollover.next_net_apr');
    expect(oppCheck.status).toBe('UNKNOWN');
    expect(oppCheck.reason).toMatch(/budget exhausted/i);
  });
});
