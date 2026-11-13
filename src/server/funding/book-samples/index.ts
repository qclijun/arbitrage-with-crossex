/** Server wiring for the entry-spread book samples: the OKX, Hyperliquid, Binance, Bybit and Gate feeds
 * of every funding coin, through the same proxy as the REST book reads. */
import WebSocket from 'ws';
import { FUNDING_ASSETS } from '../../../core/coins';
import { bookRequestOptions, venueSizeMultiplier } from '../../../core/estimate/books';
import { binanceFeed, bybitFeed, gateFeed, hyperliquidFeed, okxFeed } from './feeds';
import { createBookSampler } from './sampler';
import { openBookSampleStore, type BookSampleStore } from './store';

export interface BookSampling { store: BookSampleStore; start(): void; stop(): void }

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
