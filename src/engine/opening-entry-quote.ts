import type { Clock, EntryQuoteFailure, VenuePort } from './types';
import { MAX_AGE_MS } from './entry-quote-refresh';

export interface HedgeQuote {
  entryQuoteB: string | null;
  entryQuoteBFailure?: EntryQuoteFailure | null;
  entryQuoteAgeMs?: number;
  markEntryQuoteUsed?: () => void;
  entryQuotePending?: never;
}

export type OpeningQuote = HedgeQuote | {
  entryQuoteB: null;
  entryQuotePending: true;
  entryQuoteBFailure?: never;
  entryQuoteAgeMs?: never;
  markEntryQuoteUsed?: never;
};

type OpeningResult = { quote: HedgeQuote } | { error: unknown };
type OpeningReceipt = OpeningResult & { at: number };

interface OpeningRead {
  clientId: string | null;
  qty: string;
  waiting: boolean;
  receipt?: OpeningReceipt;
}

const reads = new WeakMap<VenuePort, Map<string, OpeningRead>>();

export function forgetOpeningQuote(venue: VenuePort, pairId: string): void {
  reads.get(venue)?.delete(pairId);
}

function expired(receipt: OpeningReceipt, now: number): boolean {
  const elapsed = now - receipt.at;
  const priorAge = 'quote' in receipt && receipt.quote.entryQuoteB !== null ? receipt.quote.entryQuoteAgeMs ?? 0 : 0;
  return elapsed < 0 || priorAge + elapsed >= MAX_AGE_MS;
}

/** A tick may consume an immediate venue memo hit. Slow IO publishes only into its own read;
 * subsequent ticks still reconcile orders before consulting it. Each receipt is consumed once. */
export async function pollOpeningQuote(
  venue: VenuePort, clock: Clock, pairId: string, clientId: string | null, qty: string, fetch: () => Promise<HedgeQuote>,
  control?: { wake?: (pairId: string) => void; isCurrent: () => boolean },
): Promise<OpeningQuote> {
  let pairs = reads.get(venue);
  if (!pairs) reads.set(venue, pairs = new Map());
  let read = pairs.get(pairId);
  if (!read || read.clientId !== clientId || read.qty !== qty || (read.receipt && expired(read.receipt, clock.now()))) {
    const started: OpeningRead = { clientId, qty, waiting: false };
    pairs.set(pairId, started);
    read = started;
    const publish = (result: OpeningResult): void => {
      if (pairs.get(pairId) !== started) return;
      if (started.waiting && control && !control.isCurrent()) {
        pairs.delete(pairId);
        return;
      }
      started.receipt = { ...result, at: clock.now() };
      if (started.waiting) control?.wake?.(pairId);
    };
    void fetch().then(
      quote => publish({ quote }),
      error => publish({ error }),
    );
  }
  // Flush immediate adapter/cache results without joining a pending network request.
  if (!read.receipt) await new Promise<void>(resolve => setImmediate(resolve));
  const receipt = read.receipt;
  if (!receipt) {
    read.waiting = true;
    return { entryQuoteB: null, entryQuotePending: true };
  }
  pairs.delete(pairId);
  const now = clock.now();
  if (expired(receipt, now)) {
    control?.wake?.(pairId);
    return { entryQuoteB: null, entryQuotePending: true };
  }
  if ('error' in receipt) throw receipt.error;
  const { quote } = receipt;
  return quote.entryQuoteAgeMs === undefined ? quote : { ...quote, entryQuoteAgeMs: quote.entryQuoteAgeMs + now - receipt.at };
}
