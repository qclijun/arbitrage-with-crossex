import { afterEach, expect, it, vi } from 'vitest';
import { fetchJson } from '../api/client';
import { fundingGapFingerprint, type RiskScope } from './risk';
import { riskMeasurements, type RiskInputs } from './riskSources';
const now = 1800000000, address = '0x' + '1'.repeat(40);
afterEach(() => vi.unstubAllGlobals());
it.each(['ETH-cross', 'account'] as const)('keeps the proved %s gap duration frozen across UNKNOWN and page visits', async pool => {
  const scope: RiskScope = { credentialId: 'fixture', address, accountId: 0, pool };
  async function snapshot<T>(data: T) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, data,
      meta: { ts: now * 1000, observedAt: now * 1000, credentialId: 'fixture', coverageComplete: true } }))));
    return { data: await fetchJson<T>('/synthetic-risk-fixture') };
  }
  const legs = [
    { symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX', base: 'ETH', quote: 'USDT', side: 'LONG', qty: 3, value: 9000 },
    { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: 'HYPERLIQUID', base: 'ETH', quote: 'USDC', side: 'SHORT', qty: 3, value: 9000 },
  ];
  const input = {
    account: await snapshot({ assets: [] }), interest: await snapshot({ buckets: [] }),
    collateral: await snapshot({ address, accountId: 0, observedAt: now * 1000, stale: false, tokens: [] }),
    positions: await snapshot({ positions: legs.map(p => ({ symbol: p.symbol, positionQty: p.side === 'LONG' ? '3' : '-3', markPrice: '3000' })), exposure: [{ base: 'ETH', legs }] }),
    asset: await snapshot({ assets: [], warnings: [], coverage: { borosPositionsComplete: true, borosTxnsComplete: true, backfilling: false },
      risk: { version: 2, address, accountId: 0, observedAt: now * 1000, stale: false, positionsComplete: true, positions: [] } }),
    supplement: await snapshot({ scope, metrics: {}, reason: '', baseline: { boros: {}, perps: {}, opened_at: now - 1000, observed_at: now, evidence: 'verified' },
      fundingGapStartedAt: now - 660, fundingGapObservedAt: now, fundingGapEth: 6,
      fundingGapFingerprint: fundingGapFingerprint(legs, [], scope), fundingGapConfirmedSeconds: 60, fundingGapInterruptionExcluded: true }),
    slices: await snapshot({ slices: [], contracts: legs.map(p => ({ contract: p.symbol, status: 'reconciled', actual: p.side === 'LONG' ? '3' : '-3' })), observedAt: now * 1000, stale: false }),
    deals: await snapshot([]), orders: await snapshot([]), alerts: await snapshot([]), health: await snapshot({ status: 'ok' }),
  } as unknown as RiskInputs;
  for (const visit of [now, now + 10]) {
    const metric = riskMeasurements(scope, input, visit).metrics['rollover.uncovered_funding_seconds'];
    expect(metric.value).toBe(60);
    expect(metric.details?.some(d => /UNKNOWN|unknown/.test(d.reason ?? ''))).toBe(true);
  }
});
