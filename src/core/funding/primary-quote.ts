/**
 * The quote each venue's book is read at when no CrossEx symbol names one — the
 * same contract book sampling records. FUNDING_QUOTES is the tradable set (BINANCE
 * prices two quotes); this picks the one default and is never derived from its
 * first entry, so a venue's feed quotes cannot silently re-point its book.
 */
export const PRIMARY_QUOTE: Readonly<Record<string, string>> = {
  BINANCE: 'USDT', ASTER: 'USDT', OKX: 'USDT', BYBIT: 'USDT', GATE: 'USDT',
  HYPERLIQUID: 'USDC', LIGHTER: 'USDC', KRAKEN: 'USD', DERIBIT: 'USDC',
};

/** A venue outside the table is read at USDT (its CrossEx quote label). */
export const FALLBACK_QUOTE = 'USDT';

export function primaryQuote(venue: string): string {
  return Object.hasOwn(PRIMARY_QUOTE, venue) ? PRIMARY_QUOTE[venue]! : FALLBACK_QUOTE;
}
