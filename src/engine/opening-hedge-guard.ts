import { add, cmp, exact } from '../core/funding/exact';
import { entrySpreadBp } from './entry-spread';
import type { EntryQuoteFailure, Side, Tuning, VenuePort } from './types';

// Spend extra public-book reads only inside the usual 2 bp entry cushion.
// This affects polling only. The signed floor for placement/cancel never moves.
const NEAR_FLOOR_BP = { n: 2n, d: 1n };
const NEAR_FLOOR_CHECK_MS = 500;

interface RestingOrder {
  venue: VenuePort;
  pairId: string;
  clientId: string;
  makerPrice: string | null;
  makerSide: Side;
  floorBp: string;
  qty: string;
}

interface HedgeGuardState {
  clientId: string;
  key: string;
  checkedFloorBp: string;
  healthy: { at: number; nearFloor: boolean } | null;
  failCount: number;
  outageStartedAt: number | null;
  retryNotBefore: number;
  lastFailure: EntryQuoteFailure | null;
}

export type HedgeGuardCheck =
  | { kind: 'fetch'; fresh: boolean }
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

function getSyncedState({ venue, pairId, clientId, makerPrice, qty, floorBp }: RestingOrder): HedgeGuardState {
  let byPair = guards.get(venue);
  if (!byPair) guards.set(venue, byPair = new Map());
  const key = keyOf(clientId, makerPrice, qty);
  let state = byPair.get(pairId);
  if (!state || state.clientId !== clientId) {
    state = {
      clientId, key, checkedFloorBp: floorBp, healthy: null, failCount: 0,
      outageStartedAt: null, retryNotBefore: 0, lastFailure: null,
    };
    byPair.set(pairId, state);
    return state;
  }
  if (state.key !== key) {
    // Partial fill shrunk qty on the same resting order: re-check depth at once,
    // while preserving any active outage timer/streak so partial fills cannot renew it.
    state.key = key;
    state.healthy = null;
  }
  return state;
}

export function checkOpeningHedgeGuard(
  order: RestingOrder, now: number,
  tuning: Pick<Tuning, 'RESTING_HEDGE_BOOK_CHECK_MS' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS' | 'HEDGE_BOOK_FAIL_CANCEL_COUNT'>,
): HedgeGuardCheck {
  const state = getSyncedState(order);
  // A floor edit invalidates the old cadence, not the maker's failure history.
  // Keep requesting fresh depth until a quote is consumed under the new floor.
  const floorChanged = state.checkedFloorBp !== order.floorBp;
  const healthy = floorChanged ? null : state.healthy;
  const fresh = floorChanged || healthy?.nearFloor === true;
  if (state.outageStartedAt !== null) {
    if (state.failCount >= tuning.HEDGE_BOOK_FAIL_CANCEL_COUNT ||
        now - state.outageStartedAt >= tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS) {
      return { kind: 'outage-expired', failure: state.lastFailure };
    }
    if (now < state.retryNotBefore) {
      return { kind: 'retry-backoff', failure: state.lastFailure };
    }
    return { kind: 'fetch', fresh };
  }
  const interval = healthy?.nearFloor
    ? Math.min(NEAR_FLOOR_CHECK_MS, tuning.RESTING_HEDGE_BOOK_CHECK_MS)
    : tuning.RESTING_HEDGE_BOOK_CHECK_MS;
  if (healthy && now >= healthy.at && now - healthy.at < interval) {
    return { kind: 'throttled' };
  }
  // Start before IO: even a first read that never publishes must hit the deadline.
  // A usable receipt clears it; retries and changes in remaining size keep it.
  state.outageStartedAt = now;
  // A 1 s venue memo hit would stamp the very same book as freshly checked.
  return { kind: 'fetch', fresh };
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

export function recordHedgeQuoteConsumed(order: RestingOrder, receiptAt: number, hedgePrice: string): void {
  const spread = exact(entrySpreadBp(order.makerSide, order.makerPrice, hedgePrice) ?? '');
  const floor = exact(order.floorBp);
  const nearFloor = !spread || !floor || cmp(spread, add(floor, NEAR_FLOOR_BP)) <= 0;
  const state = getSyncedState(order);
  state.checkedFloorBp = order.floorBp;
  state.healthy = { at: receiptAt, nearFloor };
}

export function recordOpeningHedgeFailure(
  order: RestingOrder,
  startedAt: number, receiptAt: number, failure: EntryQuoteFailure | null,
  tuning: Pick<Tuning, 'HEDGE_BOOK_FAIL_CANCEL_COUNT' | 'HEDGE_BOOK_OUTAGE_CANCEL_MS' | 'HEDGE_BOOK_RETRY_BACKOFF_MS'>,
): { grace: boolean } {
  const state = getSyncedState(order);
  state.healthy = null;
  state.failCount += 1;
  if (state.outageStartedAt === null) state.outageStartedAt = startedAt;
  state.lastFailure = failure;
  const withinCount = state.failCount < tuning.HEDGE_BOOK_FAIL_CANCEL_COUNT;
  const withinWindow = receiptAt - state.outageStartedAt < tuning.HEDGE_BOOK_OUTAGE_CANCEL_MS;
  if (!isTransientHedgeBookFailure(failure) || !withinCount || !withinWindow) {
    return { grace: false };
  }
  state.retryNotBefore = receiptAt + tuning.HEDGE_BOOK_RETRY_BACKOFF_MS;
  return { grace: true };
}

export function forgetOpeningHedgeGuard(venue: VenuePort, pairId: string): void {
  guards.get(venue)?.delete(pairId);
}
