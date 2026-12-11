import type { DecideCtx } from './decide-context';
import type { Clock, VenuePort } from './types';
import { MAX_AGE_MS } from './entry-quote-refresh';

export type HedgeQuote = Pick<DecideCtx, 'entryQuoteB' | 'entryQuoteBFailure' | 'entryQuotePending'> & { entryQuoteAgeMs?: number };

interface OpeningRead {
  clientId: string | null;
  qty: string;
  receipt?: { quote: HedgeQuote; at: number } | { error: unknown };
}

const reads = new WeakMap<VenuePort, Map<string, OpeningRead>>();

export function forgetOpeningQuote(venue: VenuePort, pairId: string): void {
  reads.get(venue)?.delete(pairId);
}

/** A tick may consume an immediate venue memo hit. Slow IO publishes only into its own read;
 * subsequent ticks still reconcile orders before consulting it. Each receipt is consumed once. */
export async function pollOpeningQuote(
  venue: VenuePort, clock: Clock, pairId: string, clientId: string | null, qty: string, fetch: () => Promise<HedgeQuote>,
): Promise<HedgeQuote> {
  let pairs = reads.get(venue);
  if (!pairs) reads.set(venue, pairs = new Map());
  let read = pairs.get(pairId);
  if (!read || read.clientId !== clientId || read.qty !== qty) {
    const started: OpeningRead = { clientId, qty };
    pairs.set(pairId, started);
    read = started;
    void fetch().then(
      quote => { started.receipt = { quote, at: clock.now() }; },
      error => { started.receipt = { error }; },
    );
  }
  // Flush immediate adapter/cache results without joining a pending network request.
  if (!read.receipt) await new Promise<void>(resolve => setImmediate(resolve));
  if (!read.receipt) return { entryQuoteB: null, entryQuotePending: true };
  pairs.delete(pairId);
  if ('error' in read.receipt) throw read.receipt.error;
  const { quote, at } = read.receipt;
  const elapsed = clock.now() - at;
  const age = (quote.entryQuoteAgeMs ?? 0) + elapsed;
  // A tick may be delayed by other deals. Discard an expired receipt and allow a fresh read next tick.
  if (quote.entryQuoteB != null && (elapsed < 0 || age >= MAX_AGE_MS)) {
    return { entryQuoteB: null, entryQuotePending: true };
  }
  return quote.entryQuoteAgeMs === undefined ? quote : { ...quote, entryQuoteAgeMs: age };
}
