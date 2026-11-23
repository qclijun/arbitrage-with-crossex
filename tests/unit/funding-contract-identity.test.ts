import { expect, it } from 'vitest';
import { mapFundingContracts, parseRuleSymbols, type NativeFundingContract } from '../../src/core/funding/contract-identity';

const rule = (symbol: string, exchangeType = symbol.split('_')[0]) =>
  ({ symbol, exchangeType, businessType: 'FUTURE', state: 'live', delistTime: '0' });
const btc: NativeFundingContract = { venue: 'BINANCE', contractId: 'BTCUSDT', base: 'BTC', quote: 'USDT',
  linear: true, live: true, listing: { at: 1_600_000_000_000, evidence: 'official onboardDate' }, evidence: 'official instrument fixture' };

it('binds an exact live CrossEx rule to a corroborated native contract and evidenced economic identity', () => {
  const result = mapFundingContracts([rule('BINANCE_FUTURE_BTC_USDT')], [btc]);
  expect(result.rejected).toEqual([]);
  expect(result.listings).toMatchObject([{ symbol: 'BINANCE_FUTURE_BTC_USDT', venue: 'BINANCE', contractId: 'BTCUSDT',
    underlying: { id: 'BTC', evidence: expect.stringContaining('https://') },
    rateBasis: { id: 'linear-mark-notional-fraction', evidence: expect.stringContaining('https://') } }]);
});

it('keeps an unreviewed ticker observable but never treats an alias as economic proof', () => {
  const native = { ...btc, base: '1000PEPE', contractId: '1000PEPEUSDT' };
  const result = mapFundingContracts([rule('BINANCE_FUTURE_1000PEPE_USDT')], [native]);
  expect(result.listings).toMatchObject([{ contractId: '1000PEPEUSDT', mappingEvidence: expect.stringContaining('official instrument fixture'), underlying: null, rateBasis: { id: 'linear-mark-notional-fraction' } }]);
});

it.each([
  ['venue conflict', [rule('BINANCE_FUTURE_BTC_USDT', 'OKX')], [btc]],
  ['wrong native id', [rule('BINANCE_FUTURE_BTC_USDT')], [{ ...btc, contractId: 'BTCUSDC' }]],
  ['inverse', [rule('BINANCE_FUTURE_BTC_USDT')], [{ ...btc, linear: false }]],
  ['duplicate native identity', [rule('BINANCE_FUTURE_BTC_USDT')], [btc, btc]],
  ['duplicate CrossEx symbol', [rule('BINANCE_FUTURE_BTC_USDT'), rule('BINANCE_FUTURE_BTC_USDT')], [btc]],
  ['alias', [rule('BINANCE_FUTURE_XBT_USDT')], [btc]],
] as const)('refuses %s instead of choosing an arbitrary leg', (_name, rules, native) => {
  const result = mapFundingContracts([...rules], [...native]);
  expect(result.listings).toEqual([]);
  expect(result.rejected.length).toBeGreaterThan(0);
});

it('proves native HL BTC identity while retaining its distinct oracle funding basis', () => {
  const native = [{ ...btc, venue: 'OKX', contractId: 'BTC-USDT-SWAP' },
    { ...btc, venue: 'HYPERLIQUID', contractId: 'BTC', quote: 'USDC' }];
  const result = mapFundingContracts([rule('OKX_FUTURE_BTC_USDT'), rule('HYPERLIQUID_FUTURE_BTC_USDC')], native);
  expect(result.listings.map((l) => l.underlying?.id)).toEqual(['BTC', 'BTC']);
  expect(result.listings.map((l) => l.rateBasis?.id)).toEqual(['linear-mark-notional-fraction', 'linear-oracle-notional-fraction']);
});

it('uses Aster\'s documented mark-price position-notional basis for an exact reviewed BTC product', () => {
  const result = mapFundingContracts([rule('ASTER_FUTURE_BTC_USDT')], [{ ...btc, venue: 'ASTER' }]);
  expect(result.listings[0]?.rateBasis).toMatchObject({ id: 'linear-mark-notional-fraction', evidence: expect.stringContaining('funding-rate') });
});


it('does not upgrade a familiar ticker to economic proof without a reviewed exact-product entry', () => {
  const result = mapFundingContracts([rule('BINANCE_FUTURE_LINK_USDT'), rule('ASTER_FUTURE_LINK_USDT')],
    [{ ...btc, base: 'LINK', contractId: 'LINKUSDT' }, { ...btc, venue: 'ASTER', base: 'LINK', contractId: 'LINKUSDT' }]);
  expect(result.listings.map((l) => l.underlying)).toEqual([null, null]);
});

it.each(['XBT', 'WBTC', 'kBTC', 'xyz:BTC', 'LINK'])('keeps the unreviewed HL %s product out of native BTC/ETH identity', (asset) => {
  const native = { ...btc, venue: 'HYPERLIQUID', contractId: asset, base: asset, quote: 'USDC' };
  const result = mapFundingContracts([rule(`HYPERLIQUID_FUTURE_${asset}_USDC`)], [native]);
  expect(result.listings.every((l) => l.underlying === null)).toBe(true);
  expect(result.rejected.length + result.listings.length).toBe(1);
});

it('rejects HL BTC with a non-native settlement unit rather than reusing a ticker proof', () => {
  const result = mapFundingContracts([rule('HYPERLIQUID_FUTURE_BTC_USDT')],
    [{ ...btc, venue: 'HYPERLIQUID', contractId: 'BTC' }]);
  expect(result.listings).toEqual([]);
  expect(result.rejected[0]?.reason).toBe('native-contract-unverified');
});


it.each(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'])('proves exact reviewed %s contracts without merging funding notional bases', (asset) => {
  const products = [
    ['BINANCE', `${asset}USDT`, 'USDT', 'linear-mark-notional-fraction'],
    ['ASTER', `${asset}USDT`, 'USDT', 'linear-mark-notional-fraction'],
    ['BYBIT', `${asset}USDT`, 'USDT', 'linear-mark-notional-fraction'],
    ['OKX', `${asset}-USDT-SWAP`, 'USDT', 'linear-mark-notional-fraction'],
    ['GATE', `${asset}_USDT`, 'USDT', 'linear-mark-notional-fraction'],
    ['HYPERLIQUID', asset, 'USDC', 'linear-oracle-notional-fraction'],
    ['LIGHTER', asset, 'USDC', 'linear-index-notional-fraction'],
  ];
  for (const [venue, contractId, quote, basis] of products) {
    const result = mapFundingContracts([rule(`${venue}_FUTURE_${asset}_${quote}`)],
      [{ ...btc, venue: venue!, base: asset, contractId: contractId!, quote: quote! }]);
    expect(result.rejected).toEqual([]);
    expect(result.listings).toMatchObject([{ underlying: { id: asset }, rateBasis: { id: basis } }]);
  }
});

it('reads the snake_case rows the raw /crossex/rule/symbols endpoint returns', () => {
  // Shape copied from a live response (2026-11-23), trimmed.
  const live = [{ symbol: 'GATE_FUTURE_BTC_USDT', exchange_type: 'GATE', business_type: 'FUTURE', state: 'live',
    min_size: '1', delist_time: '0', support_cross: 'true' }];
  expect(parseRuleSymbols(live)).toEqual([
    { symbol: 'GATE_FUTURE_BTC_USDT', exchangeType: 'GATE', businessType: 'FUTURE', state: 'live', delistTime: '0' }]);
  expect(() => parseRuleSymbols({ label: 'error' })).toThrow();
});
