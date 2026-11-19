/** Cross-basis funding pairs: rates compare as fractions; cash is valued with stablecoins at par. */
import type { LiveFundingContract } from './ranking';
import { nativeFundingId } from './contract-evidence';
import { FUNDING_ASSETS } from '../coins';
import type { FxRate } from './scenario';

export interface FundingRateEstimate {
  short: { price: 'oracle' | 'index' | 'mark'; settlement: 'USDC' | 'USDT' | 'USD' };
  long: { price: 'oracle' | 'index' | 'mark'; settlement: 'USDC' | 'USDT' | 'USD' };
}

/**
 * Only explicitly reviewed cross-venue pairs: different price bases (HL/Lighter/Deribit,
 * SOL/XRP/DOGE reviewed 2026-11-09, .scratch/funding-hyperliquid-pairs/evidence/), or
 * different settlement currencies (Kraken PF_ USD, Binance USDC). Same-venue contracts never pair.
 */
export function fundingRateEstimate(short: LiveFundingContract, long: LiveFundingContract): FundingRateEstimate | null {
  const coin = short.underlying?.id;
  if (!coin || !FUNDING_ASSETS.includes(coin) || long.underlying?.id !== coin || short.venue === long.venue) return null;
  type LegBasis = FundingRateEstimate['short'] & { crossPrice: boolean };
  const basis = (leg: LiveFundingContract): LegBasis | null => {
    if (leg.venue === 'HYPERLIQUID' && leg.contractId === coin && leg.rateBasis?.id === 'linear-oracle-notional-fraction') {
      return { price: 'oracle', settlement: 'USDC', crossPrice: true };
    }
    if (leg.venue === 'LIGHTER' && leg.contractId === coin && leg.rateBasis?.id === 'linear-index-notional-fraction') {
      return { price: 'index', settlement: 'USDC', crossPrice: true };
    }
    if (leg.venue === 'KRAKEN' && leg.contractId === nativeFundingId('KRAKEN', coin, 'USD')
      && leg.rateBasis?.id === 'linear-index-notional-fraction') return { price: 'index', settlement: 'USD', crossPrice: true };
    if (leg.venue === 'DERIBIT' && leg.contractId === nativeFundingId('DERIBIT', coin, 'USDC')
      && leg.rateBasis?.id === 'linear-index-notional-fraction') return { price: 'index', settlement: 'USDC', crossPrice: true };
    if (leg.venue === 'BINANCE' && leg.contractId === nativeFundingId('BINANCE', coin, 'USDC')
      && leg.rateBasis?.id === 'linear-mark-notional-fraction') return { price: 'mark', settlement: 'USDC', crossPrice: true };
    if (['BINANCE', 'BYBIT', 'OKX', 'GATE'].includes(leg.venue) && leg.contractId === nativeFundingId(leg.venue, coin, 'USDT')
      && leg.rateBasis?.id === 'linear-mark-notional-fraction') return { price: 'mark', settlement: 'USDT', crossPrice: true };
    if (leg.venue === 'ASTER' && leg.contractId === nativeFundingId('ASTER', coin, 'USDT')
      && leg.rateBasis?.id === 'linear-mark-notional-fraction') return { price: 'mark', settlement: 'USDT', crossPrice: false };
    return null;
  };
  const a = basis(short);
  const b = basis(long);
  if (!a || !b || (a.price === b.price && a.settlement === b.settlement)) return null;
  if (a.price !== b.price && (!a.crossPrice || !b.crossPrice)) return null;
  return { short: { price: a.price, settlement: a.settlement }, long: { price: b.price, settlement: b.settlement } };
}

/** Stablecoin quotes valued at par, as the Opportunities page does: 1 USDC = 1 USDT = 1 USD. */
const PAR_STABLES = new Set(['USDT', 'USDC', 'USD']);

/** Parity rates from each leg quote into `currency`; [] when no conversion is
 * needed, null when a quote is not a par stablecoin (its rate is unknown). */
export function stableParityRates(quotes: string[], currency: string, at: number): FxRate[] | null {
  const foreign = [...new Set(quotes.map((q) => q.toUpperCase()))].filter((q) => q !== currency);
  if (!foreign.length) return [];
  if (!PAR_STABLES.has(currency) || !foreign.every((q) => PAR_STABLES.has(q))) return null;
  const source = 'parity: 1 USDC = 1 USDT = 1 USD';
  return foreign.flatMap((q) => [
    { from: q, to: currency, rate: '1', source, at, basis: 'assumed' as const },
    { from: currency, to: q, rate: '1', source, at, basis: 'assumed' as const },
  ]);
}
