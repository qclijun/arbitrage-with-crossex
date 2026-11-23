/** Server wiring for the entry-spread book samples of every funding coin: OKX, Hyperliquid, Binance,
 * Bybit and Gate over websockets, Kraken, Lighter and Deribit over their REST books (Kraken/Lighter
 * have no usable snapshot channel, and Deribit stays within public rate limits at 5 req/min), all
 * through the background public-market-data route, independently of live execution reads. */
import WebSocket from 'ws';
import { FUNDING_ASSETS } from '../../../core/coins';
import { backgroundBookRequestOptions, fetchVenueBookWithDiagnostics, venueSizeMultiplier, type NormalizedBook } from '../../../core/estimate/books';
import { primaryQuote } from '../../../core/funding/primary-quote';
import { binanceFeed, bybitFeed, gateFeed, hyperliquidFeed, okxFeed } from './feeds';
import { createBookSampler, type BookPoll } from './sampler';
import { openBookSampleStore, type BookSampleStore } from './store';

/** A REST book, or the read's safe failure evidence as the error the sampler logs. */
async function readBook(venue: string, base: string, quote: string): Promise<NormalizedBook> {
  const { book, failure } = await fetchVenueBookWithDiagnostics(venue, base, quote, true);
  if (book) return book;
  throw new Error(failure ? `${failure.category} at ${failure.stage}${failure.httpStatus ? ` (HTTP ${failure.httpStatus})` : ''}` : 'no book');
}

export interface BookSampling { store: BookSampleStore; start(): void; stop(): void }

/** Venues whose books are sampled each minute. ASTER has a funding feed but no
 * sampled book, so a missing entry here means no samples, never a USDT default. */
const SAMPLED_VENUES = ['OKX', 'HYPERLIQUID', 'BINANCE', 'BYBIT', 'GATE', 'KRAKEN', 'LIGHTER', 'DERIBIT'] as const;

/** Quote each venue's book-samples.sqlite rows belong to (one contract per venue/base). */
export const SAMPLED_BOOK_QUOTE: Readonly<Record<string, string>> = Object.fromEntries(
  SAMPLED_VENUES.map((venue) => [venue, primaryQuote(venue)]),
);

const REST_POLL_VENUES = ['KRAKEN', 'LIGHTER', 'DERIBIT'] as const;

/** Minute REST polls for venues without a websocket snapshot channel. */
export function restBookPolls(): BookPoll[] {
  return REST_POLL_VENUES.map((venue) => ({
    venue,
    read: (base: string) => readBook(venue, base, SAMPLED_BOOK_QUOTE[venue]!),
  }));
}

/** Null when the file cannot be opened: the server runs on without a median. */
export function openBookSampling(file: string, log: (message: string) => void): BookSampling | null {
  let store: BookSampleStore;
  try {
    store = openBookSampleStore(file);
  } catch (err) {
    log(`book samples disabled: ${(err as Error).message}`);
    return null;
  }
  const sizeOf = (venue: string, base: string, quote: string) => venueSizeMultiplier(venue, base, quote, true);
  const sampler = createBookSampler({
    feeds: [okxFeed(sizeOf), hyperliquidFeed(), binanceFeed(), bybitFeed(), gateFeed(sizeOf)],
    bases: FUNDING_ASSETS,
    store,
    polls: restBookPolls(),
    connect: (url) => new WebSocket(url, { agent: backgroundBookRequestOptions(url).httpsAgent, handshakeTimeout: 10_000 }),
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
