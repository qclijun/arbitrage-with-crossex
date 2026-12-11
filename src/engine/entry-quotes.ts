/** Quantity-matched entry-depth observations; no venue or ledger mutations. */
import { cachedHedgeQuote, forgetHedgeQuote } from './entry-quote-refresh';
import type { Store } from './db';
import { convertingClipQty, decideBeforeMakerPrices, type DecideCtx } from './decide';
import { forgetOpeningQuote, pollOpeningQuote, type HedgeQuote, type OpeningQuote } from './opening-entry-quote';
import { openingQuoteQty } from './entry-spread';
import { fx, fxStr } from './fx';
import { observeCall, type ObservationContext } from './observation';
import type { Clock, PairRow, Projection, VenuePort } from './types';

interface EntryQuoteDeps {
  store: Pick<Store, 'getPair'>;
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
  /** engine-config.json backgroundEntryQuote (entry-quote-refresh.ts); default off. */
  backgroundEntryQuote?: boolean;
  wakeOnEntryQuote?: (pairId: string) => void;
}

export function forgetEntryQuotes(venue: VenuePort, pairId: string): void {
  forgetOpeningQuote(venue, pairId);
  forgetHedgeQuote(venue, pairId);
}

export async function readEntryPrices(
  deps: EntryQuoteDeps, pair: PairRow, p: Projection,
  sizing: Pick<DecideCtx, 'refB' | 'maxClip'>, fetchRefA: boolean, fetchEntry: boolean,
): Promise<Pick<DecideCtx, 'refA' | 'entryQuoteA'> & OpeningQuote & { entryQuoteQty: string; entryQuoteSkipped?: boolean }> {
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
  if (!read) {
    forgetEntryQuotes(deps.venue, pair.id);
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteB: null, entryQuoteSkipped: true };
  }
  const opening = pair.mode === 'OPENING';
  if (!opening) forgetOpeningQuote(deps.venue, pair.id);
  const isCurrent = (): boolean => {
    try {
      const current = deps.store.getPair(pair.id);
      return current?.mode === pair.mode && current.entryFloorBp != null;
    } catch {
      // A background read has no authority to proceed if it cannot confirm the intent.
      return false;
    }
  };
  const hedgeQuote = async (): Promise<HedgeQuote> => {
    const result = deps.backgroundEntryQuote
      ? await cachedHedgeQuote(deps.venue, deps.clock, pair, entryQuoteQty, () => quote('B', true), isCurrent)
      : { quote: await quote('B'), ageMs: undefined, markUsed: undefined };
    return {
      entryQuoteB: result.quote, entryQuoteAgeMs: result.ageMs, markEntryQuoteUsed: result.markUsed,
      entryQuoteBFailure: result.quote === null
        ? deps.venue.entryQuoteFailure?.(pair.b!.contract, pair.b!.side, entryQuoteQty) ?? null : null,
    };
  };
  const hedge = opening
    ? await pollOpeningQuote(
      deps.venue, deps.clock, pair.id, p.makerOrder?.clientId ?? null, entryQuoteQty, hedgeQuote,
      { wake: deps.wakeOnEntryQuote, isCurrent },
    )
    : await hedgeQuote();
  return { refA, entryQuoteQty, entryQuoteA, entryQuoteSkipped: false, ...hedge };
}
