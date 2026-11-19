import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FUNDING_ASSETS } from '../../src/core/coins';
import { nativeFundingId } from '../../src/core/funding/contract-evidence';
import { FUNDING_FEEDS, parseBinanceStyle } from '../../src/core/funding/feeds';
import { legKey } from '../../src/core/funding/history-cache';
import { createFundingMarket } from '../../src/core/funding/market';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { fundingRateEstimate } from '../../src/core/funding/pair-valuation';
import { enumerateFundingCandidates } from '../../src/core/funding/ranking';
import {
  BINANCE_HOST,
  BINANCE_USDC_COINS,
  allVenueListings,
  binanceExRow,
  binancePremiumRow,
  binanceRule,
} from '../helpers/funding-binance-usdc-fixture';

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });

it('maps the five Binance USDC perpetuals with economic proof, mark basis, and own listing dates', async () => {
  nock(BINANCE_HOST).get('/fapi/v1/exchangeInfo').reply(200, { symbols: [
    ...BINANCE_USDC_COINS.map((c, i) => binanceExRow(c, 'USDC', { onboardDate: 1_704_285_000_000 + i * 300_000 })),
    binanceExRow('BTC', 'USDT', { onboardDate: 1_567_965_300_000 }),
  ] });
  const catalog = createOfficialFundingCatalog({ rules: async () => [
    ...BINANCE_USDC_COINS.map((c) => binanceRule(`BINANCE_FUTURE_${c}_USDC`)),
    binanceRule('BINANCE_FUTURE_BTC_USDT'),
  ] });
  const { listings, rejected } = await catalog.contracts();
  expect(rejected).toEqual([]);
  expect(listings.filter((l) => l.contractId.endsWith('USDC')).map((l) => [l.symbol, l.contractId, l.underlying?.id, l.rateBasis?.id])).toEqual(
    BINANCE_USDC_COINS.map((c) => [`BINANCE_FUTURE_${c}_USDC`, `${c}USDC`, c, 'linear-mark-notional-fraction']),
  );
  for (const l of listings) {
    expect(l.underlying?.evidence).toContain('binance.com/en/price/');
    expect(l.underlying?.evidence).toContain('Exchange-Information');
    expect(l.mappingEvidence).toContain('/fapi/v1/exchangeInfo#');
  }
  expect(catalog.historyContext('BINANCE', 'BTCUSDC')).toMatchObject({ listing: { at: 1_704_285_000_000 } });
  expect(catalog.historyContext('BINANCE', 'BTCUSDT')).toMatchObject({ listing: { at: 1_567_965_300_000 } });
});

it('keeps unreviewed coins unpaired and rejects unreviewed quotes or invalid instrument records', async () => {
  const { underlyingType: _omit, ...noUnderlyingType } = binanceExRow('LTC', 'USDC');
  nock(BINANCE_HOST).get('/fapi/v1/exchangeInfo').reply(200, { symbols: [
    binanceExRow('ADA', 'USDC'),
    binanceExRow('BTC', 'FDUSD'),
    binanceExRow('ETH', 'USDC', { marginAsset: 'USDT' }),
    binanceExRow('SOL', 'USDC', { contractType: 'CURRENT_QUARTER' }),
    binanceExRow('XRP', 'USDC', { status: 'BREAK' }),
    binanceExRow('DOGE', 'USDC', { underlyingType: 'INDEX' }),
    binanceExRow('XBT', 'USDC', { symbol: 'BTCUSDC' }),
    noUnderlyingType,
  ] });
  const catalog = createOfficialFundingCatalog({ rules: async () => [
    binanceRule('BINANCE_FUTURE_ADA_USDC'),
    binanceRule('BINANCE_FUTURE_BTC_FDUSD'),
    binanceRule('BINANCE_FUTURE_ETH_USDC'),
    binanceRule('BINANCE_FUTURE_SOL_USDC'),
    binanceRule('BINANCE_FUTURE_XRP_USDC'),
    binanceRule('BINANCE_FUTURE_DOGE_USDC'),
    binanceRule('BINANCE_FUTURE_BTC_USDC'),
    binanceRule('BINANCE_FUTURE_LTC_USDC'),
  ] });
  const { listings, rejected } = await catalog.contracts();
  expect(listings.map((l) => [l.contractId, l.underlying])).toEqual([['ADAUSDC', null]]);
  expect(enumerateFundingCandidates(listings).unpaired).toEqual([
    { venue: 'BINANCE', contractId: 'ADAUSDC', reason: 'underlying-unverified' },
  ]);
  expect(rejected).toEqual([
    { symbol: 'BINANCE_FUTURE_BTC_FDUSD', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_ETH_USDC', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_SOL_USDC', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_XRP_USDC', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_DOGE_USDC', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_BTC_USDC', reason: 'native-contract-unverified' },
    { symbol: 'BINANCE_FUTURE_LTC_USDC', reason: 'native-contract-unverified' },
  ]);
});

it('reports a Binance exchangeInfo failure as native-source-failed', async () => {
  nock(BINANCE_HOST).get('/fapi/v1/exchangeInfo').reply(503, 'down');
  const { listings, rejected, failures } = await createOfficialFundingCatalog({
    rules: async () => [binanceRule('BINANCE_FUTURE_BTC_USDC')],
  }).contracts();
  expect(listings).toEqual([]);
  expect(rejected).toEqual([{ symbol: 'BINANCE_FUTURE_BTC_USDC', reason: 'native-source-failed' }]);
  expect(failures?.BINANCE).toMatchObject({ at: expect.any(Number), detail: expect.stringContaining('official-http-503') });
});

it('fetches current funding, interval, and caps strictly per Binance contract across the five coins', async () => {
  const requested: string[] = [];
  const rateBySymbol: Record<string, string> = {
    BTCUSDC: '0.00007234', ETHUSDC: '0.00000000', SOLUSDC: '-0.00000546', XRPUSDC: '-0.00001572', DOGEUSDC: '0.00001168',
  };
  const info = [
    { symbol: 'ETHUSDT', fundingIntervalHours: 4, adjustedFundingRateCap: '0.00300', adjustedFundingRateFloor: '-0.00300' },
    { symbol: 'DOGEUSDT', fundingIntervalHours: 8, adjustedFundingRateCap: '0.004875', adjustedFundingRateFloor: '-0.004875' },
    { symbol: 'DOGEUSDC', fundingIntervalHours: 8, adjustedFundingRateCap: '0.00375', adjustedFundingRateFloor: '-0.00375' },
  ];
  for (const c of FUNDING_ASSETS) {
    for (const q of ['USDT', 'USDC'] as const) {
      const symbol = `${c}${q}`;
      nock(BINANCE_HOST).get('/fapi/v1/premiumIndex').query({ symbol }).reply(200, () => {
        requested.push(symbol);
        return binancePremiumRow(symbol, { lastFundingRate: rateBySymbol[symbol] ?? '0.0001' });
      });
    }
  }
  nock(BINANCE_HOST).get('/fapi/v1/fundingInfo').reply(200, info);

  const rates = await FUNDING_FEEDS.BINANCE!();
  expect(requested.sort()).toEqual(FUNDING_ASSETS.flatMap((c) => [`${c}USDT`, `${c}USDC`]).sort());
  const byId = new Map(rates.map((r) => [r.contractId, r]));
  expect(byId.get('BTCUSDC')).toMatchObject({ base: 'BTC', quote: 'USDC', rateText: '0.00007234', intervalHours: 8 });
  expect(byId.get('ETHUSDC')).toMatchObject({ base: 'ETH', quote: 'USDC', rateText: '0.00000000', rate: 0, intervalHours: 8 });
  // ETHUSDC absent from fundingInfo must not borrow ETHUSDT's 4h interval or cap/floor.
  expect(byId.get('ETHUSDC')?.rateCap).toBeUndefined();
  expect(byId.get('ETHUSDC')?.rateFloor).toBeUndefined();
  expect(byId.get('ETHUSDT')).toMatchObject({ intervalHours: 4, rateCap: '0.00300', rateFloor: '-0.00300' });
  expect(byId.get('DOGEUSDT')).toMatchObject({ intervalHours: 8, rateCap: '0.004875', rateFloor: '-0.004875' });
  expect(byId.get('DOGEUSDC')).toMatchObject({ intervalHours: 8, rateCap: '0.00375', rateFloor: '-0.00375' });

  // Propagates per-contract quotes and caps into FundingMarket under distinct legKeys.
  nock.cleanAll();
  for (const c of FUNDING_ASSETS) {
    for (const q of ['USDT', 'USDC'] as const) {
      const symbol = `${c}${q}`;
      nock(BINANCE_HOST).get('/fapi/v1/premiumIndex').query({ symbol }).reply(200,
        binancePremiumRow(symbol, { lastFundingRate: rateBySymbol[symbol] ?? '0.0001' }));
    }
  }
  nock(BINANCE_HOST).get('/fapi/v1/fundingInfo').reply(200, info);
  const market = createFundingMarket({
    contracts: async () => [
      { venue: 'BINANCE', contractId: 'DOGEUSDT', symbol: 'BINANCE_FUTURE_DOGE_USDT',
        underlying: { id: 'DOGE', evidence: 'proof' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'proof' } },
      { venue: 'BINANCE', contractId: 'DOGEUSDC', symbol: 'BINANCE_FUTURE_DOGE_USDC',
        underlying: { id: 'DOGE', evidence: 'proof' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'proof' } },
    ],
    feeds: FUNDING_FEEDS,
    now: () => 1_000_000,
  });
  await market.runOnce();
  const { current } = market.view();
  expect(current.get(legKey({ venue: 'BINANCE', contractId: 'DOGEUSDT' }))).toMatchObject({
    rate: '0.0001', intervalHours: 8, rateCap: '0.004875', rateFloor: '-0.004875',
  });
  expect(current.get(legKey({ venue: 'BINANCE', contractId: 'DOGEUSDC' }))).toMatchObject({
    rate: '0.00001168', intervalHours: 8, rateCap: '0.00375', rateFloor: '-0.00375',
  });
});

const { lastFundingRate: _omitRate, ...missingRateRow } = binancePremiumRow('BTCUSDC');

it.each([
  ['missing rate', missingRateRow, []],
  ['null rate', binancePremiumRow('BTCUSDC', { lastFundingRate: null }), []],
  ['non-numeric rate', binancePremiumRow('BTCUSDC', { lastFundingRate: 'n/a' }), []],
  ['bad cap', binancePremiumRow('BTCUSDC'), [{ symbol: 'BTCUSDC', fundingIntervalHours: 8, adjustedFundingRateCap: '-0.001' }]],
  ['bad floor', binancePremiumRow('BTCUSDC'), [{ symbol: 'BTCUSDC', fundingIntervalHours: 8, adjustedFundingRateFloor: '0.001' }]],
])('rejects Binance feed on %s instead of defaulting', async (_, btcUsdcRow, infoRows) => {
  for (const c of FUNDING_ASSETS) {
    for (const q of ['USDT', 'USDC'] as const) {
      const symbol = `${c}${q}`;
      nock(BINANCE_HOST).get('/fapi/v1/premiumIndex').query({ symbol }).reply(200,
        symbol === 'BTCUSDC' ? btcUsdcRow : binancePremiumRow(symbol));
    }
  }
  nock(BINANCE_HOST).get('/fapi/v1/fundingInfo').reply(200, infoRows);
  await expect(FUNDING_FEEDS.BINANCE!()).rejects.toMatchObject({ details: { code: 'INVALID_RESPONSE' } });
});

it('parses caps and floors per exact symbol in parseBinanceStyle without leaking across quotes', () => {
  const rates = parseBinanceStyle(
    [{ symbol: 'DOGEUSDT', lastFundingRate: '0.0002' }, { symbol: 'DOGEUSDC', lastFundingRate: '-0.0001' }],
    [{ symbol: 'DOGEUSDT', fundingIntervalHours: 8, adjustedFundingRateCap: '0.004875', adjustedFundingRateFloor: '-0.004875' }],
    ['USDT', 'USDC'],
  );
  expect(rates).toEqual([
    { base: 'DOGE', quote: 'USDT', contractId: 'DOGEUSDT', rate: 0.0002, rateText: '0.0002', intervalHours: 8, markPrice: null, nextFundingTime: null, rateCap: '0.004875', rateFloor: '-0.004875' },
    { base: 'DOGE', quote: 'USDC', contractId: 'DOGEUSDC', rate: -0.0001, rateText: '-0.0001', intervalHours: 8, markPrice: null, nextFundingTime: null },
  ]);
});

it.each(BINANCE_USDC_COINS)('pairs Binance %s USDC with every other venue and excludes same-venue Binance USDT/USDC pairing', (coin) => {
  const all = allVenueListings(coin);
  const { candidates, unpaired } = enumerateFundingCandidates(all);
  expect(unpaired).toEqual([]);
  // Same-venue pairing must never occur.
  expect(candidates.filter((c) => c.short.venue === 'BINANCE' && c.long.venue === 'BINANCE')).toEqual([]);
  const bUsdc = all.find((l) => l.venue === 'BINANCE' && l.contractId === `${coin}USDC`)!;
  const bUsdt = all.find((l) => l.venue === 'BINANCE' && l.contractId === `${coin}USDT`)!;
  expect(fundingRateEstimate(bUsdt, bUsdc)).toBeNull();
  expect(fundingRateEstimate(bUsdc, bUsdt)).toBeNull();

  const pair = (s: string, sId: string, l: string, lId: string) =>
    candidates.find((c) => c.short.venue === s && c.short.contractId === sId && c.long.venue === l && c.long.contractId === lId);

  for (const peer of [['BYBIT', `${coin}USDT`], ['OKX', `${coin}-USDT-SWAP`], ['GATE', `${coin}_USDT`], ['ASTER', `${coin}USDT`]] as const) {
    expect(pair('BINANCE', `${coin}USDC`, peer[0], peer[1])?.rateEstimate).toEqual({
      short: { price: 'mark', settlement: 'USDC' }, long: { price: 'mark', settlement: 'USDT' },
    });
    expect(pair(peer[0], peer[1], 'BINANCE', `${coin}USDC`)?.rateEstimate).toEqual({
      short: { price: 'mark', settlement: 'USDT' }, long: { price: 'mark', settlement: 'USDC' },
    });
    expect(pair('BINANCE', `${coin}USDT`, peer[0], peer[1])).not.toHaveProperty('rateEstimate');
  }
  expect(pair('BINANCE', `${coin}USDC`, 'HYPERLIQUID', coin)?.rateEstimate).toEqual({
    short: { price: 'mark', settlement: 'USDC' }, long: { price: 'oracle', settlement: 'USDC' },
  });
  expect(pair('BINANCE', `${coin}USDC`, 'LIGHTER', coin)?.rateEstimate).toEqual({
    short: { price: 'mark', settlement: 'USDC' }, long: { price: 'index', settlement: 'USDC' },
  });
  expect(pair('BINANCE', `${coin}USDC`, 'DERIBIT', `${coin}_USDC-PERPETUAL`)?.rateEstimate).toEqual({
    short: { price: 'mark', settlement: 'USDC' }, long: { price: 'index', settlement: 'USDC' },
  });
  expect(pair('BINANCE', `${coin}USDC`, 'KRAKEN', nativeFundingId('KRAKEN', coin, 'USD')!)?.rateEstimate).toEqual({
    short: { price: 'mark', settlement: 'USDC' }, long: { price: 'index', settlement: 'USD' },
  });
  // Existing boundary preserved: Aster still does not pair across price bases.
  expect(pair('ASTER', `${coin}USDT`, 'HYPERLIQUID', coin)).toBeUndefined();
});

it('leaves Binance USDT and USDC alone with no-comparable-peer instead of pairing same venue', () => {
  const onlyBinance = allVenueListings('BTC').filter((l) => l.venue === 'BINANCE');
  const { candidates, unpaired } = enumerateFundingCandidates(onlyBinance);
  expect(candidates).toEqual([]);
  expect(unpaired).toEqual([
    { venue: 'BINANCE', contractId: 'BTCUSDC', reason: 'no-comparable-peer' },
    { venue: 'BINANCE', contractId: 'BTCUSDT', reason: 'no-comparable-peer' },
  ]);
});
