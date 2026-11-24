import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FUNDING_FEEDS, parseDeribit } from '../../src/core/funding/feeds';
import { createFundingMarket } from '../../src/core/funding/market';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { enumerateFundingCandidates } from '../../src/core/funding/ranking';
import { nativeFundingListings } from '../helpers/funding-hyperliquid-fixture';

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });
const host = 'https://www.deribit.com';
const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'] as const;
const rule = (symbol: string) => ({ symbol, exchangeType: symbol.split('_')[0]!, businessType: 'FUTURE', state: 'live', delistTime: '0' });

// Trimmed from GET /api/v2/public/get_instruments?currency=USDC&kind=future (2026-11-19).
const instrument = (base: string, extra: Record<string, unknown> = {}) => ({ instrument_name: `${base}_USDC-PERPETUAL`,
  base_currency: base, quote_currency: 'USDC', settlement_currency: 'USDC', counter_currency: 'USDC', kind: 'future',
  settlement_period: 'perpetual', instrument_type: 'linear', future_type: 'linear', price_index: `${base.toLowerCase()}_usdc`,
  contract_size: 0.0001, is_active: true, state: 'open', creation_timestamp: 1_646_824_342_000, ...extra });
function mockInstruments() {
  nock(host).get('/api/v2/public/get_instruments').query({ currency: 'USDC', kind: 'future' }).reply(200, { jsonrpc: '2.0', result: [
    ...COINS.map((c) => instrument(c)), instrument('ADA'),
    instrument('LTC', { is_active: false, state: 'closed' }),
    { ...instrument('BTC'), instrument_name: 'BTC_USDC-27NOV26', settlement_period: 'month' },
    instrument('AVAX', { settlement_currency: 'USDT' }),
  ] });
}
// Trimmed from GET /api/v2/public/get_book_summary_by_currency?currency=USDC&kind=future (2026-11-25):
// ETH/SOL/XRP sit in the ±0.025% damper; dated futures and other perps share the response.
const RATES: Record<string, unknown> = { BTC: 2.35e-6, ETH: 0.0, SOL: 0.0, XRP: 0.0, DOGE: -7e-6, HYPE: 1e-6 };
const SUMMARY = '/api/v2/public/get_book_summary_by_currency';
function mockTickers(rates: Record<string, unknown> = RATES) {
  nock(host).get(SUMMARY).query({ currency: 'USDC', kind: 'future' }).reply(200, { jsonrpc: '2.0', result: [
    ...COINS.map((c) => ({ instrument_name: `${c}_USDC-PERPETUAL`, mark_price: 62469.12, funding_8h: 3.61e-6,
      ...(rates[c] === undefined ? {} : { current_funding: rates[c] }) })),
    { instrument_name: 'BTC_USDC-27NOV26', mark_price: 62500 },
    { instrument_name: 'ADA_USDC-PERPETUAL', mark_price: 0.4, current_funding: 1e-5 },
  ] });
}

it('maps exactly the open USDC linear perpetuals, with reviewed identity for the six assets only', async () => {
  mockInstruments();
  const symbols = [...COINS.map((c) => `DERIBIT_FUTURE_${c}_USDC`), 'DERIBIT_FUTURE_ADA_USDC', 'DERIBIT_FUTURE_LTC_USDC', 'DERIBIT_FUTURE_AVAX_USDC'];
  const catalog = createOfficialFundingCatalog({ rules: async () => symbols.map(rule) });
  const result = await catalog.contracts();
  expect(result.listings.map((l) => [l.contractId, l.underlying?.id ?? null, l.rateBasis?.id])).toEqual([
    ...COINS.map((c) => [`${c}_USDC-PERPETUAL`, c, 'linear-index-notional-fraction']),
    ['ADA_USDC-PERPETUAL', null, 'linear-index-notional-fraction'],
  ]);
  // A closed book and a non-USDC settlement are never corroborated.
  expect(result.rejected).toEqual([{ symbol: 'DERIBIT_FUTURE_LTC_USDC', reason: 'native-contract-unverified' },
    { symbol: 'DERIBIT_FUTURE_AVAX_USDC', reason: 'native-contract-unverified' }]);
  expect(catalog.historyContext('DERIBIT', 'BTC_USDC-PERPETUAL')).toMatchObject({ listing: { at: 1_646_824_342_000 } });
  // Unreviewed products stay out of pairs rather than borrowing a ticker match.
  const { unpaired } = enumerateFundingCandidates(result.listings);
  expect(unpaired).toContainEqual({ venue: 'DERIBIT', contractId: 'ADA_USDC-PERPETUAL', reason: 'underlying-unverified' });
});

it('reports a Deribit API error as a failed native source rather than an unwired one', async () => {
  nock(host).get('/api/v2/public/get_instruments').query(true)
    .reply(200, { jsonrpc: '2.0', error: { code: 10028, message: 'too_many_requests' } });
  const catalog = createOfficialFundingCatalog({ rules: async () => [rule('DERIBIT_FUTURE_BTC_USDC')] });
  expect((await catalog.contracts()).rejected).toEqual([{ symbol: 'DERIBIT_FUTURE_BTC_USDC', reason: 'native-source-failed' }]);
});

it('reads one hour of continuous funding as an exact eighth of the 8 h rate, keeping a damped zero as zero', async () => {
  mockTickers();
  const rates = await FUNDING_FEEDS.DERIBIT!();
  expect(rates.map((r) => [r.contractId, r.rateText, r.intervalHours, r.nextFundingTime]).sort()).toEqual([
    ['BTC_USDC-PERPETUAL', '0.00000029375', 1, null], ['DOGE_USDC-PERPETUAL', '-0.000000875', 1, null],
    ['ETH_USDC-PERPETUAL', '0', 1, null], ['HYPE_USDC-PERPETUAL', '0.000000125', 1, null], ['SOL_USDC-PERPETUAL', '0', 1, null],
    ['XRP_USDC-PERPETUAL', '0', 1, null],
  ]);
  expect(parseDeribit({ result: [{ instrument_name: 'ETH_USDC-PERPETUAL', current_funding: 8e-7 }] })[0]?.rateText).toBe('0.0000001');
});

it.each([['missing', undefined], ['null', null], ['non-numeric', 'n/a']])('fails the venue on a %s rate instead of reading it as zero', async (_, value) => {
  mockTickers({ ...RATES, SOL: value });
  await expect(FUNDING_FEEDS.DERIBIT!()).rejects.toMatchObject({ details: {
    endpoint: `${host}${SUMMARY}`, code: 'INVALID_RESPONSE' } });
  nock.cleanAll();
  mockTickers({ ...RATES, SOL: value });
  const market = createFundingMarket({ feeds: FUNDING_FEEDS, contracts: async () => [{ venue: 'DERIBIT', contractId: 'SOL_USDC-PERPETUAL',
    symbol: 'DERIBIT_FUTURE_SOL_USDC', underlying: { id: 'SOL', evidence: 'proof' }, rateBasis: { id: 'linear-index-notional-fraction', evidence: 'proof' } }] });
  await market.runOnce();
  expect(market.view().current.size).toBe(0);
  expect(market.view().feeds[0]).toMatchObject({ venue: 'DERIBIT', ok: false, count: 0, lastFailure: { code: 'INVALID_RESPONSE' } });
});

it.each(COINS)('pairs Deribit %s with every CEX and HL as an index-basis estimate', async (coin) => {
  mockInstruments();
  const catalog = createOfficialFundingCatalog({ rules: async () => [rule(`DERIBIT_FUTURE_${coin}_USDC`)] });
  const result = enumerateFundingCandidates([...nativeFundingListings(coin), ...(await catalog.contracts()).listings]);
  expect(result.unpaired).toEqual([]);
  const pair = (s: string, l: string) => result.candidates.find((c) => c.short.venue === s && c.long.venue === l);
  for (const venue of ['BINANCE', 'BYBIT', 'OKX']) {
    expect(pair('DERIBIT', venue)?.rateEstimate).toEqual({ short: { price: 'index', settlement: 'USDC' }, long: { price: 'mark', settlement: 'USDT' } });
  }
  expect(pair('HYPERLIQUID', 'DERIBIT')?.rateEstimate).toEqual({ short: { price: 'oracle', settlement: 'USDC' }, long: { price: 'index', settlement: 'USDC' } });
});
