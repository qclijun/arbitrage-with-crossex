import { performance } from 'node:perf_hooks';
import { type ObservationContext, recordObservation } from './observation';

const PRICE_TTL_MS = 1_000;

interface PriceReceipt {
  startedAt: number;
  receivedAt: number;
  storedMono: number;
  value: string;
}

interface PriceRead {
  startedAt: number;
  promise: Promise<string | null>;
}

/** Per-venue public prices. A retry can exclude reads started before its cooldown
 * ended, including slow reads still in flight. Normal TTL runs from receipt. */
export function createVenuePriceCache() {
  const receipts = new Map<string, PriceReceipt>();
  const inflight = new Map<string, PriceRead>();

  return async function cachedPrice(
    key: string, contract: string, fetch: () => Promise<string | null>, evidence?: ObservationContext,
    options?: { fresh?: boolean; maxRequestAgeMs?: number },
  ): Promise<string | null> {
    const startedAt = Date.now();
    const earliest = startedAt - (options?.maxRequestAgeMs ?? Infinity);
    const hit = receipts.get(key);
    if (!options?.fresh && hit && hit.startedAt >= earliest && startedAt - hit.receivedAt < PRICE_TTL_MS) {
      recordObservation(evidence, 'cache', { contract, cacheKey: key, cacheHit: true, cacheWrittenUtcMs: hit.receivedAt,
        cacheResidenceMs: performance.now() - hit.storedMono, outcome: 'ok' });
      return hit.value;
    }
    const existing = inflight.get(key);
    if (existing && existing.startedAt >= earliest) return existing.promise;

    // A failed refresh must never expose the superseded price again.
    receipts.delete(key);
    const read = { startedAt, promise: fetch() };
    inflight.set(key, read);
    try {
      const value = await read.promise;
      const receivedAt = Date.now();
      // An older response can still serve its original caller, but cannot overwrite a newer read.
      const current = inflight.get(key) === read;
      if (current && value !== null) {
        receipts.set(key, { startedAt, receivedAt, storedMono: performance.now(), value });
      }
      recordObservation(evidence, 'cache', { contract, cacheKey: key, cacheHit: false,
        cacheWrittenUtcMs: current && value !== null ? receivedAt : undefined,
        receivedUtcMs: receivedAt, cacheResidenceMs: 0, outcome: value === null ? 'unknown' : 'ok' });
      return value;
    } finally {
      if (inflight.get(key) === read) inflight.delete(key);
    }
  };
}
