import type { Store } from './db';
import { canBestAutoReprice, canTouchAutoRepeg, needsBestMakerQuote } from './decide';
import { observeCall, type ObservationContext } from './observation';
import { createOpeningQuotePoll } from './opening-quote-poll';
import { TUNING, type Clock, type OrderRow, type PairRow, type Projection, type VenuePort } from './types';

export type OpeningMakerQuoteSkipReason = 'cancel-requested' | 'repeg-cooldown' | 'resting-throttled' | 'maker-backoff';

export type OpeningMakerQuote =
  | { bestA: string | null; makerQuotePending?: false; skipped?: never; makerQuoteStartedAt: number; consumeMakerQuote: () => void }
  | { bestA: null; makerQuotePending: true; skipped?: never; makerQuoteStartedAt: number; consumeMakerQuote?: never }
  | { bestA: null; makerQuotePending?: false; skipped: OpeningMakerQuoteSkipReason; makerQuoteStartedAt?: never; consumeMakerQuote?: never };

interface MakerQuoteDeps {
  store: Pick<Store, 'getPair'>;
  venue: VenuePort;
  clock: Clock;
  evidence?: ObservationContext;
  wakeOnMakerQuote?: (pairId: string) => void;
  restingBookCheckMs?: number;
}

interface HealthyRestingCheck {
  key: string;
  checkedAt: number;
}

const makerPoll = createOpeningQuotePoll<string | null>();
const healthyChecks = new WeakMap<VenuePort, Map<string, HealthyRestingCheck>>();

export function forgetOpeningMakerQuote(venue: VenuePort, pairId: string): void {
  makerPoll.forget(venue, pairId);
  healthyChecks.get(venue)?.delete(pairId);
}

function isActiveMakerBookOutage(
  pair: Pick<PairRow, 'pricePolicy' | 'bookOutageStartedAt' | 'lastMakerPlacementAt'>,
): boolean {
  return (
    pair.pricePolicy === 'best' &&
    pair.bookOutageStartedAt > 0 &&
    pair.bookOutageStartedAt >= pair.lastMakerPlacementAt
  );
}

function makerQuoteKey(pair: PairRow, makerOrder: OrderRow | null): string {
  return [
    pair.pricePolicy,
    String(pair.repegBehindBp ?? ''),
    pair.a.contract,
    pair.a.side,
    pair.a.tick,
    makerOrder?.clientId ?? '',
    makerOrder?.state ?? '',
  ].join('\0');
}

/** Non-blocking maker best-quote poll during OPENING (`best`, or `touch` with re-peg enabled).
 * Returns a skipped result when a resting maker is in a non-repriceable window and no book read is needed. */
export async function readOpeningMakerQuote(
  deps: MakerQuoteDeps,
  pair: PairRow,
  proj: Projection,
): Promise<OpeningMakerQuote> {
  const m = proj.makerOrder;
  const resting = m !== null && m.state === 'OPEN';
  const now = deps.clock.now();
  const key = makerQuoteKey(pair, m);
  if (!resting) {
    healthyChecks.get(deps.venue)?.delete(pair.id);
    const budgetsExhausted =
      (pair.pricePolicy === 'best' && pair.postOnlyRejects >= TUNING.MAX_POST_ONLY_REJECTS) ||
      pair.pocRejects >= TUNING.MAX_POC_REJECTS ||
      (pair.entryFloorBp != null && pair.b !== null && pair.entryFloorRepriceCount >= TUNING.MAX_ENTRY_FLOOR_REPRICE_CYCLES);
    if (now < pair.makerNotBefore && !budgetsExhausted) {
      forgetOpeningMakerQuote(deps.venue, pair.id);
      return { bestA: null, skipped: 'maker-backoff' };
    }
  } else if (m.cancelRequested) {
    forgetOpeningMakerQuote(deps.venue, pair.id);
    return { bestA: null, skipped: 'cancel-requested' };
  } else if (pair.pricePolicy === 'touch') {
    if (!canTouchAutoRepeg(pair, m, now)) {
      forgetOpeningMakerQuote(deps.venue, pair.id);
      return { bestA: null, skipped: 'repeg-cooldown' };
    }
  } else if (isActiveMakerBookOutage(pair) || canBestAutoReprice(pair, now)) {
    healthyChecks.get(deps.venue)?.delete(pair.id);
  } else {
    const intervalMs = deps.restingBookCheckMs ?? TUNING.RESTING_BOOK_CHECK_MS;
    const last = healthyChecks.get(deps.venue)?.get(pair.id);
    if (last && last.key === key && now >= last.checkedAt && now - last.checkedAt < intervalMs) {
      return { bestA: null, skipped: 'resting-throttled' };
    }
    healthyChecks.get(deps.venue)?.delete(pair.id);
  }
  const isCurrent = (): boolean => {
    try {
      const current = deps.store.getPair(pair.id);
      return current?.mode === 'OPENING' &&
        current.pricePolicy === pair.pricePolicy &&
        current.repegBehindBp === pair.repegBehindBp &&
        needsBestMakerQuote(current);
    } catch {
      return false;
    }
  };
  const result = await makerPoll.poll(
    deps.venue,
    deps.clock,
    pair.id,
    key,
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
  return {
    bestA: result.value,
    makerQuoteStartedAt: result.startedAt,
    consumeMakerQuote: () => {
      result.consume();
      if (pair.pricePolicy === 'best') {
        if (!resting || result.value === null) {
          healthyChecks.get(deps.venue)?.delete(pair.id);
        } else {
          let pairChecks = healthyChecks.get(deps.venue);
          if (!pairChecks) healthyChecks.set(deps.venue, pairChecks = new Map());
          pairChecks.set(pair.id, { key, checkedAt: result.receiptAt });
        }
      }
    },
  };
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
  if (makerQuote.skipped) {
    return { nextOutageStart: pair.bookOutageStartedAt, outageObservedAt: null };
  }
  if (pair.pricePolicy !== 'best') {
    return { nextOutageStart: 0, outageObservedAt: null };
  }
  const carriedStart = isActiveMakerBookOutage(pair) ? pair.bookOutageStartedAt : 0;
  if (!makerQuote.makerQuotePending && makerQuote.bestA !== null) {
    return { nextOutageStart: 0, outageObservedAt: null };
  }
  const outageStart = carriedStart > 0 ? carriedStart : makerQuote.makerQuoteStartedAt;
  if (makerQuote.makerQuotePending && now - outageStart < TUNING.BOOK_OUTAGE_CANCEL_MS) {
    return { nextOutageStart: carriedStart, outageObservedAt: null };
  }
  return { nextOutageStart: outageStart, outageObservedAt: ordersHealthy ? now : null };
}
