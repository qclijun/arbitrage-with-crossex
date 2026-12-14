import type { EntryQuoteFailure, Tuning, VenuePort } from './types';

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

function getSyncedState(
  venue: VenuePort, pairId: string, clientId: string, makerPrice: string | null, qty: string, create: boolean,
): HedgeGuardState | undefined {
  let byPair = guards.get(venue);
  if (!byPair) {
    if (!create) return undefined;
    guards.set(venue, byPair = new Map());
  }
  const key = keyOf(clientId, makerPrice, qty);
  let state = byPair.get(pairId);
  if (!state || state.clientId !== clientId) {
    if (!create) {
      if (state) byPair.delete(pairId);
      return undefined;
    }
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

export function checkOpeningHedgeGuard(
  venue: VenuePort, pairId: string, clientId: string, makerPrice: string | null, qty: string, now: number,
  tuning: Pick<Tuning, 'RESTING_HEDGE_BOOK_CHECK_MS' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS'>,
): HedgeGuardCheck {
  const state = getSyncedState(venue, pairId, clientId, makerPrice, qty, false);
  if (!state) return { kind: 'fetch' };
  if (state.outageStartedAt !== null) {
    if (now - state.outageStartedAt >= tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS) {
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

export function recordOpeningHedgeSuccess(
  venue: VenuePort, pairId: string, clientId: string, makerPrice: string | null, qty: string, receiptAt: number,
): void {
  const state = getSyncedState(venue, pairId, clientId, makerPrice, qty, true)!;
  state.healthyCheckedAt = receiptAt;
  state.failCount = 0;
  state.outageStartedAt = null;
  state.retryNotBefore = 0;
  state.lastFailure = null;
}

export function recordOpeningHedgeFailure(
  venue: VenuePort, pairId: string, clientId: string, makerPrice: string | null, qty: string,
  startedAt: number, now: number, failure: EntryQuoteFailure | null,
  tuning: Pick<Tuning, 'HEDGE_BOOK_FAIL_CANCEL_COUNT' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS' | 'HEDGE_BOOK_RETRY_BACKOFF_MS'>,
): { grace: boolean } {
  const state = getSyncedState(venue, pairId, clientId, makerPrice, qty, true)!;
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
