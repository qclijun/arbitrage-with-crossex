import { isTransientHedgeBookFailure } from './opening-hedge-guard';
import { createOpeningQuotePoll, type QuotePollControl, type QuoteReceipt } from './opening-quote-poll';
import type { Clock, EntryQuoteFailure, VenuePort } from './types';

export interface HedgeQuote {
  entryQuoteB: string | null;
  entryQuoteBFailure?: EntryQuoteFailure | null;
  entryQuoteAgeMs?: number;
  entryQuoteStartedAt?: number;
  entryQuoteReceiptAt?: number;
  markEntryQuoteUsed?: () => void;
  consumeEntryQuote?: () => void;
  entryQuotePending?: never;
}

interface PendingOpeningQuote {
  entryQuoteB: null;
  entryQuotePending: true;
  entryQuoteStartedAt: number;
  entryQuoteReceiptAt?: never;
  entryQuoteBFailure?: never;
  entryQuoteAgeMs?: never;
  markEntryQuoteUsed?: never;
  consumeEntryQuote?: never;
}

export type OpeningQuote = HedgeQuote | PendingOpeningQuote;

const entryPoll = createOpeningQuotePoll<HedgeQuote>(q => (q.entryQuoteB !== null ? q.entryQuoteAgeMs ?? 0 : 0));

export const forgetOpeningQuote = entryPoll.forget;

const orderKey = (clientId: string | null) => `${clientId ?? ''}\0`;

export function isTransientQuoteFailure(quote: HedgeQuote): boolean {
  return quote.entryQuoteB === null && isTransientHedgeBookFailure(quote.entryQuoteBFailure);
}

function asHedgeQuote(result: QuoteReceipt<HedgeQuote>) {
  const quote = result.value;
  const aged = quote.entryQuoteAgeMs === undefined
    ? quote
    : { ...quote, entryQuoteAgeMs: quote.entryQuoteAgeMs + result.checkedAt - result.receiptAt };
  return { ...aged, entryQuoteStartedAt: result.startedAt, entryQuoteReceiptAt: result.receiptAt, consumeEntryQuote: result.consume };
}

/** A venue failure belongs to the maker across partial fills. Prices and
 * quantity-specific depth failures require the current size and a fresh receipt. */
export function publishedOpeningQuote(venue: VenuePort, pairId: string, clientId: string, qty: string, now: number) {
  const read = entryPoll.published(venue, pairId, now);
  const prefix = orderKey(clientId);
  if (!read || !read.key.startsWith(prefix)) return null;
  if (isTransientQuoteFailure(read.value)) {
    read.consume();
    return { kind: 'failure' as const, startedAt: read.startedAt, receiptAt: read.receiptAt, failure: read.value.entryQuoteBFailure };
  }
  if (!read.fresh || read.key !== prefix + qty) {
    read.consume();
    return null;
  }
  return { kind: 'quote' as const, quote: asHedgeQuote(read) };
}

/** A tick may consume an immediate venue memo hit. Slow IO publishes only into its own read;
 * subsequent ticks still reconcile orders before consulting it. Each receipt is consumed once. */
export async function pollOpeningQuote(
  venue: VenuePort,
  clock: Clock,
  pairId: string,
  clientId: string | null,
  qty: string,
  fetch: () => Promise<HedgeQuote>,
  control?: QuotePollControl<HedgeQuote>,
): Promise<ReturnType<typeof asHedgeQuote> | PendingOpeningQuote> {
  const result = await entryPoll.poll(venue, clock, pairId, orderKey(clientId) + qty, fetch, control);
  if (result.pending) return { entryQuoteB: null, entryQuotePending: true, entryQuoteStartedAt: result.startedAt };
  return asHedgeQuote(result);
}
