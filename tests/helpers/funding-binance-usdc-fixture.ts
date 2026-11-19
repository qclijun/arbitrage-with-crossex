import { nativeFundingId } from '../../src/core/funding/contract-evidence';
import { mapFundingContracts } from '../../src/core/funding/contract-identity';

export const BINANCE_HOST = 'https://fapi.binance.com';
export const BINANCE_USDC_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'] as const;

export const binanceRule = (symbol: string) => ({
  symbol, exchangeType: 'BINANCE', businessType: 'FUTURE', state: 'live', delistTime: '0',
});

export const binanceExRow = (base: string, quote: string, extra: Record<string, unknown> = {}) => ({
  symbol: `${base}${quote}`, baseAsset: base, quoteAsset: quote, marginAsset: quote,
  contractType: 'PERPETUAL', status: 'TRADING', underlyingType: 'COIN', onboardDate: 1_704_285_000_000, ...extra,
});

export const binancePremiumRow = (symbol: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  symbol,
  lastFundingRate: '0.0001',
  markPrice: '100',
  nextFundingTime: 2_000_000,
  ...extra,
});

export function allVenueListings(coin: typeof BINANCE_USDC_COINS[number]) {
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
}
