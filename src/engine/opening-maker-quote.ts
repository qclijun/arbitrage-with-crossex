import type { Store } from './db';
import { observeCall, type ObservationContext } from './observation';
import { createOpeningQuotePoll } from './opening-quote-poll';
import { TUNING, type Clock, type OrderRow, type PairRow, type Projection, type VenuePort } from './types';

export type OpeningMakerQuote =
  | { bestA: string | null; makerQuotePending?: false; makerQuoteStartedAt: number; consumeMakerQuote: () => void }
  | { bestA: null; makerQuotePending: true; makerQuoteStartedAt: number; consumeMakerQuote?: never };

interface MakerQuoteDeps {
  store: Pick<Store, 'getPair'>;
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
  wakeOnMakerQuote?: (pairId: string) => void;
}

const makerPoll = createOpeningQuotePoll<string | null>();

export const forgetOpeningMakerQuote = makerPoll.forget;

export function makerQuoteKey(pair: PairRow, makerOrder: OrderRow | null): string {
  return [
    pair.pricePolicy,
    pair.a.contract,
    pair.a.side,
    pair.a.tick,
    makerOrder?.clientId ?? '',
    makerOrder?.state ?? '',
  ].join('\0');
}

/** Non-blocking maker best-quote poll during OPENING (`best`, or `touch` with re-peg enabled). */
export async function readOpeningMakerQuote(
  deps: MakerQuoteDeps,
  pair: PairRow,
  proj: Projection,
): Promise<OpeningMakerQuote> {
  const isCurrent = (): boolean => {
    try {
      const current = deps.store.getPair(pair.id);
      return current?.mode === 'OPENING' &&
        current.pricePolicy === pair.pricePolicy &&
        current.limitPrice === pair.limitPrice &&
        current.repegBehindBp === pair.repegBehindBp &&
        (current.pricePolicy === 'best' || (current.pricePolicy === 'touch' && current.repegBehindBp !== null));
    } catch {
      return false;
    }
  };
  const result = await makerPoll.poll(
    deps.venue,
    deps.clock,
    pair.id,
    makerQuoteKey(pair, proj.makerOrder),
    () => observeCall(
      deps.evidence,
      'bestQuote',
      { leg: 'A', contract: pair.a.contract },
      () => deps.venue.bestQuote(pair.a.contract, pair.a.side, pair.a.tick, deps.evidence),
    ),
    { wake: deps.wakeOnMakerQuote, isCurrent },
  );
  if (result.pending) {
    return { bestA: null, makerQuotePending: true, makerQuoteStartedAt: result.startedAt };
  }
  return { bestA: result.value, makerQuoteStartedAt: result.startedAt, consumeMakerQuote: result.consume };
}

/** Grade `'best'` book-outage duration from request start time across non-blocking reads. */
export function gradeMakerBookOutage(
  pair: PairRow,
  makerQuote: OpeningMakerQuote | null,
  now: number,
  ordersHealthy: boolean,
  preserveWhenNotFetched: boolean,
): { nextOutageStart: number; outageObservedAt: number | null } {
  if (!makerQuote) {
    return { nextOutageStart: preserveWhenNotFetched ? pair.bookOutageStartedAt : 0, outageObservedAt: null };
  }
  if (pair.pricePolicy !== 'best') {
    return { nextOutageStart: 0, outageObservedAt: null };
  }
  const carriedStart =
    pair.bookOutageStartedAt > 0 && pair.bookOutageStartedAt >= pair.lastMakerPlacementAt
      ? pair.bookOutageStartedAt
      : 0;
  if (makerQuote.makerQuotePending) {
    const hangingStart = carriedStart > 0 ? carriedStart : makerQuote.makerQuoteStartedAt;
    if (now - hangingStart >= TUNING.BOOK_OUTAGE_CANCEL_MS) {
      return { nextOutageStart: hangingStart, outageObservedAt: ordersHealthy ? now : null };
    }
    return { nextOutageStart: pair.bookOutageStartedAt, outageObservedAt: null };
  }
  if (makerQuote.bestA !== null) {
    return { nextOutageStart: 0, outageObservedAt: null };
  }
  const outageStart = carriedStart > 0 ? carriedStart : makerQuote.makerQuoteStartedAt;
  return { nextOutageStart: outageStart, outageObservedAt: ordersHealthy ? now : null };
}
