import { afterEach, expect, it, vi } from 'vitest';
import { createFundingServices } from '../../src/server/funding/services';
import { buildFundingBoard } from '../../src/server/funding/board';
import { buildSettlementBoard } from '../../src/server/funding/settlements';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { mapFundingContracts } from '../../src/core/funding/contract-identity';
import { T, run, stubSource } from '../helpers/funding-history-stub';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('collects, ranks and lists only the configured assets', async () => {
  vi.useFakeTimers({ now: T + 60_000 });
  const stubs = (['BINANCE', 'BYBIT'] as const).map((venue) => {
    vi.spyOn(FUNDING_FEEDS, venue).mockResolvedValue([]);
    return stubSource(venue);
  });
  const products = stubs.flatMap(({ source: { venue } }) => ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'LINK'].map((asset) => ({
    rule: { symbol: `${venue}_FUTURE_${asset}_USDT`, exchangeType: venue, businessType: 'FUTURE', state: 'live', delistTime: '0' },
    native: { venue, contractId: `${asset}USDT`, base: asset, quote: 'USDT', linear: true, live: true,
      listing: { at: 0, evidence: 'listing fixture' }, evidence: 'official instrument fixture' },
  })));
  const services = createFundingServices({ sources: stubs.map((s) => s.source),
    contracts: async () => mapFundingContracts(products.map((p) => p.rule), products.map((p) => p.native)) });
  await run(services);
  for (const { calls, peak } of stubs) {
    expect(new Set(calls.map((c) => c.split(':')[0]))).toEqual(new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'HYPEUSDT']));
    expect(calls.length).toBeLessThanOrEqual(40);
    expect(peak()).toBeLessThanOrEqual(2);
  }
  const market = services.opportunities.market.view();
  const board = buildFundingBoard({ query: { days: 7, compareDays: 30, offset: 0, limit: 50, positiveOnly: false },
    history: services.funding.history, market, admission: null, now: Date.now() });
  expect(board.options.underlyings).toEqual(['BTC', 'DOGE', 'ETH', 'HYPE', 'SOL', 'XRP']);
  expect(board.candidateCount).toBe(12);
  for (const asset of ['SOL', 'XRP', 'DOGE', 'HYPE']) {
    const rows = board.rows.filter((r) => r.underlying === asset);
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.executionBlockers.includes('coin-unsupported'))).toBe(false);
    expect(services.funding.legOf(`BINANCE_FUTURE_${asset}_USDT`)).toEqual({ venue: 'BINANCE', contractId: `${asset}USDT` });
  }
  const settlements = buildSettlementBoard({ query: { offset: 0, limit: 50 }, history: services.funding.history, market, now: Date.now() });
  expect(settlements.options.underlyings).toEqual(['BTC', 'DOGE', 'ETH', 'HYPE', 'SOL', 'XRP']);
  expect(services.funding.legOf('BINANCE_FUTURE_LINK_USDT')).toBeNull();
  const counts = stubs.map((s) => s.calls.length);
  await run(services);
  expect(stubs.map((s) => s.calls.length)).toEqual(counts);
});
