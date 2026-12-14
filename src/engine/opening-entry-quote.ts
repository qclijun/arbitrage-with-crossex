import { createOpeningQuotePoll, type QuotePollControl } from './opening-quote-poll';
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

export type OpeningQuote = HedgeQuote | {
  entryQuoteB: null;
  entryQuotePending: true;
  entryQuoteStartedAt?: number;
  entryQuoteReceiptAt?: never;
  entryQuoteBFailure?: never;
  entryQuoteAgeMs?: never;
  markEntryQuoteUsed?: never;
  consumeEntryQuote?: never;
};

const entryPoll = createOpeningQuotePoll<HedgeQuote>(q => (q.entryQuoteB !== null ? q.entryQuoteAgeMs ?? 0 : 0));

export const forgetOpeningQuote = entryPoll.forget;

/** A tick may consume an immediate venue memo hit. Slow IO publishes only into its own read;
 * subsequent ticks still reconcile orders before consulting it. Each receipt is consumed once. */
export async function pollOpeningQuote(
  venue: VenuePort,
  clock: Clock,
  pairId: string,
  clientId: string | null,
  qty: string,
  fetch: () => Promise<HedgeQuote>,
  control?: QuotePollControl,
): Promise<OpeningQuote> {
  const result = await entryPoll.poll(venue, clock, pairId, `${clientId ?? ''}\0${qty}`, fetch, control);
  if (result.pending) return { entryQuoteB: null, entryQuotePending: true, entryQuoteStartedAt: result.startedAt };
  const quote = result.value;
  const aged = quote.entryQuoteAgeMs === undefined
    ? quote
    : { ...quote, entryQuoteAgeMs: quote.entryQuoteAgeMs + result.checkedAt - result.receiptAt };
  return { ...aged, entryQuoteStartedAt: result.startedAt, entryQuoteReceiptAt: result.receiptAt, consumeEntryQuote: result.consume };
}
