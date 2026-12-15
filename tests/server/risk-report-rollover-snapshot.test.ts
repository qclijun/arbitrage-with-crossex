import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/server/app';
import { TtlCache } from '../../src/server/cache';
import { credentialIdentity } from '../../src/server/readScope';
import { riskEvidenceRoutes, producerConfigId } from '../../src/server/routes/riskEvidence';
import { riskReportRoutes } from '../../src/server/routes/riskReport';
import { rolloverEvidence } from '../../src/server/rolloverEvidence';
import { MIN_ORDER_VALUE_USD, type RiskScope } from '../../src/core/risk';

const NOW_SEC = 1792280000;
const SIZE = 3.9888313;
const WATCH_ADDRESS = '0x' + 'c'.repeat(40);
const HEADERS = { host: 'localhost:6688', 'x-arb-token': 'synthetic-token' };

let app: FastifyInstance | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function buildFixture(opts: { dust?: boolean; observedAgeMs?: number; positionsComplete?: boolean; assetMetaCred?: string; assetRiskAddress?: string; assetRiskAccountId?: number } = {}) {
  vi.spyOn(Date, 'now').mockReturnValue(NOW_SEC * 1000);
  vi.stubEnv('BOROS_ROOT_ADDRESS', WATCH_ADDRESS);
  vi.stubEnv('BOROS_ACCOUNT_ID', '0');
  vi.stubEnv('BOROS_AGENT_PRIVATE_KEY', '');

  const dataDir = mkdtempSync(path.join(tmpdir(), 'risk-snap-'));
  tempDirs.push(dataDir);
  const monitorDir = path.join(dataDir, 'risk-monitor');
  mkdirSync(monitorDir);

  const cache = new TtlCache();
  const deps = { cache, dataDir } as AppDeps;
  const credId = credentialIdentity(deps);
  const config = { root: WATCH_ADDRESS, terminal_url: 'http://localhost:6688', account_id: 0, base: 'ETH', collateral_token_id: 2 };
  const pScope = { ...config, gate_user_id: 'gate-user', config_id: producerConfigId(config, WATCH_ADDRESS) };
  writeFileSync(path.join(monitorDir, 'config.json'), JSON.stringify(config));
  writeFileSync(path.join(monitorDir, 'state.json'), JSON.stringify({
    producer_scope: pScope, observed_at: NOW_SEC, service_failures: 0, last_complete_run_at: NOW_SEC,
    pending: {}, notify_failures: 0, notify_last_success: NOW_SEC - 60, notify_last_message_id: 1,
  }));
  writeFileSync(path.join(monitorDir, 'heartbeat.json'), JSON.stringify({ producer_scope: pScope, observedAt: NOW_SEC }));

  const accountPool = WATCH_ADDRESS + '000002ffffff';
  const borosPositions = [
    { marketId: 198, marketAcc: accountPool, tokenId: 2, base: 'ETH', venue: 'OKX', side: 'LONG', sizeToken: SIZE, sizeBase: String(SIZE), entryApr: 0.031072, markApr: 0.031072, maturity: 1793318400, mtmUsd: 0, notionalUsd: opts.dust ? MIN_ORDER_VALUE_USD : SIZE * 2500, settleFeeApr: 0.001 },
    { marketId: 196, marketAcc: accountPool, tokenId: 2, base: 'ETH', venue: 'HYPERLIQUID', side: 'SHORT', sizeToken: SIZE, sizeBase: String(SIZE), entryApr: 0.077667, markApr: 0.077667, maturity: 1793318400, mtmUsd: 0, notionalUsd: opts.dust ? MIN_ORDER_VALUE_USD : SIZE * 2500, settleFeeApr: 0.001 },
  ];
  const legs = [198, 196, 213, 209].map((marketId, i) => ({
    marketId, base: 'ETH', venue: i % 2 ? 'Hyperliquid' : 'OKX', direction: i === 0 || i === 3 ? 'short' : 'long',
    bookStatus: 'ok', execApr: 0.06, midApr: 0.06, slippageApr: i < 2 ? 0.005 : 0.0025, sizeWithinTolerance: 10,
    sizing: { deltaSize: i === 0 || i === 3 ? -SIZE : SIZE, orderSide: i === 0 || i === 3 ? 'short' : 'long' },
  }));
  const step = (rows: typeof legs, maturity: number) => ({
    simulation: { legs: rows, collateral: 'ETH', collateralPriceUsd: 2500, secondsToMaturity: maturity - NOW_SEC, estSpreadApr: 0.025, takerDragApr: 0.001, reasons: [] },
    gate: { warnings: [] },
  });
  const sim = {
    simulatedAtMs: NOW_SEC * 1000,
    gasBalanceUsd: 5,
    exit: step(legs.slice(0, 2), 1793318400),
    entry: step(legs.slice(2), 1795737600),
    gate: { blockers: [], warnings: [], margin: { need: 0.04, availableBefore: 0.06, availableAfterExit: 0.1, availableAfter: 0.06, shortfall: 0 } },
    venue: { status: 'Succeed', orders: legs.map((l, i) => ({ marketId: l.marketId, action: i < 2 ? 'close' : 'open', filled: true, matchedSize: SIZE, error: null })) },
  };

  let assetViewCalls = 0;
  let simulateCalls = 0;
  const server = Fastify();
  app = server;
  server.decorateReply('ok', function (data: unknown, options?: { observedAt?: number; coverageComplete?: boolean; stale?: boolean }) {
    return this.send({ ok: true, data, meta: { ts: NOW_SEC * 1000, observedAt: NOW_SEC * 1000, credentialId: credId, coverageComplete: true, ...options } });
  });

  const accountData = {
    userId: 'gate-user', marginBalance: '20000', initialMargin: '1000', maintenanceMargin: '500',
    assets: [{ coin: 'USDT', exchangeType: 'OKX', liability: '0', upnl: '0' }, { coin: 'USDC', exchangeType: 'HYPERLIQUID', liability: '0', upnl: '0' }],
  };
  server.get('/api/account', async (_req, reply) => {
    await cache.get('account', 2000, async () => accountData);
    return reply.ok(accountData);
  });
  server.get('/api/positions', async (_req, reply) => reply.ok({
    positions: [
      { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', positionQty: String(-SIZE), markPrice: '2500', upnl: '0', updateTime: String(NOW_SEC * 1000) },
      { symbol: 'OKX_FUTURE_ETH_USDT', positionQty: String(SIZE), markPrice: '2500', upnl: '0', updateTime: String(NOW_SEC * 1000) },
    ],
    exposure: [{ base: 'ETH', legs: [
      { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: 'HYPERLIQUID', quote: 'USDC', side: 'SHORT', qty: SIZE, value: SIZE * 2500 },
      { symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX', quote: 'USDT', side: 'LONG', qty: SIZE, value: SIZE * 2500 },
    ] }],
  }));
  server.get('/api/account/interest', async (_req, reply) => reply.ok({
    account: accountData,
    buckets: [{ coin: 'USDT', venue: 'OKX', borrow: 0, interestPerDayUsd: 0 }, { coin: 'USDC', venue: 'HYPERLIQUID', borrow: 0, interestPerDayUsd: 0 }],
  }));
  server.get('/api/boros/collateral', async (_req, reply) => reply.ok({
    address: WATCH_ADDRESS, accountId: 0, observedAt: NOW_SEC * 1000, stale: false,
    tokens: [{ symbol: 'ETH', tokenId: 2, priceUsd: 2500, cross: { marketAcc: accountPool, activePositions: 2, netBalance: 0.1, netBalanceExact: '0.1', initialMargin: 0.04, maintenanceMargin: 0.02, availableInitialMargin: 0.04, imCoverage: 2.5, mmCoverage: 5 }, isolated: [] }],
  }));
  server.get('/api/asset-view/:address', async (_req, reply) => {
    assetViewCalls++;
    const observedAtMs = NOW_SEC * 1000 - (opts.observedAgeMs ?? 0);
    return reply.ok({
      assets: [], warnings: [],
      coverage: { borosPositionsComplete: true, borosTxnsComplete: true, backfilling: false },
      risk: {
        version: 2,
        address: opts.assetRiskAddress ?? WATCH_ADDRESS,
        accountId: opts.assetRiskAccountId ?? 0,
        observedAt: observedAtMs,
        stale: false,
        positionsComplete: opts.positionsComplete ?? true,
        positions: borosPositions,
        settlements: { pools: [], complete: true, fromSec: NOW_SEC - 86400, throughSec: NOW_SEC, reason: 'complete ledger' },
        settlement: { netEth: 0, complete: true, fromSec: NOW_SEC - 86400, throughSec: NOW_SEC, reason: 'complete ledger' },
      },
    }, { credentialId: opts.assetMetaCred ?? credId } as unknown as { observedAt?: number });
  });
  const market = (marketId: number, venue: string, maturity: number) =>
    ({ marketId, venue, base: 'ETH', tokenId: 2, collateral: 'ETH', maturity, closeOnly: false, paused: false, spreadVenues: null });
  server.get('/api/boros/pair/context', async (_req, reply) => reply.ok({ spreadMarkets: [], markets: [
    market(198, 'OKX', 1793318400), market(196, 'Hyperliquid', 1793318400), market(213, 'OKX', 1795737600), market(209, 'Hyperliquid', 1795737600)] }));
  server.post('/api/boros/roll/simulate', async (_req, reply) => {
    simulateCalls++;
    return reply.ok(sim);
  });
  server.get('/api/deals', async (_req, reply) => reply.ok([]));
  server.get('/api/orders/open', async (_req, reply) => reply.ok([]));
  server.get('/api/alerts', async (_req, reply) => reply.ok([]));
  server.get('/api/health', async (_req, reply) => reply.ok({ status: 'ok' }));
  server.get('/api/slices', async (_req, reply) => reply.ok({ slices: [], contracts: [] }));
  server.register(riskEvidenceRoutes(deps), { prefix: '/api' });
  server.register(riskReportRoutes(deps), { prefix: '/api' });

  return { server, deps, credId, getCounts: () => ({ assetViewCalls, simulateCalls }) };
}

describe('risk report supplement reuses report asset snapshot', () => {
  it('avoids a second /asset-view read during /risk/report and matches standalone /risk/evidence', async () => {
    const { server, getCounts } = buildFixture();
    await server.ready();

    const reportRes = await server.inject({ url: `/api/risk/report?address=${WATCH_ADDRESS}&fresh=1`, headers: HEADERS });
    expect(reportRes.statusCode).toBe(200);
    const report = reportRes.json().data;
    expect(getCounts().assetViewCalls).toBe(1);
    expect(getCounts().simulateCalls).toBe(1);
    // The atomic-rollover precheck and next-period opportunity checks are
    // hidden from the visible report (page + notifier share visibleRiskChecks);
    // their evidence is still measured in standalone /risk/evidence.
    expect(report.checks.find((c: any) => c.id === 'rollover.incremental_margin_usd')).toBeUndefined();
    expect(report.checks.find((c: any) => c.id === 'rollover.next_net_apr')).toBeUndefined();

    // Standalone /risk/evidence still fetches /asset-view once on its own
    const standalone = (await server.inject({ url: `/api/risk/evidence?address=${WATCH_ADDRESS}`, headers: HEADERS })).json().data;
    expect(getCounts().assetViewCalls).toBe(2);
    expect(standalone.metrics['rollover.atomic_batch_ready'].value).toBe(true);
    expect(standalone.metrics['rollover.next_net_apr'].value).toBeCloseTo(0.024);
  });

  it('uses the same snapshot for dust detection (legs <= $10) without triggering /asset-view or simulate', async () => {
    const { server, getCounts } = buildFixture({ dust: true });
    await server.ready();

    const report = (await server.inject({ url: `/api/risk/report?address=${WATCH_ADDRESS}&fresh=1`, headers: HEADERS })).json().data;
    expect(getCounts().assetViewCalls).toBe(1);
    expect(getCounts().simulateCalls).toBe(0);
    expect(report.checks.find((c: any) => c.id === 'rollover.incremental_margin_usd')).toBeUndefined();
    const dust = (await server.inject({ url: `/api/risk/evidence?address=${WATCH_ADDRESS}`, headers: HEADERS })).json().data;
    expect(dust.metrics['rollover.atomic_batch_ready']).toMatchObject({ value: null, applicability: 'NA', complete: true });
    expect(dust.metrics['rollover.roll_path'].value).toBe('DONE');
  });

  it('keeps UNKNOWN when the shared snapshot exceeds 120s age or has incomplete positions', async () => {
    for (const opts of [{ observedAgeMs: 120_001 }, { positionsComplete: false }]) {
      const { server, getCounts } = buildFixture(opts);
      await server.ready();
      const report = (await server.inject({ url: `/api/risk/report?address=${WATCH_ADDRESS}&fresh=1`, headers: HEADERS })).json().data;
      expect(getCounts().assetViewCalls).toBe(1);
      expect(getCounts().simulateCalls).toBe(0);
      // Hidden check: no visible status to report, stale/incomplete evidence
      // stays fail-closed in the retained evidence metrics.
      expect(report.checks.find((c: any) => c.id === 'rollover.incremental_margin_usd')).toBeUndefined();
      const evidence = (await server.inject({ url: `/api/risk/evidence?address=${WATCH_ADDRESS}`, headers: HEADERS })).json().data;
      expect(evidence.metrics['rollover.atomic_batch_ready']).toMatchObject({ value: null, complete: false });
      await server.close();
    }
  });

  it('fails closed when shared snapshot scope/credential/subaccount does not match', async () => {
    for (const opts of [
      { assetMetaCred: 'other-cred' },
      { assetRiskAddress: '0x' + '2'.repeat(40) },
      { assetRiskAccountId: 1 },
    ]) {
      const { server, getCounts } = buildFixture(opts);
      await server.ready();
      const report = (await server.inject({ url: `/api/risk/report?address=${WATCH_ADDRESS}&fresh=1`, headers: HEADERS })).json().data;
      expect(getCounts().assetViewCalls).toBe(1);
      expect(getCounts().simulateCalls).toBe(0);
      expect(report.checks.find((c: any) => c.id === 'rollover.incremental_margin_usd')).toBeUndefined();
      await server.close();
    }
    // Also verify direct rolloverEvidence fails closed if a foreign sharedAsset scope is passed
    const { server, deps } = buildFixture();
    await server.ready();
    const wrongScope: RiskScope = { credentialId: 'foreign-cred', address: WATCH_ADDRESS, accountId: 0, pool: 'account' };
    const metrics = await rolloverEvidence(server, deps, { credentialId: 'expected-cred', address: WATCH_ADDRESS, accountId: 0, pool: 'account' }, HEADERS, {
      scope: wrongScope, ok: true, data: {} as never, meta: { ts: NOW_SEC * 1000, observedAt: NOW_SEC * 1000, credentialId: 'expected-cred' },
    } as never);
    expect(metrics['rollover.atomic_batch_ready'].value).toBeNull();
    expect(metrics['rollover.atomic_batch_ready'].complete).toBe(false);
  });
});
