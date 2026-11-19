import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { enumerateFundingCandidates, rankFundingCandidates } from '../../src/core/funding/ranking';
import { FundingHistoryCache, legKey } from '../../src/core/funding/history-cache';
import { parseKraken } from '../../src/core/funding/feeds';
import { nativeFundingListings } from '../helpers/funding-hyperliquid-fixture';

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });
const rule = (symbol: string) => ({ symbol, exchangeType: symbol.split('_')[0]!, businessType: 'FUTURE', state: 'live', delistTime: '0' });
const ASSETS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'] as const;

// Trimmed from GET https://futures.kraken.com/derivatives/api/v3/instruments (2026-11-18T22:25Z):
// Kraken's record writes base BTC for PF_XBTUSD; Dogecoin is PF_DOGEUSD.
const pf = (symbol: string, base: string, extra: Record<string, unknown> = {}) => ({ symbol, type: 'flexible_futures',
  base, quote: 'USD', pair: `${base}:USD`, contractSize: 1, tradeable: true, suspended: false, openingDate: '2022-03-22T13:15:36Z', ...extra });
function mockKraken(extra: unknown[] = []) {
  nock('https://futures.kraken.com').get('/derivatives/api/v3/instruments').reply(200, { result: 'success', instruments: [
    pf('PF_XBTUSD', 'BTC'), pf('PF_ETHUSD', 'ETH'), pf('PF_SOLUSD', 'SOL'), pf('PF_XRPUSD', 'XRP'),
    pf('PF_DOGEUSD', 'DOGE', { openingDate: '2022-06-20T12:57:30Z' }), pf('PF_ETHFIUSD', 'ETHFI'), ...extra,
  ] });
}
const kraken = (coins: readonly string[]) => coins.map((c) => rule(`KRAKEN_FUTURE_${c}_USD`));

it('maps the five Kraken PF_ perps by their exact product codes, with identity and index-basis evidence', async () => {
  mockKraken();
  const catalog = createOfficialFundingCatalog({ rules: async () => kraken(ASSETS) });
  const { listings, rejected } = await catalog.contracts();
  expect(rejected).toEqual([]);
  expect(listings.map((l) => [l.symbol, l.contractId, l.underlying?.id, l.rateBasis?.id])).toEqual([
    ['KRAKEN_FUTURE_BTC_USD', 'PF_XBTUSD', 'BTC', 'linear-index-notional-fraction'],
    ['KRAKEN_FUTURE_ETH_USD', 'PF_ETHUSD', 'ETH', 'linear-index-notional-fraction'],
    ['KRAKEN_FUTURE_SOL_USD', 'PF_SOLUSD', 'SOL', 'linear-index-notional-fraction'],
    ['KRAKEN_FUTURE_XRP_USD', 'PF_XRPUSD', 'XRP', 'linear-index-notional-fraction'],
    ['KRAKEN_FUTURE_DOGE_USD', 'PF_DOGEUSD', 'DOGE', 'linear-index-notional-fraction'],
  ]);
  expect(listings.every((l) => l.underlying!.evidence.includes('support.kraken.com') && l.mappingEvidence!.includes('/v3/instruments#'))).toBe(true);
  expect(catalog.historyContext('KRAKEN', 'PF_DOGEUSD')).toMatchObject({ listing: { at: Date.parse('2022-06-20T12:57:30Z') } });
});

it('accepts no XBT/XDG alias, case folding, unit or quote change, and no coin beyond the reviewed five', async () => {
  mockKraken([pf('PF_XDGUSD', 'XDG'), pf('PF_TSLAXUSD', 'TSLAx'), pf('PF_XBTUSDT', 'BTC', { quote: 'USDT' })]);
  const symbols = ['XBT', 'XDG', 'TSLAX', 'ETHFI'];
  const { listings, rejected } = await createOfficialFundingCatalog({ rules: async () => kraken(symbols) }).contracts();
  expect(listings).toEqual([]);
  expect(rejected.map((r) => r.reason)).toEqual(symbols.map(() => 'native-contract-unverified'));
});

it.each([
  ['the record names XBT', pf('PF_XBTUSD', 'XBT')],
  ['the contract is not one coin', pf('PF_XBTUSD', 'BTC', { contractSize: 10 })],
  ['the market is suspended', pf('PF_XBTUSD', 'BTC', { suspended: true })],
  ['it is not a flexible PF_ future', pf('PF_XBTUSD', 'BTC', { type: 'futures_inverse' })],
])('leaves KRAKEN BTC unverified when %s', async (_, record) => {
  nock('https://futures.kraken.com').get('/derivatives/api/v3/instruments').reply(200, { result: 'success', instruments: [record] });
  const { rejected } = await createOfficialFundingCatalog({ rules: async () => kraken(['BTC']) }).contracts();
  expect(rejected).toEqual([{ symbol: 'KRAKEN_FUTURE_BTC_USD', reason: 'native-contract-unverified' }]);
});

it.each([
  ['an API error', (n: nock.Interceptor) => n.reply(200, { result: 'error', error: 'apiLimitExceeded' })],
  ['an HTTP failure', (n: nock.Interceptor) => n.reply(503, 'down')],
])('reports %s as a failed native source, not an unwired or delisted one', async (_, reply) => {
  reply(nock('https://futures.kraken.com').get('/derivatives/api/v3/instruments'));
  const { listings, rejected, failures } = await createOfficialFundingCatalog({ rules: async () => kraken(['BTC']) }).contracts();
  expect(listings).toEqual([]);
  expect(rejected).toEqual([{ symbol: 'KRAKEN_FUTURE_BTC_USD', reason: 'native-source-failed' }]);
  expect(failures?.KRAKEN).toBeDefined();
});

it.each(ASSETS)('pairs Kraken %s with the CEXes and HL as a USD-settled index-basis rate estimate', async (coin) => {
  mockKraken();
  const { listings } = await createOfficialFundingCatalog({ rules: async () => kraken([coin]) }).contracts();
  const result = enumerateFundingCandidates([...nativeFundingListings(coin), ...listings]);
  expect(result.unpaired).toEqual([]);
  expect(result.candidates).toHaveLength(20);
  const pair = (s: string, l: string) => result.candidates.find((c) => c.short.venue === s && c.long.venue === l);
  expect(pair('KRAKEN', 'BINANCE')?.rateEstimate).toEqual({ short: { price: 'index', settlement: 'USD' }, long: { price: 'mark', settlement: 'USDT' } });
  expect(pair('HYPERLIQUID', 'KRAKEN')?.rateEstimate).toEqual({ short: { price: 'oracle', settlement: 'USDC' }, long: { price: 'index', settlement: 'USD' } });
  expect(pair('OKX', 'BYBIT')).not.toHaveProperty('rateEstimate');
});

it('contrasts Kraken hourly current rates with an 8-hour leg and never reads a missing rate as zero', () => {
  const tickers = { tickers: [
    { symbol: 'PF_XBTUSD', tag: 'perpetual', pair: 'XBT:USD', relativeFundingRate: 0.0000125, markPrice: 62453.9, suspended: false },
    { symbol: 'PF_ETHUSD', tag: 'perpetual', pair: 'ETH:USD', markPrice: 1762.5, suspended: false },
  ] };
  const rows = parseKraken(tickers);
  expect(rows.map((r) => [r.contractId, r.rateText, r.intervalHours])).toEqual([['PF_XBTUSD', '0.0000125', 1]]);
  const now = Date.UTC(2026, 10, 19, 0, 30);
  const candidates = [{ id: 'k', underlying: 'BTC', short: { venue: 'KRAKEN', contractId: 'PF_XBTUSD' }, long: { venue: 'BINANCE', contractId: 'BTCUSDT' } },
    { id: 'e', underlying: 'ETH', short: { venue: 'KRAKEN', contractId: 'PF_ETHUSD' }, long: { venue: 'BINANCE', contractId: 'ETHUSDT' } }];
  const current = new Map([
    [legKey(candidates[0]!.short), { rate: rows[0]!.rateText, intervalHours: 1, at: now }],
    [legKey(candidates[0]!.long), { rate: '0.0001', intervalHours: 8, at: now }],
    [legKey(candidates[1]!.long), { rate: '0.0001', intervalHours: 8, at: now }],
  ]);
  const page = rankFundingCandidates({ candidates, history: new FundingHistoryCache(), now, current });
  const row = (id: string) => page.rows.find((r) => r.candidate.id === id)!;
  // (0.0000125 per hour − 0.0001 per 8 h) × 8760 = 0.
  expect(Number(row('k').current!.netAnnualized)).toBe(0);
  expect(row('e').current).toBeNull();
});
