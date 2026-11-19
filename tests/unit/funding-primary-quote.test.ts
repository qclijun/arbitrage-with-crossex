import { describe, expect, it } from 'vitest';
import { FUNDING_QUOTES } from '../../src/core/funding/feeds';
import { FALLBACK_QUOTE, PRIMARY_QUOTE, primaryQuote } from '../../src/core/funding/primary-quote';

describe('venue primary quote', () => {
  it('names the one contract each venue prices', () => {
    expect(PRIMARY_QUOTE).toEqual({
      BINANCE: 'USDT', ASTER: 'USDT', OKX: 'USDT', BYBIT: 'USDT', GATE: 'USDT',
      HYPERLIQUID: 'USDC', LIGHTER: 'USDC', KRAKEN: 'USD', DERIBIT: 'USDC',
    });
  });

  it('reads a venue outside the table at USDT', () => {
    expect(FALLBACK_QUOTE).toBe('USDT');
    expect(primaryQuote('SOMEWHERE_NEW')).toBe('USDT');
    // A prototype key is not a venue: it must read as the default, not a function.
    expect(primaryQuote('constructor')).toBe('USDT');
  });

  it('prices every venue it has a funding feed for at a quote that feed prices', () => {
    for (const [venue, quotes] of Object.entries(FUNDING_QUOTES)) {
      expect(PRIMARY_QUOTE[venue], `${venue} has no primary quote`).toBeDefined();
      expect(quotes).toContain(primaryQuote(venue));
    }
  });
});
