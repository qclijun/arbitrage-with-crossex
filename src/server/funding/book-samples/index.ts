/** Server wiring for the entry-spread book samples of every funding coin: OKX, Hyperliquid, Binance,
 * Bybit and Gate over websockets, Kraken and Lighter over their REST books (neither has a snapshot
 * channel, and Lighter's deltas cannot show a gap), all through the same proxy as the REST book reads. */
import WebSocket from 'ws';
import { FUNDING_ASSETS } from '../../../core/coins';
import { bookRequestOptions, fetchVenueBookWithDiagnostics, venueSizeMultiplier, type NormalizedBook } from '../../../core/estimate/books';
import { binanceFeed, bybitFeed, gateFeed, hyperliquidFeed, okxFeed } from './feeds';
import { createBookSampler } from './sampler';
import { openBookSampleStore, type BookSampleStore } from './store';

/** A REST book, or the read's safe failure evidence as the error the sampler logs. */
async function readBook(venue: string, base: string, quote: string): Promise<NormalizedBook> {
  const { book, failure } = await fetchVenueBookWithDiagnostics(venue, base, quote);
  if (book) return book;
  throw new Error(failure ? `${failure.category} at ${failure.stage}${failure.httpStatus ? ` (HTTP ${failure.httpStatus})` : ''}` : 'no book');
}

export interface BookSampling { store: BookSampleStore; start(): void; stop(): void }

/** Quote each venue's book-samples.sqlite rows belong to (one contract per venue/base). */
export const SAMPLED_BOOK_QUOTE: Readonly<Record<string, string>> = {
  OKX: 'USDT', HYPERLIQUID: 'USDC', BINANCE: 'USDT', BYBIT: 'USDT', GATE: 'USDT', KRAKEN: 'USD', LIGHTER: 'USDC',
};

/** Null when the file cannot be opened: the server runs on without a median. */
export function openBookSampling(file: string, log: (message: string) => void): BookSampling | null {
  let store: BookSampleStore;
  try {
    store = openBookSampleStore(file);
  } catch (err) {
    log(`book samples disabled: ${(err as Error).message}`);
    return null;
  }
  const sampler = createBookSampler({
    feeds: [okxFeed(venueSizeMultiplier), hyperliquidFeed(), binanceFeed(), bybitFeed(), gateFeed(venueSizeMultiplier)],
    bases: FUNDING_ASSETS,
    store,
    polls: (['KRAKEN', 'LIGHTER'] as const).map((venue) => ({ venue, read: (base: string) => readBook(venue, base, SAMPLED_BOOK_QUOTE[venue]!) })),
    connect: (url) => new WebSocket(url, { agent: bookRequestOptions().httpsAgent, handshakeTimeout: 10_000 }),
    log,
  });
  return {
    store,
    start: () => sampler.start(),
    stop() {
      sampler.stop();
      store.close();
    },
  };
}
