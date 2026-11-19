import nock from 'nock';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FUNDING_ASSETS } from '../../src/core/coins';
import { nativeFundingId } from '../../src/core/funding/contract-evidence';
import { mapFundingContracts } from '../../src/core/funding/contract-identity';
import { HISTORY_DAYS, type HistoryDays } from '../../src/core/funding/history';
import { FundingHistoryCache, legKey } from '../../src/core/funding/history-cache';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { normalizeOfficialSettlement } from '../../src/core/funding/history-sources';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import type { PublicRead } from '../../src/core/funding/official-public';
import { enumerateFundingCandidates, rankFundingCandidates } from '../../src/core/funding/ranking';
import { createFundingServices } from '../../src/server/funding/services';
import { run } from '../helpers/funding-history-stub';

beforeEach(() => nock.disableNetConnect());
afterEach(() => { vi.useRealTimers(); nock.cleanAll(); nock.enableNetConnect(); });

const host = 'https://fapi.binance.com';
const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'] as const;
const rule = (symbol: string) => ({ symbol, exchangeType: 'BINANCE', businessType: 'FUTURE', state: 'live', delistTime: '0' });
const exRow = (base: string, quote: string, extra: Record<string, unknown> = {}) => ({
  symbol: `${base}${quote}`, baseAsset: base, quoteAsset: quote, marginAsset: quote,
  contractType: 'PERPETUAL', status: 'TRADING', underlyingType: 'COIN', onboardDate: 1_704_285_000_000, ...extra,
});

const allVenueListings = (coin: typeof COINS[number]) => {
  const specs: Array<[string, string, string]> = [
    ['BINANCE', 'USDT', `${coin}USDT`],
    ['BINANCE', 'USDC', `${coin}USDC`],
    ['BYBIT', 'USDT', `${coin}USDT`],
    ['OKX', 'USDT', `${coin}-USDT-SWAP`],
    ['GATE', 'USDT', `${coin}_USDT`],
    ['ASTER', 'USDT', `${coin}USDT`],
    ['HYPERLIQUID', 'USDC', coin],
    ['LIGHTER', 'USDC', coin],
    ['KRAKEN', 'USD', nativeFundingId('KRAKEN', coin, 'USD')!],
    ['DERIBIT', 'USDC', `${coin}_USDC-PERPETUAL`],
  ];
  return mapFundingContracts(
    specs.map(([venue, quote]) => ({ symbol: `${venue}_FUTURE_${coin}_${quote}`, exchangeType: venue, businessType: 'FUTURE', state: 'live', delistTime: '0' })),
    specs.map(([venue, quote, contractId]) => ({
      venue, contractId, base: coin, quote, linear: true, live: true, listing: null, evidence: 'synthetic',
    })),
  ).listings;
};

const H = 3_600_000;
const D = 24 * H;
const CUTOFF = Date.UTC(2026, 10, 19, 0);
const NOW = CUTOFF + 120_000;

function binanceHistoryReader(opts: {
  rateOf?: (symbol: string, at: number) => string;
  skewMs?: number;
  drop?: { symbol: string; at: number };
  conflict?: { symbol: string; at: number };
  wrongContract?: { symbol: string; returnedSymbol: string };
} = {}): PublicRead {
  const listStart = CUTOFF - 400 * D;
  return async (venue, url) => {
    const q = new URL(url).searchParams;
    const startTime = Number(q.get('startTime'));
    const endTime = Number(q.get('endTime'));
    if (venue === 'BINANCE') {
      const symbol = q.get('symbol')!;
      const out: Array<{ symbol: string; fundingTime: number; fundingRate: string; rateType: string }> = [];
      for (let t = listStart; t <= CUTOFF; t += 8 * H) {
        const rawT = t + (opts.skewMs ?? 0);
        if (rawT < startTime || rawT > endTime) continue;
        if (opts.drop?.symbol === symbol && opts.drop.at === t) continue;
        const rate = opts.rateOf?.(symbol, t) ?? (symbol === 'BTCUSDC' ? '0.0001' : '0.0003');
        const rowSym = opts.wrongContract?.symbol === symbol ? opts.wrongContract.returnedSymbol : symbol;
        out.push({ symbol: rowSym, fundingTime: rawT, fundingRate: rate, rateType: 'Regular' });
        if (opts.conflict?.symbol === symbol && opts.conflict.at === t) {
          out.push({ symbol: rowSym, fundingTime: rawT, fundingRate: '0.0009', rateType: 'Regular' });
        }
      }
      return out.slice(0, 1000);
    }
    const list: Array<{ symbol: string; fundingRateTimestamp: string; fundingRate: string }> = [];
    for (let t = Math.floor(endTime / (8 * H)) * 8 * H; t >= startTime && t >= listStart; t -= 8 * H) {
      list.push({ symbol: 'BTCUSDT', fundingRateTimestamp: String(t), fundingRate: '0.00005' });
    }
    return { retCode: 0, result: { list: list.slice(0, 200) } };
  };
}

it('collects 7-365d settled Binance USDC history with positive/zero/negative rates and skew, ranking independently of USDT', async () => {
  vi.useFakeTimers({ now: NOW });
  const read = binanceHistoryReader({
    skewMs: 26,
    rateOf: (sym, t) => (sym === 'BTCUSDC' ? (t === CUTOFF ? '0.00000000' : t === CUTOFF - 8 * H ? '-0.0001' : '0.0001') : '0.0003'),
  });
  const cache = new FundingHistoryCache();
  const sources = createOfficialHistorySources({
    read,
    now: Date.now,
    context: () => ({ listing: { at: CUTOFF - 400 * D, evidence: 'official onboardDate', kind: 'listed-at' }, rules: [] }),
  });
  const keys = [
    { venue: 'BINANCE', contractId: 'BTCUSDC' },
    { venue: 'BINANCE', contractId: 'BTCUSDT' },
    { venue: 'BYBIT', contractId: 'BTCUSDT' },
  ];
  await run(createFundingHistoryRefresher({ cache, sources, legs: async () => keys, inferCadence: true }));

  const listings = allVenueListings('BTC').filter((l) => keys.some((k) => k.venue === l.venue && k.contractId === l.contractId));
  const { candidates } = enumerateFundingCandidates(listings);
  expect(candidates.every((c) => c.short.venue !== c.long.venue)).toBe(true);

  for (const days of HISTORY_DAYS) {
    const page = rankFundingCandidates({ candidates, history: cache, now: NOW, days });
    expect(page.rankedCount).toBe(4);
    const usdcShort = page.rows.find((r) => r.candidate.short.contractId === 'BTCUSDC' && r.candidate.long.venue === 'BYBIT')!;
    const usdtShort = page.rows.find((r) => r.candidate.short.contractId === 'BTCUSDT' && r.candidate.long.venue === 'BYBIT')!;
    const w = (row: typeof usdcShort, d: HistoryDays) => row.windows.find((x) => x.days === d)!;
    expect(w(usdcShort, days)).toMatchObject({ eligible: true, coverage: 'complete' });
    expect(w(usdtShort, days)).toMatchObject({ eligible: true, coverage: 'complete' });
    // BTCUSDC: 1 zero + 1 negative (-0.0001) + (days*3 - 2) positive (+0.0001); net minus BYBIT (days*3 * 0.00005).
    const expectedUsdcTotal = ((days * 3 - 3) * 0.0001 - days * 3 * 0.00005).toFixed(6);
    expect(Number(w(usdcShort, days).netTotal)).toBeCloseTo(Number(expectedUsdcTotal), 10);
    expect(Number(w(usdtShort, days).netTotal)).toBeGreaterThan(Number(w(usdcShort, days).netTotal));
  }
});

it('flags missing settlements, rate conflicts, and contract mismatches on Binance USDC history', async () => {
  vi.useFakeTimers({ now: NOW });
  const dropAt = CUTOFF - 10 * D;
  const ctx = () => ({ listing: { at: CUTOFF - 400 * D, evidence: 'official onboardDate', kind: 'listed-at' as const }, rules: [] });
  const partialSources = createOfficialHistorySources({
    read: binanceHistoryReader({ drop: { symbol: 'BTCUSDC', at: dropAt } }),
    now: Date.now,
    context: ctx,
  });
  const partialCache = new FundingHistoryCache();
  await run(createFundingHistoryRefresher({
    cache: partialCache, sources: partialSources, legs: async () => [{ venue: 'BINANCE', contractId: 'BTCUSDC' }, { venue: 'BYBIT', contractId: 'BTCUSDT' }],
    inferCadence: true,
  }));
  expect(partialCache.evaluate({ underlying: 'BTC', short: { venue: 'BINANCE', contractId: 'BTCUSDC' }, long: { venue: 'BYBIT', contractId: 'BTCUSDT' }, days: 7 }, NOW))
    .toMatchObject({ coverage: 'complete', historyEligible: true });
  expect(partialCache.evaluate({ underlying: 'BTC', short: { venue: 'BINANCE', contractId: 'BTCUSDC' }, long: { venue: 'BYBIT', contractId: 'BTCUSDT' }, days: 30 }, NOW))
    .toMatchObject({ coverage: 'partial', historyEligible: false, netTotal: null, short: { missingEvents: [dropAt] } });

  // Conflicting duplicate settlements at the same timestamp -> unknown / settlement-conflict.
  const conflictSources = createOfficialHistorySources({
    read: binanceHistoryReader({ conflict: { symbol: 'BTCUSDC', at: CUTOFF } }),
    now: Date.now,
    context: ctx,
  });
  const conflictCache = new FundingHistoryCache();
  await run(createFundingHistoryRefresher({
    cache: conflictCache, sources: conflictSources, legs: async () => [{ venue: 'BINANCE', contractId: 'BTCUSDC' }, { venue: 'BYBIT', contractId: 'BTCUSDT' }], inferCadence: true,
  }));
  const conflictPage = rankFundingCandidates({
    candidates: [{ id: 'c', underlying: 'BTC', short: { venue: 'BINANCE', contractId: 'BTCUSDC' }, long: { venue: 'BYBIT', contractId: 'BTCUSDT' } }],
    history: conflictCache, now: NOW, days: 7,
  });
  expect(conflictPage.rows[0]!.windows[0]).toMatchObject({
    eligible: false, coverage: 'unknown',
    reasons: expect.arrayContaining(['short:settlement-conflict']),
  });
  expect(conflictPage.rows[0]!.windows[0]!.result?.short.conflicts.length).toBeGreaterThan(0);

  // Contract mismatch in fundingRate payload -> rejected explicitly.
  expect(normalizeOfficialSettlement(
    { venue: 'BINANCE', api: '/fapi/v1/fundingRate', contractId: 'BTCUSDC' },
    { symbol: 'BTCUSDT', fundingTime: CUTOFF, fundingRate: '0.0001', rateType: 'Regular' },
    8, 'fixture',
  )).toBeNull();
  const mismatchSources = createOfficialHistorySources({
    read: binanceHistoryReader({ wrongContract: { symbol: 'BTCUSDC', returnedSymbol: 'BTCUSDT' } }),
    now: Date.now,
    context: ctx,
  });
  const mismatchCache = new FundingHistoryCache();
  await run(createFundingHistoryRefresher({
    cache: mismatchCache, sources: mismatchSources, legs: async () => [{ venue: 'BINANCE', contractId: 'BTCUSDC' }], inferCadence: true,
  }));
  expect(mismatchCache.snapshot()!.legs.get(legKey({ venue: 'BINANCE', contractId: 'BTCUSDC' }))!.leg.lastAttempt)
    .toMatchObject({ outcome: 'error', reason: 'source-error', detail: expect.stringContaining('history-contract-mismatch') });
});

it('limits Binance USDC discovery and feeds to the five FUNDING_ASSETS', async () => {
  nock(host).get('/fapi/v1/exchangeInfo').reply(200, { symbols: [
    ...COINS.map((c) => exRow(c, 'USDC')),
    exRow('ADA', 'USDC'),
  ] });
  for (const c of FUNDING_ASSETS) {
    for (const q of ['USDT', 'USDC'] as const) {
      nock(host).get('/fapi/v1/premiumIndex').query({ symbol: `${c}${q}` }).reply(200, { symbol: `${c}${q}`, lastFundingRate: '0.0001' });
    }
  }
  nock(host).get('/fapi/v1/fundingInfo').reply(200, []);
  const catalog = createOfficialFundingCatalog({
    rules: async () => [...COINS.map((c) => rule(`BINANCE_FUTURE_${c}_USDC`)), rule('BINANCE_FUTURE_ADA_USDC')],
  });
  const services = createFundingServices({ contracts: catalog.contracts });
  await services.runOnce();
  const { contracts } = services.opportunities.market.view();
  expect(contracts.state).toBe('ready');
  if (contracts.state === 'ready') {
    expect(contracts.listings.map((l) => l.contractId)).toEqual(COINS.map((c) => `${c}USDC`));
    expect(contracts.rejected).toEqual([]);
  }
  expect(services.funding.legOf('BINANCE_FUTURE_ADA_USDC')).toBeNull();
  expect(services.funding.legOf('BINANCE_FUTURE_BTC_USDC')).toEqual({ venue: 'BINANCE', contractId: 'BTCUSDC' });
});
