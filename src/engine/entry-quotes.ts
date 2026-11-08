/** Quantity-matched entry-depth observations; no venue or ledger mutations. */
import { convertingClipQty, decideBeforeMakerPrices, type DecideCtx } from './decide';
import { openingQuoteQty } from './entry-spread';
import { fx, fxStr } from './fx';
import { observeCall, type ObservationContext } from './observation';
import type { Clock, PairRow, Projection, VenuePort } from './types';

interface EntryQuoteDeps {
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
}

export async function readEntryPrices(
  deps: EntryQuoteDeps, pair: PairRow, p: Projection,
  sizing: Pick<DecideCtx, 'refB' | 'maxClip'>, fetchRefA: boolean, fetchEntry: boolean,
): Promise<Pick<DecideCtx, 'refA' | 'entryQuoteA' | 'entryQuoteB'> & { entryQuoteQty: string }> {
  // Entry-depth IO must never delay an existing hedge or a risk-reducing cancel.
  const skipEntry = fetchEntry && pair.mode === 'CONVERTING' && decideBeforeMakerPrices(pair, p, deps.clock.now(), {
    touchA: null, bestA: null, bookOutageObservedAt: null, refA: '0', ...sizing,
  }) !== null;
  const refA = fetchRefA && !skipEntry
    ? await observeCall(deps.evidence, 'refPrice', { leg: 'A', contract: pair.a.contract },
      () => deps.venue.refPrice(pair.a.contract, pair.autoPricePolicy === 'best', deps.evidence)) : '0';
  const clip = pair.mode === 'CONVERTING' ? convertingClipQty(pair, p, refA, sizing.maxClip) : null;
  const entryQuoteQty = pair.mode === 'CONVERTING' ? (clip === null ? '0' : fxStr(clip)) : openingQuoteQty(pair, p);
  const read = fetchEntry && !skipEntry && fx(entryQuoteQty) > 0n;
  const quote = (leg: 'A' | 'B') => {
    const spec = leg === 'A' ? pair.a : pair.b!;
    return observeCall(deps.evidence, 'takerQuote', { leg, contract: spec.contract },
      () => deps.venue.takerQuote(spec.contract, spec.side, entryQuoteQty, deps.evidence));
  };
  return {
    refA, entryQuoteQty,
    entryQuoteA: read && pair.mode === 'CONVERTING' ? await quote('A') : null,
    entryQuoteB: read ? await quote('B') : null,
  };
}
