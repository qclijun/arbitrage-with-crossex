import type { EntryQuoteFailure } from './types';

export const WAITING_MAKER_BOOK_REASON = 'waiting for maker book';
export const WAITING_HEDGE_BOOK_REASON = 'waiting for hedge book';
export const WAITING_CANCEL_SETTLE_REASON = 'waiting for cancel to settle';
export const HEDGE_BOOK_RETRY_REASON = 'hedge book unavailable — retrying';

/** Read-only market inputs supplied by the loop to the pure decision boundary. */
export interface DecideCtx {
  /** Fresh maker peg price on the maker contract — one bid–ask gap behind the
   * same-side touch (null = book unavailable). The OLD `'touch'` policy. */
  touchA: string | null;
  /** Fresh BARE same-side best price on the maker contract for a `'best'` quote
   * (best bid for BUY, best ask for SELL); null = book unavailable OR degenerate
   * (one-sided, crossed, non-positive). There is deliberately NO fallback to a
   * stored price: a `'best'` deal with no fresh, valid best places NOTHING. */
  bestA: string | null;
  /** Wall-clock ms at which a `'best'` deal's CURTAILED quote lookup for THIS
   * tick was issued (the loop samples it BEFORE the slow book fetch). Also
   * passed as `now`, so `bookOutageObservedAt - now` is exactly the local cost
   * of the curtailed lookup. Combined with the persisted
   * `pair.bookOutageStartedAt` it gives decide() the outage DURATION without a
   * clock or IO of its own. null when this tick has no curtailed lookup. */
  bookOutageObservedAt: number | null;
  /** Reference price on the hedge contract for min-notional sizing (null = unavailable). */
  refB: string | null;
  /** Reference price on the maker contract for min-notional sizing of convert clips. */
  refA: string | null;
  maxClip: string;
  entryQuoteA?: string | null;
  entryQuoteB?: string | null;
  /** Opening depth read in flight; no new floor observation yet. */
  entryQuotePending?: boolean;
  /** Resting hedge-book read intentionally deferred (healthy throttle or transient retry backoff). */
  entryQuoteDeferred?: boolean;
  /** Cancel request already acked by venue and still within settle observation window. */
  cancelAckPending?: boolean;
  /** This tick skipped maker pricing during cooldown. Later IO may outlive it. */
  makerBackoff?: boolean;
  /** Opening maker best-quote read in flight; no fresh maker quote yet. */
  makerQuotePending?: boolean;
  entryQuoteBFailure?: EntryQuoteFailure | null;
}
