import type { VenueBookFailure } from '../core/estimate/books';
import type { ObservationContext } from './observation';

/**
 * execution engine — shared contracts. THE execution engine of the app:
 * every trade (maker+hedge pair, both-market pair, single open, close) is a
 * DEAL — converge leg A to a target, keeping leg B (when present) hedged to
 * A's fills.
 *
 * Design (docs/MAKER-HEDGE.md): one SQLite file is the system of record (intent +
 * write-ahead order registry + observed facts); one single-writer reconcile
 * loop is the only code that mutates state or calls venue-mutating endpoints;
 * every derived quantity is a pure fold recomputed each tick.
 */

export type PairMode = 'OPENING' | 'CONVERTING' | 'STOPPING' | 'HALTED' | 'DONE';
export type OrderState = 'PENDING' | 'OPEN' | 'CLOSED' | 'DEAD';
/** Venue ack progression: 0=unconfirmed, 1=gateway NEW, 2=rested OPEN/fill. */
export type VenueAckStage = 0 | 1 | 2;
export type Leg = 'A' | 'B';
export type Side = 'BUY' | 'SELL';
export type PairHaltKind = 'hedge-margin' | 'final-stop';
export const HEDGE_HELD = Number.MAX_SAFE_INTEGER;

/** Venue trading rules for one leg, snapshotted at deal creation (decimal strings). */
export interface LegSpec {
  contract: string;
  side: Side;
  lot: string;
  minSize: string;
  minNotional: string;
  /** Venue tick size — needed to price banded marketable-limit clips. */
  tick: string;
  /** Reduce-only leg (closes): every order on this leg is reduce-only. */
  reduceOnly?: boolean;
}

/**
 * THE intent row. User commands edit this row and nothing else.
 *
 * Deal shapes (all one machine):
 *  - maker pair:   a = POC maker (OPENING), b = hedge — the classic maker+hedge
 *  - taker pair:   born in CONVERTING — A clips + B hedges to target
 *  - single open:  b = null; maker (rests, no deadline) or taker (clips)
 *  - close:        taker with reduceOnly leg(s); close-pair = both legs reduceOnly
 */
export interface PairRow {
  id: string;
  mode: PairMode;
  a: LegSpec; // leg A = acquiring leg (post-only maker; taker clips when converting)
  b: LegSpec | null; // leg B = hedge leg (market/IOC, opposite exposure); null = single-leg deal
  targetQty: string;
  /** Current maker price intent. Placement writes the price it actually used back
   * here, so "maker price ≠ intent" is exactly "a re-peg was requested". */
  limitPrice: string | null;
  /** How the maker price is derived. Three exclusive modes:
   *  - 'fixed': rest at exactly `limitPrice`.
   *  - 'touch': rest ONE bid–ask gap behind the same-side touch.
   *  - 'best':  rest AT the same-side best price (best bid for BUY, best ask
   *    for SELL), recomputed at the then-current best on every replacement.
   *  This is only how the price is quoted: four-leg/Boros scope comes from the
   *  deal's purpose and slices, never from 'best' (funding two-leg deals use it too). */
  pricePolicy: 'fixed' | 'touch' | 'best';
  /** The AUTO-FOLLOW policy this deal returns to when the user hands control
   * back. Separate from `pricePolicy` because pinning a price OVERWRITES the
   * policy: a pinned four-leg deal carries `pricePolicy === 'fixed'`, so the
   * current value no longer says whether its family quotes at the same-side
   * best ('best') or one spread behind ('touch'). Restoring a `'best'` deal as
   * `'touch'` would silently swap its quoting semantics for the OLD ones.
   * Recorded once at creation (`'best'` for a four-leg or funding two-leg deal,
   * `'touch'` otherwise) and never changed — there is no user-adjustable path to it. */
  autoPricePolicy: 'touch' | 'best';
  deadlineAt: number | null;
  makerNotBefore: number; // anti-flap backoff after a POC/clip reject
  hedgeNotBefore: number; // anti-flap backoff after a hedge reject
  pocRejects: number;
  hedgeRejectStreak: number;
  /** Automatic reprice cycles CONSUMED by the 'best' quote loop. Monotone —
   * it is NOT reset when the maker fills (unlike `pocRejects`). Defaults to 0
   * for a row written before the column existed. */
  repriceCount: number;
  /** Entry-floor protective cancels, independent of best-quote chasing. */
  entryFloorRepriceCount: number;
  /** Consecutive post-only (would-cross) rejections on leg A, for a `'best'`
   * deal ONLY. Kept SEPARATE from `pocRejects` because quoting at the same-side
   * best makes a post-only rejection an expected book-jitter event, not a
   * persistent-wrong-price fault; merging the two let one jitter stop the deal
   * honestly instead of completing the remainder with taker. Reset on any A-leg
   * fill — like `pocRejects`, it counts a CONSECUTIVE streak of zero-progress
   * attempts (a reject is instant death, so N in a row means N quotes refused
   * without resting once). Defaults to 0 for a legacy row. */
  postOnlyRejects: number;
  /** Wall-clock ms of the last maker PLACEMENT — the 60 s minimum-interval gate.
   * A DISTINCT fact from `makerNotBefore` (the old reject backoff); using
   * "time since last reprice" instead would re-price the instant a short stall
   * ends and produce jitter. 0 means "never placed". */
  lastMakerPlacementAt: number;
  /** Wall-clock ms at which the CURRENT book outage began (0 = the book is
   * quotable, or has recovered). The 30 s pause grading is measured from here,
   * so it survives a restart and can never be reset by a tick that happens to
   * succeed. A DISTINCT fact from `lastMakerPlacementAt`: that one is the last
   * time the book was known GOOD, and is used only to invalidate a stale
   * outage marker, never to measure the outage itself. */
  bookOutageStartedAt: number;
  /** Max A-leg clip size during CONVERTING (null = uncapped). */
  maxClip: string | null;
  /** A-clip marketable-limit band in BASIS POINTS (null = pure MARKET IOC).
   * Closes carry the user's slippage here — the clip becomes LIMIT IOC at
   * ref·(1 ± band), the close-protection semantics. */
  clipBandBp: number | null;
  /** Minimum entry spread in bp; absent/null preserves legacy behavior. */
  entryFloorBp?: string | null;
  repegBehindBp: number | null;
  repegAutoBp: number | null;
  repegNotBefore: number;
  haltKind: PairHaltKind | null;
  haltReason: string | null;
  reportJson: string | null;
  createdAt: number;
  /** What the deal was opened for, as declared at creation (ticket 19); null
   * for a deal created before purposes existed. A record, not a privilege: it
   * grants no Risk exemption and proves no ownership. */
  purpose?: DealPurpose | null;
  /** JSON context the purpose was declared with (e.g. the Boros legs a
   * strategy deal hedges), verbatim. */
  purposeContext?: string | null;
  /** Per-leg leverage the engine must set before placing anything (ticket
   * 12); null/absent = the deal does not own leverage. */
  leverage?: LegLeverage[] | null;
}

/** One leg's engine-owned leverage. `previous` is read before the first call
 * and kept, so a set leg can be named — never silently restored — if a later
 * leg fails. `detail` says why a leg failed. */
export interface LegLeverage {
  leg: Leg;
  target: string;
  state: 'pending' | 'set' | 'failed';
  previous: string | null;
  detail: string | null;
}

/** Why a deal was opened. 'boros-strategy': perps of a four-/three-leg Boros
 * strategy. 'manual': a stand-alone ticket, admitted only where nothing it
 * touches is already held or working. 'reduce': every leg reduce-only.
 * 'funding-two-leg': an accepted funding-opportunity intent — created only by
 * that admission (server/funding), never through POST /deals. */
export const DEAL_PURPOSES = ['boros-strategy', 'manual', 'reduce', 'funding-two-leg'] as const;
export type DealPurpose = (typeof DEAL_PURPOSES)[number];

/** Write-ahead order registry row: exists (committed) BEFORE the wire call. */
export interface OrderRow {
  pairId: string;
  leg: Leg;
  seq: number;
  /** Deterministic: 't-<pairId>.<leg><seq>' — derivable from durable state, never reused. */
  clientId: string;
  kind: 'maker' | 'taker';
  side: Side;
  qty: string;
  price: string | null;
  tif: 'poc' | 'ioc';
  state: OrderState;
  venueOrderId: string | null;
  /** Venue cumulative fill; monotone (a shrink is corruption → alert + quarantine). */
  cumQty: string;
  /** Venue's average execution price for this order (executed_avg_price); '0'
   * until it fills. Persisted so a leg's realized avg fill survives to finish. */
  avgFillPrice: string;
  closeReason: string | null;
  cancelRequested: 0 | 1;
  /** Raw venue status string the open-world decoder could not classify. */
  quarantinedStatus: string | null;
  /** The venue's own explanation for the last status it reported (label +
   * message). A status alone ("FAIL") tells the user nothing; this is what
   * says whether to retry, resize, or switch venue. */
  venueReason: string | null;
  /** Consecutive failed venue reads on this order (reset by any successful one).
   * A read failure resolves nothing, so a persistent one silently freezes our
   * view of a live order while it keeps filling — this makes that visible. */
  readFailStreak: number;
  venueAck: VenueAckStage;
  createdAt: number;
  resolvedAt: number | null;
}

export interface AlertRow {
  id: number;
  ts: number;
  level: 'info' | 'warn' | 'error';
  pairId: string | null;
  message: string;
  ack: 0 | 1;
}

// ---------------------------------------------------------------------------
// Venue port — the ONLY surface the loop talks to. Implemented by the real
// Gate adapter (venueGate.ts) and by the simulation's fake venue.
// ---------------------------------------------------------------------------

export interface OrderSnapshot {
  venueOrderId: string;
  /** Verbatim venue status string; decoded open-world by the loop. */
  rawStatus: string;
  cumQty: string;
  /** Venue's own average execution price for THIS order (Gate executed_avg_price);
   * '0' when nothing has filled. The only trustworthy fill price for a market/IOC
   * hedge, whose order `price` is null. */
  avgFillPrice: string;
  /** Venue's cancellation/rejection cause ('' when none). */
  reason: string;
  /** Venue-clock ms of the order's creation / last update; absent when omitted. */
  createTime?: number;
  updateTime?: number;
  /** True when synthesized locally after sdk-confirm failed (never read from venue). */
  unconfirmed?: boolean;
}

/** Three-way, never two-way: 'unknown' is anything that is not a definitively
 * parsed venue business answer — timeouts, resets, ANY 5xx, unmatched labels. */
export type CreateOutcome =
  | { kind: 'ok'; snapshot: OrderSnapshot }
  | { kind: 'reject'; label: string; message: string }
  | { kind: 'unknown'; message: string };

/** A leverage change: like a create, 'unknown' may have been applied — only
 * a read-back can tell. */
export type LeverageOutcome =
  | { kind: 'ok' }
  | { kind: 'reject'; label: string; message: string }
  | { kind: 'unknown'; message: string };

export type CancelOutcome =
  | { kind: 'ok' } // canceled, or already terminal/not found ("no further fills" holds)
  | { kind: 'unknown'; message: string };

export type ReadOutcome =
  | { kind: 'found'; snapshot: OrderSnapshot }
  | { kind: 'notFound' } // AUTHORITATIVE not-found (the read itself succeeded)
  | { kind: 'error'; message: string }; // read failed — resolves NOTHING

export interface SweepResult {
  /** True only when the listings PROVABLY covered [fromMs, now] (symbol-filtered,
   * paginated to exhaustion, every page read succeeded). covered=false must never
   * be treated as absence (hazard 5). */
  covered: boolean;
  found?: OrderSnapshot;
}

export type EntryQuoteFailure = Pick<VenueBookFailure, 'category' | 'stage' | 'httpStatus'>;

export interface VenuePort {
  create(req: {
    contract: string;
    side: Side;
    qty: string;
    price?: string;
    tif: 'poc' | 'ioc';
    reduceOnly?: boolean;
    clientText: string;
  }, evidence?: ObservationContext): Promise<CreateOutcome>;
  cancel(ref: { venueOrderId?: string; clientText: string }, evidence?: ObservationContext): Promise<CancelOutcome>;
  getOrder(ref: { venueOrderId?: string; clientText: string }, evidence?: ObservationContext): Promise<ReadOutcome>;
  sweepForOrder(contract: string, clientText: string, fromMs: number, evidence?: ObservationContext): Promise<SweepResult>;
  /** Best same-side touch price for a resting maker, formatted for the venue
   * (tick-snapped + Hyperliquid 5-sig-fig cap — `tick` is the leg's tick size);
   * null when the book is unavailable. NOTE: this is the OLD `'touch'` semantics
   * — the price rests ONE bid–ask gap BEHIND the same-side touch. It is NOT the
   * `'best'` price; see `bestQuote`. */
  touch(contract: string, side: Side, tick: string, evidence?: ObservationContext): Promise<string | null>;
  /** Best same-side price for a `'best'` quote — the BARE best bid (BUY) / best
   * ask (SELL), with no spread offset, formatted through `formatRestPrice` so
   * the directional tick snap and the Hyperliquid 5-sig-fig cap both apply in
   * the safe direction (BUY down, SELL up). null when the book is unavailable
   * OR degenerate (one-sided, crossed, non-positive levels) — the caller then
   * places nothing rather than quoting off a broken book. On a post-only retry,
   * maxRequestAgeMs bounds the age from request start, including in-flight reads. */
  bestQuote(contract: string, side: Side, tick: string, evidence?: ObservationContext, maxRequestAgeMs?: number): Promise<string | null>;
  /** Reference price for min-notional checks; null when unavailable. Four-leg
   * deals require a valid positive, uncrossed two-sided book. */
  /** Full-quantity taker VWAP, null for unavailable/insufficient depth. `fresh` skips the price memo. */
  takerQuote(contract: string, side: Side, qty: string, evidence?: ObservationContext, fresh?: boolean): Promise<string | null>;
  /** Safe diagnostics for the latest underlying book read; null for depth-only failure/success. */
  entryQuoteFailure?(contract: string, side: Side, qty: string): EntryQuoteFailure | null;
  refPrice(contract: string, requireQuotableBook?: boolean, evidence?: ObservationContext): Promise<string | null>;
  /** Set one contract's position leverage — a wire mutation. */
  setLeverage(contract: string, leverage: string, evidence?: ObservationContext): Promise<LeverageOutcome>;
  /** The contract's current leverage; null when it cannot be read. */
  readLeverage(contract: string, evidence?: ObservationContext): Promise<string | null>;
}

export interface Clock {
  now(): number;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface Projection {
  aFilled: string;
  aReserved: string;
  bFilled: string;
  bReserved: string;
  /** max(0, aFilled − bReserved) — what may still be hedged (raw, un-floored). */
  unhedged: string;
  /** max(0, target − aReserved) — what may still be acquired (raw, un-floored). */
  residualA: string;
  /** Newest leg-A maker order, if any. */
  makerOrder: OrderRow | null;
  lastHedge: OrderRow | null;
  hedgeReduceOnlyRefusals: number;
  hedgeMisses: number;
  anyPending: boolean;
  anyQuarantined: boolean;
  /** The first order stuck on a status the decoder cannot classify (any leg).
   * Stop / a halted pair cancels THIS to break the freeze — see decide(). */
  quarantinedOrder: OrderRow | null;
  /** Every order in a settled state (nothing PENDING/OPEN/quarantined). */
  allSettled: boolean;
}

export interface Report {
  aFilled: string;
  bFilled: string;
  unhedged: string;
  reason: string;
  /** Quantity-weighted average fill price per leg (decimal string), populated at
   * finish from the recorded fills. Null when the leg took no fills. Leg A is the
   * maker (limit) leg; leg B is the taker (hedge) leg. */
  aAvgFill?: string | null;
  bAvgFill?: string | null;
  actualEntrySpreadBp?: string | null;
}

export type RepriceBudget = 'best-quote' | 'entry-floor';

export type Action =
  | { type: 'idle'; reason?: string }
  | {
      type: 'setMode';
      mode: PairMode;
      reason: string;
      haltReason?: string;
      haltKind?: PairHaltKind;
      /** Start the new mode with a fresh leg-A failure budget. A close that
       * enters CONVERTING because the maker kept failing would otherwise stop
       * on its first tick there, with the budget already spent. */
      resetClipBudget?: boolean;
      /** Raised as a warn alert when the mode changes. */
      alert?: string;
    }
  | { type: 'place'; leg: Leg; kind: 'maker' | 'taker'; tif: 'poc' | 'ioc'; qty: string; price?: string }
  | { type: 'cancel'; order: OrderRow; reprice?: RepriceBudget }
  | { type: 'setLeverage'; leg: Leg; leverage: string }
  /** `alert` replaces the generic "below the venue minimum" error alert. */
  | { type: 'finish'; report: Report; alert?: string };

export interface Tuning {
  TICK_MS: number;
  /** Re-tick interval right after the loop ACTED (placed/canceled/mode-edited):
   * convergence sequences (a Stop = hedge → cancel → observe → finish) run at
   * this cadence instead of one step per TICK_MS. Venue reads pace it naturally. */
  FAST_TICK_MS: number;
  /** Before this age an authoritative not-found may still mean "create in flight"
   * (or inside Gate's 60s post-terminal text-lookup grace) — stay PENDING. */
  AMBIGUITY_MS: number;
  POC_BACKOFF_MS: number;
  HEDGE_BACKOFF_MS: number;
  MAX_POC_REJECTS: number;
  HEDGE_REJECT_HALT: number;
  /** Convert clips: caps peak unhedged exposure during completion. */
  MAX_CLIP: string;
  REPEG_MIN_GAP_MS: number;
  REPEG_REFUSED_WAIT_MS: number;
  /** Reduce-only refusals on the hedge in a row after which a STOPPING close gives up on its
   * reduce-only hedge leg. That leg's position is most likely already gone
   * (closed by hand, liquidated, ADL), and every retry is refused; without a
   * limit the deal never ends and blocks rebalance, key changes and updates. */
  STOP_HEDGE_GIVE_UP: number;
  /** Consecutive failed reads on ONE live order before alerting. A live order we
   * cannot read is filling untracked, so this is deliberately small — but not 1,
   * which would fire on any transient blip. */
  READ_FAIL_ALERT: number;
  /** How far a resting `'best'` quote must fall behind the current same-side
   * best, in that contract's ticks, before it is automatically repriced. */
  REPRICE_LAG_TICKS: number;
  /** Minimum wall-clock ms between a maker PLACEMENT and an automatic reprice
   * (measured from `lastMakerPlacementAt`, NOT from the last reprice — see the
   * spec: "time since last reprice" produces jitter after a brief stall). */
  REPRICE_MIN_INTERVAL_MS: number;
  /** Minimum wall-clock ms between a maker PLACEMENT and re-placing after an
   * entry-floor protective cancel, preventing 1-tick flapping without stalling
   * a recovered book for a full minute. */
  ENTRY_FLOOR_RECOVERY_MS: number;
  /** Maximum automatic reprice cycles for one deal. Monotone: reaching it keeps
   * the last quote live (no taker conversion) until a fill, a manual command,
   * or the absolute deadline. */
  MAX_REPRICE_CYCLES: number;
  /** Maximum entry-floor protective cancels before maker re-placement pauses. */
  MAX_ENTRY_FLOOR_REPRICE_CYCLES: number;
  /** Maximum consecutive post-only (would-cross) REJECTIONS of the `'best'`
   * maker before the deal abandons maker acquisition and CONVERTS: it cancels
   * the remainder and completes it with taker. Same magnitude as the reprice
   * quota but wholly INDEPENDENT of it (and of `MAX_POC_REJECTS`, the old
   * taker-clip budget). A `'best'` quote rests at the most easily-crossed
   * position in the book, so this is the same order of magnitude as the number
   * of reprices we tolerate — not the old "5 = the price is wrong" fault cap. */
  MAX_POST_ONLY_REJECTS: number;
  /** Bounded slower health-check cadence for resting `'best'` makers when
   * auto-reprice cannot fire (inside `REPRICE_MIN_INTERVAL_MS` or after
   * `MAX_REPRICE_CYCLES` is exhausted), keeping outage detection well within
   * `BOOK_OUTAGE_CANCEL_MS`. */
  RESTING_BOOK_CHECK_MS: number;
  /** How long a `'best'` deal's book may stay unavailable before the resting
   * maker is CANCELLED. Under it the maker is preserved (it can still fill and
   * the loop keeps observing/hedging); over it the pause becomes a cancel —
   * but only while ORDER status reads still work, because the cancel needs no
   * book price, only order state. A fixed default, not a user setting. */
  BOOK_OUTAGE_CANCEL_MS: number;
  /** Max age a gateway-NEW order may still count as unrested on a bare CANCELLED. */
  UNRESTED_NEW_MAX_MS: number;
  /** Healthy resting hedge-book poll interval (ms) during OPENING. */
  RESTING_HEDGE_BOOK_CHECK_MS: number;
  /** Retry backoff (ms) after a transient hedge-book failure while resting. */
  HEDGE_BOOK_RETRY_BACKOFF_MS: number;
  /** Consecutive transient hedge-book failures before canceling a resting maker. */
  HEDGE_BOOK_FAIL_CANCEL_COUNT: number;
  /** Max continuous hedge-book outage (ms) before canceling a resting maker. */
  HEDGE_BOOK_OUTAGE_CANCEL_MS: number;
  /** Observation window (ms) after cancel ok before retrying an OPEN order. */
  CANCEL_SETTLE_WAIT_MS: number;
}

export const TUNING: Tuning = {
  TICK_MS: 1_000,
  FAST_TICK_MS: 150,
  AMBIGUITY_MS: 90_000,
  POC_BACKOFF_MS: 2_000,
  HEDGE_BACKOFF_MS: 3_000,
  MAX_POC_REJECTS: 5,
  HEDGE_REJECT_HALT: 3,
  MAX_CLIP: '1000000000', // effectively uncapped by default; pairs may be created with less
  REPEG_MIN_GAP_MS: 5_000,
  REPEG_REFUSED_WAIT_MS: 60_000,
  STOP_HEDGE_GIVE_UP: 10,
  READ_FAIL_ALERT: 5,
  REPRICE_LAG_TICKS: 2,
  REPRICE_MIN_INTERVAL_MS: 60_000,
  ENTRY_FLOOR_RECOVERY_MS: 5_000,
  MAX_REPRICE_CYCLES: 20,
  MAX_ENTRY_FLOOR_REPRICE_CYCLES: 20,
  MAX_POST_ONLY_REJECTS: 20,
  RESTING_BOOK_CHECK_MS: 5_000,
  BOOK_OUTAGE_CANCEL_MS: 30_000,
  UNRESTED_NEW_MAX_MS: 5_000,
  RESTING_HEDGE_BOOK_CHECK_MS: 2_500,
  HEDGE_BOOK_RETRY_BACKOFF_MS: 500,
  HEDGE_BOOK_FAIL_CANCEL_COUNT: 3,
  HEDGE_BOOK_OUTAGE_CANCEL_MS: 5_000,
  CANCEL_SETTLE_WAIT_MS: 1_000,
};
