import { forgetOpeningQuote, publishedOpeningQuote } from './opening-entry-quote';
import type { EntryQuoteFailure, Tuning, VenuePort } from './types';

interface RestingOrder {
  venue: VenuePort;
  pairId: string;
  clientId: string;
  makerPrice: string | null;
  qty: string;
}

interface HedgeGuardState {
  clientId: string;
  key: string;
  healthyCheckedAt: number | null;
  failCount: number;
  outageStartedAt: number | null;
  retryNotBefore: number;
  lastFailure: EntryQuoteFailure | null;
}

export type HedgeGuardCheck =
  | { kind: 'fetch' }
  | { kind: 'throttled' }
  | { kind: 'retry-backoff'; failure: EntryQuoteFailure | null }
  | { kind: 'outage-expired'; failure: EntryQuoteFailure | null };

const guards = new WeakMap<VenuePort, Map<string, HedgeGuardState>>();

const keyOf = (clientId: string, makerPrice: string | null, qty: string) => `${clientId}\0${makerPrice ?? ''}\0${qty}`;

/** Only transient venue/network failures (429/5xx/timeout/network/tls) get resting grace;
 * shallow/crossed books (failure === null) and non-429 4xx fail closed immediately. */
export function isTransientHedgeBookFailure(failure: EntryQuoteFailure | null | undefined): boolean {
  if (!failure) return false;
  if (failure.category === 'timeout' || failure.category === 'network' || failure.category === 'tls') return true;
  if (failure.category === 'http') {
    return failure.httpStatus === 429 || failure.httpStatus == null || failure.httpStatus >= 500;
  }
  return false;
}

function getSyncedState({ venue, pairId, clientId, makerPrice, qty }: RestingOrder): HedgeGuardState {
  let byPair = guards.get(venue);
  if (!byPair) guards.set(venue, byPair = new Map());
  const key = keyOf(clientId, makerPrice, qty);
  let state = byPair.get(pairId);
  if (!state || state.clientId !== clientId) {
    state = {
      clientId, key, healthyCheckedAt: null, failCount: 0,
      outageStartedAt: null, retryNotBefore: 0, lastFailure: null,
    };
    byPair.set(pairId, state);
    return state;
  }
  if (state.key !== key) {
    // Partial fill shrunk qty on the same resting order: re-check depth at once,
    // while preserving any active outage timer/streak so partial fills cannot renew it.
    state.key = key;
    state.healthyCheckedAt = null;
  }
  return state;
}

/** Reconcile the health signal on the writer tick, even when a hedge takes
 * priority and the price for the previous quantity has to be discarded. */
export function reconcileOpeningReceipt(order: RestingOrder, read: boolean, now: number, tuning: Tuning): void {
  const { venue, pairId, clientId, qty } = order;
  const receipt = publishedOpeningQuote(venue, pairId, clientId, qty, now);
  if (!receipt) return;
  if (receipt.healthy) {
    if (receipt.fresh && !hasOpeningHedgeOutageExpired(venue, pairId, receipt.receiptAt, tuning).expired) {
      clearOpeningHedgeOutage(venue, pairId);
    }
    return;
  }
  // A matching, unexpired failure will be consumed by the normal poll below.
  if (read && receipt.sameQty && receipt.fresh) return;
  if (isTransientHedgeBookFailure(receipt.failure)) {
    recordOpeningHedgeFailure(order, receipt.startedAt, receipt.receiptAt, receipt.failure, tuning);
    forgetOpeningQuote(venue, pairId);
  }
}

export function checkOpeningHedgeGuard(
  order: RestingOrder, now: number,
  tuning: Pick<Tuning, 'RESTING_HEDGE_BOOK_CHECK_MS' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS' | 'HEDGE_BOOK_FAIL_CANCEL_COUNT'>,
): HedgeGuardCheck {
  const state = getSyncedState(order);
  if (state.outageStartedAt !== null) {
    if (state.failCount >= tuning.HEDGE_BOOK_FAIL_CANCEL_COUNT ||
        now - state.outageStartedAt >= tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS) {
      return { kind: 'outage-expired', failure: state.lastFailure };
    }
    if (now < state.retryNotBefore) {
      return { kind: 'retry-backoff', failure: state.lastFailure };
    }
    return { kind: 'fetch' };
  }
  if (
    state.healthyCheckedAt !== null &&
    now >= state.healthyCheckedAt &&
    now - state.healthyCheckedAt < tuning.RESTING_HEDGE_BOOK_CHECK_MS
  ) {
    return { kind: 'throttled' };
  }
  // Start before IO: even a first read that never publishes must hit the deadline.
  // A usable receipt clears it; retries and changes in remaining size keep it.
  state.outageStartedAt = now;
  return { kind: 'fetch' };
}

export function hasOpeningHedgeOutageExpired(
  venue: VenuePort, pairId: string, now: number,
  tuning: Pick<Tuning, 'HEDGE_BOOK_OUTAGE_CANCEL_MS'>,
): { expired: true; failure: EntryQuoteFailure | null } | { expired: false } {
  const state = guards.get(venue)?.get(pairId);
  if (state && state.outageStartedAt !== null && now - state.outageStartedAt >= tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS) {
    return { expired: true, failure: state.lastFailure };
  }
  return { expired: false };
}

export function clearOpeningHedgeOutage(venue: VenuePort, pairId: string): void {
  const state = guards.get(venue)?.get(pairId);
  if (!state) return;
  state.failCount = 0;
  state.outageStartedAt = null;
  state.retryNotBefore = 0;
  state.lastFailure = null;
}

export function recordOpeningHedgeSuccess(order: RestingOrder, receiptAt: number): void {
  getSyncedState(order).healthyCheckedAt = receiptAt;
}

export function recordOpeningHedgeFailure(
  order: RestingOrder,
  startedAt: number, now: number, failure: EntryQuoteFailure | null,
  tuning: Pick<Tuning, 'HEDGE_BOOK_FAIL_CANCEL_COUNT' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS' | 'HEDGE_BOOK_RETRY_BACKOFF_MS'>,
): { grace: boolean } {
  const state = getSyncedState(order);
  state.healthyCheckedAt = null;
  state.failCount += 1;
  if (state.outageStartedAt === null) state.outageStartedAt = startedAt;
  state.lastFailure = failure;
  const withinCount = state.failCount < tuning.HEDGE_BOOK_FAIL_CANCEL_COUNT;
  const withinWindow = now - state.outageStartedAt < tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS;
  if (!isTransientHedgeBookFailure(failure) || !withinCount || !withinWindow) {
    return { grace: false };
  }
  state.retryNotBefore = now + tuning.HEDGE_BOOK_RETRY_BACKOFF_MS;
  return { grace: true };
}

export function forgetOpeningHedgeGuard(venue: VenuePort, pairId: string): void {
  guards.get(venue)?.delete(pairId);
}
