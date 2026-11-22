/**
 * engine-config.json backgroundEntryQuote: the entry floor's hedge-leg depth
 * quote is refreshed off the tick, so a slow public book read never sits
 * between a Maker fill and the order read that discovers it. Read-only IO; the
 * cache is a process-local memo like the venue's, never recovery state — after
 * a restart the first tick reads synchronously.
 */
import type { Clock, PairRow, VenuePort } from './types';

/** The venue price memo's 1 s (venueGate PRICE_TTL_MS), aged from the quote's receipt rather than the read's start. */
const MAX_AGE_MS = 1_000;
// shortcut: re-read 500 ms after receipt so a ≤500 ms book read lands before expiry; retune from live read latency (ticket 02).
const REFRESH_AFTER_MS = MAX_AGE_MS / 2;

/** `read` must bypass the venue memo, or a memo hit would be stamped as just received. */
export type FreshQuoteRead = () => Promise<string | null>;
interface CachedQuote {
  key: string; value: string | null; receivedAt: number | null;
  inflight: Promise<void> | null; timer: ReturnType<typeof setTimeout> | null;
  /** A failed refresh disarms background polling; a tick may still force a synchronous retry. */
  backgroundFailed: boolean;
  /** The latest tick's read (its observation context); a tick read the quote since the last receipt. */
  read: FreshQuoteRead; used: boolean; dropped: boolean;
}
const cache = new WeakMap<VenuePort, Map<string, CachedQuote>>();

function refresh(clock: Clock, q: CachedQuote): void {
  q.inflight = q.read()
    .catch(() => null) // unavailable, as the venue reports any read failure; the floor then pauses
    .then(value => {
      if (value !== null) {
        q.value = value;
        q.receivedAt = clock.now();
        q.backgroundFailed = false;
      } else {
        // Do not destroy a usable quote, nor stamp a failure as a fresh receipt.
        q.backgroundFailed = true;
        if (q.timer) clearTimeout(q.timer);
        q.timer = null;
      }
      q.used = false;
      if (q.dropped || q.backgroundFailed) return;
      // Re-arm only while ticks keep reading: a deal that stopped ticking stops refreshing on its own.
      q.timer = setTimeout(() => { q.timer = null; if (q.used && !q.inflight && !q.backgroundFailed) refresh(clock, q); }, REFRESH_AFTER_MS);
      q.timer.unref?.();
    })
    .finally(() => { q.inflight = null; });
}

export async function cachedHedgeQuote(
  venue: VenuePort, clock: Clock, pair: PairRow, qty: string, read: FreshQuoteRead,
): Promise<{ quote: string | null; ageMs: number }> {
  const key = `${pair.b!.contract}:${pair.b!.side}:${qty}`;
  let byPair = cache.get(venue);
  if (!byPair) cache.set(venue, byPair = new Map());
  let q = byPair.get(pair.id);
  if (!q || q.key !== key) {
    if (q) forgetHedgeQuote(venue, pair.id);
    byPair.set(pair.id, q = { key, value: null, receivedAt: null, inflight: null, timer: null, backgroundFailed: false, read, used: false, dropped: false });
  }
  const cached = q;
  cached.read = read;
  const age = () => cached.receivedAt === null ? Infinity : clock.now() - cached.receivedAt;
  // An expired quote always forces a tick read, even while background polling is disarmed.
  if (!cached.inflight && (age() >= MAX_AGE_MS || (!cached.backgroundFailed && age() >= REFRESH_AFTER_MS))) refresh(clock, cached);
  if (age() >= MAX_AGE_MS) await cached.inflight;
  cached.used = true;
  return { quote: age() >= MAX_AGE_MS ? null : cached.value, ageMs: age() };
}

/** Stop refreshing a deal that no longer needs the quote; a read still in flight lands in a dropped entry. */
export function forgetHedgeQuote(venue: VenuePort, pairId: string): void {
  const q = cache.get(venue)?.get(pairId);
  if (!q) return;
  q.dropped = true;
  if (q.timer) clearTimeout(q.timer);
  cache.get(venue)!.delete(pairId);
}
