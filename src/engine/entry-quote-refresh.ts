/** Optional prefetch of the hedge leg's entry depth. An OPENING tick polls the result
 * through pollOpeningQuote, including on a cold start or when this cache expires. */
import type { Clock, PairRow, VenuePort } from './types';

/** The venue price memo's 1 s (venueGate PRICE_TTL_MS), aged from the quote's receipt rather than the read's start. */
export const MAX_AGE_MS = 1_000;
// shortcut: re-read 500 ms after receipt so a ≤500 ms book read lands before expiry; retune from live read latency (ticket 02).
const REFRESH_AFTER_MS = MAX_AGE_MS / 2;

/** `read` must bypass the venue memo, or a memo hit would be stamped as just received. */
export type FreshQuoteRead = () => Promise<string | null>;
interface CachedQuote {
  key: string; receipt: { value: string; at: number; used: boolean } | null;
  inflight: Promise<void> | null; timer: ReturnType<typeof setTimeout> | null;
  /** A failed refresh disarms background polling; a tick may still request a retry. */
  backgroundFailed: boolean;
  /** The latest tick's read and its observation context. */
  read: FreshQuoteRead; dropped: boolean;
  isCurrent: () => boolean;
}
const cache = new WeakMap<VenuePort, Map<string, CachedQuote>>();

function refresh(clock: Clock, q: CachedQuote): void {
  if (q.timer) clearTimeout(q.timer);
  q.timer = null;
  q.inflight = q.read()
    .catch(() => null) // unavailable, as the venue reports any read failure; the floor then pauses
    .then(value => {
      if (q.dropped || !q.isCurrent()) return;
      if (value === null) {
        // Do not destroy a usable quote, nor stamp a failure as a fresh receipt.
        q.backgroundFailed = true;
        return;
      }
      const receipt = { value, at: clock.now(), used: false };
      q.receipt = receipt;
      q.backgroundFailed = false;
      // Re-arm only while ticks keep reading: a deal that stopped ticking stops refreshing on its own.
      q.timer = setTimeout(() => {
        q.timer = null;
        if (receipt.used && !q.inflight && q.isCurrent()) refresh(clock, q);
      }, REFRESH_AFTER_MS);
      q.timer.unref?.();
    })
    .finally(() => { q.inflight = null; });
}

export async function cachedHedgeQuote(
  venue: VenuePort, clock: Clock, pair: PairRow, qty: string, read: FreshQuoteRead, isCurrent: () => boolean,
): Promise<{ quote: string | null; ageMs: number; markUsed?: () => void }> {
  const key = `${pair.mode}:${pair.b!.contract}:${pair.b!.side}:${qty}`;
  let byPair = cache.get(venue);
  if (!byPair) cache.set(venue, byPair = new Map());
  let q = byPair.get(pair.id);
  if (!q || q.key !== key) {
    if (q) forgetHedgeQuote(venue, pair.id);
    byPair.set(pair.id, q = { key, receipt: null, inflight: null, timer: null, backgroundFailed: false, read, dropped: false, isCurrent });
  }
  const cached = q;
  cached.read = read;
  cached.isCurrent = isCurrent;
  const age = () => cached.receipt === null ? Infinity : clock.now() - cached.receipt.at;
  // An expired quote always forces a read, even while background polling is disarmed.
  if (!cached.inflight && (age() >= MAX_AGE_MS || (!cached.backgroundFailed && age() >= REFRESH_AFTER_MS))) refresh(clock, cached);
  if (age() >= MAX_AGE_MS) await cached.inflight;
  const receipt = cached.receipt;
  const ageMs = age();
  if (cached.dropped || !receipt || ageMs >= MAX_AGE_MS) return { quote: null, ageMs };
  return {
    quote: receipt.value,
    ageMs,
    markUsed: () => { receipt.used = true; },
  };
}

/** Stop refreshing a deal that no longer needs the quote; a read still in flight lands in a dropped entry. */
export function forgetHedgeQuote(venue: VenuePort, pairId: string): void {
  const q = cache.get(venue)?.get(pairId);
  if (!q) return;
  q.dropped = true;
  if (q.timer) clearTimeout(q.timer);
  cache.get(venue)!.delete(pairId);
}
