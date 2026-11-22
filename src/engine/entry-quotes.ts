/** Quantity-matched entry-depth observations; no venue or ledger mutations. */
import { cachedHedgeQuote, forgetHedgeQuote } from './entry-quote-refresh';
import { convertingClipQty, decideBeforeMakerPrices, type DecideCtx } from './decide';
import { openingQuoteQty } from './entry-spread';
import { fx, fxStr } from './fx';
import { observeCall, type ObservationContext } from './observation';
import type { Clock, PairRow, Projection, VenuePort } from './types';

interface EntryQuoteDeps {
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
  /** engine-config.json backgroundEntryQuote (entry-quote-refresh.ts); default off. */
  backgroundEntryQuote?: boolean;
}

export async function readEntryPrices(
  deps: EntryQuoteDeps, pair: PairRow, p: Projection,
  sizing: Pick<DecideCtx, 'refB' | 'maxClip'>, fetchRefA: boolean, fetchEntry: boolean,
): Promise<Pick<DecideCtx, 'refA' | 'entryQuoteA' | 'entryQuoteB' | 'entryQuoteBFailure'> & { entryQuoteQty: string; entryQuoteAgeMs?: number }> {
  // Entry-depth IO must never delay an existing hedge or a risk-reducing cancel.
  const skipEntry = fetchEntry && decideBeforeMakerPrices(pair, p, deps.clock.now(), {
    touchA: null, bestA: null, bookOutageObservedAt: null, refA: '0', ...sizing,
  }) !== null;
  const refA = fetchRefA && !skipEntry
    ? await observeCall(deps.evidence, 'refPrice', { leg: 'A', contract: pair.a.contract },
      () => deps.venue.refPrice(pair.a.contract, pair.autoPricePolicy === 'best', deps.evidence)) : '0';
  const clip = pair.mode === 'CONVERTING' ? convertingClipQty(pair, p, refA, sizing.maxClip) : null;
  const entryQuoteQty = pair.mode === 'CONVERTING' ? (clip === null ? '0' : fxStr(clip)) : openingQuoteQty(pair, p);
  const read = fetchEntry && !skipEntry && fx(entryQuoteQty) > 0n;
  const quote = (leg: 'A' | 'B', fresh?: boolean) => {
    const spec = leg === 'A' ? pair.a : pair.b!;
    return observeCall(deps.evidence, 'takerQuote', { leg, contract: spec.contract },
      () => deps.venue.takerQuote(spec.contract, spec.side, entryQuoteQty, deps.evidence, fresh));
  };
  const entryQuoteA = read && pair.mode === 'CONVERTING' ? await quote('A') : null;
  const quoteFailure = () => deps.venue.entryQuoteFailure?.(pair.b!.contract, pair.b!.side, entryQuoteQty) ?? null;
  if (!deps.backgroundEntryQuote) {
    const entryQuoteB = read ? await quote('B') : null;
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteB, entryQuoteBFailure: entryQuoteB === null && read ? quoteFailure() : null };
  }
  if (!read) {
    forgetHedgeQuote(deps.venue, pair.id);
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteB: null };
  }
  // A timer-fired refresh is observed under the last tick that read the quote.
  const { quote: entryQuoteB, ageMs } = await cachedHedgeQuote(deps.venue, deps.clock, pair, entryQuoteQty, () => quote('B', true));
  return { refA, entryQuoteQty, entryQuoteA, entryQuoteB, entryQuoteAgeMs: ageMs,
    entryQuoteBFailure: entryQuoteB === null ? quoteFailure() : null };
}
