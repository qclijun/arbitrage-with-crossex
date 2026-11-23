export const SUPPORTED_COINS = ['ETH', 'HYPE', 'BTC'] as const;

export const COIN_NOT_SUPPORTED_TEXT = 'This coin is not supported. Pick ETH, HYPE or BTC.';

export type SupportedCoin = (typeof SUPPORTED_COINS)[number];

export function isSupportedCoin(base: string): boolean {
  const upper = base.toUpperCase();
  return SUPPORTED_COINS.some((coin) => coin === upper);
}

/**
 * Assets the funding spreads page collects settled history for, ranks and
 * lists. Every other asset's contracts are left out, so the history refresher
 * stays inside venue rate limits. Funding opens may trade these; the rest of the
 * app (Boros, opening deals) stays on SUPPORTED_COINS; reduce-only closes and
 * alerts accept both. Extend here.
 */
export const FUNDING_ASSETS: readonly string[] = ['ETH', 'BTC', 'SOL', 'XRP', 'DOGE', 'HYPE'];

/** True when `base` is one of the funding assets, whatever its case. */
export function isFundingCoin(base: string): boolean {
  return FUNDING_ASSETS.includes(base.toUpperCase());
}

/** True for every base a funding open may hold: the app's own coins plus the
 * funding assets. Only the single-symbol route uses it — opening a deal still
 * takes SUPPORTED_COINS alone. */
export function isFundingOpenCoin(base: string): boolean {
  return isSupportedCoin(base) || isFundingCoin(base);
}
