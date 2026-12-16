/** Quantity-matched entry-depth observations; no venue or ledger mutations. */
import { cachedHedgeQuote, forgetHedgeQuote } from './entry-quote-refresh';
import type { Store } from './db';
import { convertingClipQty, decideBeforeMakerPrices, type DecideCtx } from './decide';
import {
  forgetOpeningQuote, isTransientQuoteFailure, pollOpeningQuote, publishedOpeningQuote,
  type HedgeQuote, type OpeningQuote,
} from './opening-entry-quote';
import {
  checkOpeningHedgeGuard,
  clearOpeningHedgeOutage,
  forgetOpeningHedgeGuard,
  hasOpeningHedgeOutageExpired,
  recordHedgeQuoteConsumed,
  recordOpeningHedgeFailure,
} from './opening-hedge-guard';
import { openingQuoteQty } from './entry-spread';
import { fx, fxStr } from './fx';
import { observeCall, type ObservationContext } from './observation';
import { TUNING, type Clock, type PairRow, type Projection, type Tuning, type VenuePort } from './types';

interface EntryQuoteDeps {
  store: Pick<Store, 'getPair'>;
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
  /** engine-config.json backgroundEntryQuote (entry-quote-refresh.ts); default off. */
  backgroundEntryQuote?: boolean;
  wakeOnEntryQuote?: (pairId: string) => void;
  tuning?: Partial<Tuning>;
}

function discardQuotes(venue: VenuePort, pairId: string): void {
  forgetOpeningQuote(venue, pairId);
  forgetHedgeQuote(venue, pairId);
}

export function forgetEntryQuotes(venue: VenuePort, pairId: string): void {
  discardQuotes(venue, pairId);
  forgetOpeningHedgeGuard(venue, pairId);
}

type StrippedOpeningQuote = Omit<OpeningQuote, 'entryQuoteStartedAt' | 'entryQuoteReceiptAt'>;

function stripTiming(quote: OpeningQuote): StrippedOpeningQuote {
  const { entryQuoteStartedAt: _s, entryQuoteReceiptAt: _r, ...rest } = quote;
  return rest as StrippedOpeningQuote;
}

export async function readEntryPrices(
  deps: EntryQuoteDeps, pair: PairRow, p: Projection,
  sizing: Pick<DecideCtx, 'refB' | 'maxClip' | 'cancelAckPending'>, fetchRefA: boolean, fetchEntry: boolean,
): Promise<Pick<DecideCtx, 'refA' | 'entryQuoteA' | 'entryQuoteDeferred'> & StrippedOpeningQuote & { entryQuoteQty: string; entryQuoteSkipped?: boolean }> {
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
  const opening = pair.mode === 'OPENING';
  const m = p.makerOrder;
  const order = opening && m?.state === 'OPEN' && !m.cancelRequested && pair.entryFloorBp != null && !deps.backgroundEntryQuote
    ? {
      venue: deps.venue, pairId: pair.id, clientId: m.clientId, makerPrice: m.price,
      makerSide: pair.a.side, floorBp: pair.entryFloorBp, qty: entryQuoteQty,
    }
    : null;
  const t = deps.tuning ? { ...TUNING, ...deps.tuning } : TUNING;
  // Account for each published transient failure once, even on a hedge-only tick.
  const now = deps.clock.now();
  const published = order && publishedOpeningQuote(deps.venue, pair.id, order.clientId, entryQuoteQty, now);
  if (order && published?.kind === 'failure') {
    recordOpeningHedgeFailure(order, published.startedAt, published.receiptAt, published.failure ?? null, t);
  }
  if (!read) {
    // A hedge tick invalidates the old quantity's quote, not the resting order's outage.
    if (order) discardQuotes(deps.venue, pair.id);
    else forgetEntryQuotes(deps.venue, pair.id);
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteB: null, entryQuoteSkipped: true };
  }
  const isCurrent = (): boolean => {
    try {
      const current = deps.store.getPair(pair.id);
      return current?.mode === pair.mode && current.entryFloorBp != null;
    } catch {
      // A background read has no authority to proceed if it cannot confirm the intent.
      return false;
    }
  };
  const hedgeQuote = async (fresh?: boolean): Promise<HedgeQuote> => {
    const result = deps.backgroundEntryQuote
      ? await cachedHedgeQuote(deps.venue, deps.clock, pair, entryQuoteQty, () => quote('B', true), isCurrent)
      : { quote: await quote('B', fresh), ageMs: undefined, markUsed: undefined };
    return {
      entryQuoteB: result.quote, entryQuoteAgeMs: result.ageMs, markEntryQuoteUsed: result.markUsed,
      entryQuoteBFailure: result.quote === null
        ? deps.venue.entryQuoteFailure?.(pair.b!.contract, pair.b!.side, entryQuoteQty) ?? null : null,
    };
  };
  if (!order) {
    forgetOpeningHedgeGuard(deps.venue, pair.id);
    if (!opening) forgetOpeningQuote(deps.venue, pair.id);
    const hedge = opening
      ? await pollOpeningQuote(
        deps.venue, deps.clock, pair.id, m?.clientId ?? null, entryQuoteQty, hedgeQuote,
        { wake: deps.wakeOnEntryQuote, isCurrent },
      )
      : await hedgeQuote();
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteSkipped: false, ...stripTiming(hedge) };
  }
  // Use the exact receipt validated above. A second poll could expire or
  // replace it between deciding that the outage ended and grading the floor.
  const ready = published?.kind === 'quote' ? published.quote : null;
  const guard = checkOpeningHedgeGuard(order, ready?.entryQuoteReceiptAt ?? now, t);
  if (guard.kind === 'throttled') {
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteB: null, entryQuoteSkipped: true, entryQuoteDeferred: true };
  }
  if (guard.kind === 'retry-backoff') {
    return {
      refA, entryQuoteQty, entryQuoteA, entryQuoteB: null, entryQuoteBFailure: guard.failure,
      entryQuoteSkipped: published?.kind !== 'failure', entryQuoteDeferred: true,
    };
  }
  const expired = (failure: HedgeQuote['entryQuoteBFailure']) => {
    forgetOpeningQuote(deps.venue, pair.id);
    return {
      refA, entryQuoteQty, entryQuoteA, entryQuoteB: null, entryQuoteBFailure: failure,
      entryQuoteSkipped: false, entryQuoteDeferred: false,
    };
  };
  if (guard.kind === 'outage-expired') return expired(guard.failure);
  const hedge = ready ?? await pollOpeningQuote(
    deps.venue, deps.clock, pair.id, order.clientId, entryQuoteQty, () => hedgeQuote(guard.fresh),
    { wake: deps.wakeOnEntryQuote, isCurrent, retainOnExpiry: isTransientQuoteFailure },
  );
  // Only a usable price can end the outage at receipt time. With no price,
  // the deadline keeps running while the writer is suspended.
  const deadlineCheckAt = hedge.entryQuoteB !== null ? hedge.entryQuoteReceiptAt : deps.clock.now();
  const exp = hasOpeningHedgeOutageExpired(deps.venue, pair.id, deadlineCheckAt, t);
  if (exp.expired) return expired(exp.failure);
  if (hedge.entryQuotePending) {
    return { refA, entryQuoteQty, entryQuoteA, entryQuoteSkipped: false, ...stripTiming(hedge) };
  }
  const receiptAt = hedge.entryQuoteReceiptAt;
  const hedgePrice = hedge.entryQuoteB;
  if (hedgePrice !== null) {
    clearOpeningHedgeOutage(deps.venue, pair.id);
    const rawConsume = hedge.consumeEntryQuote;
    return {
      refA, entryQuoteQty, entryQuoteA, entryQuoteSkipped: false, ...stripTiming(hedge),
      consumeEntryQuote: () => {
        rawConsume?.();
        recordHedgeQuoteConsumed(order, receiptAt, hedgePrice);
      },
    };
  }
  hedge.consumeEntryQuote?.();
  const { grace } = recordOpeningHedgeFailure(
    order, hedge.entryQuoteStartedAt, receiptAt,
    hedge.entryQuoteBFailure ?? null, t,
  );
  return {
    refA, entryQuoteQty, entryQuoteA, ...stripTiming(hedge),
    consumeEntryQuote: undefined, entryQuoteSkipped: false, entryQuoteDeferred: grace,
  };
}
