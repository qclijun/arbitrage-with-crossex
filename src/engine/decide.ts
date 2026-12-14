/**
 * The pure heart of the engine: projections (folds over the order registry)
 * and decide() — a pure function from (intent, projection, now, prices) to THE
 * single next action. No IO, no clocks, no randomness: this file plus the
 * submission protocol in loop.ts is the whole correctness review surface.
 */
import { ENTRY_MAKER_PAUSE_REASON, ENTRY_TAKER_PAUSE_REASON, entrySpreadBelowFloor, makerIntentPrice, openingQuoteQty } from './entry-spread';
import {
  HEDGE_BOOK_RETRY_REASON,
  WAITING_CANCEL_SETTLE_REASON,
  WAITING_HEDGE_BOOK_REASON,
  WAITING_MAKER_BOOK_REASON,
  type DecideCtx,
} from './decide-context';
export type { DecideCtx } from './decide-context';
import { classifyGateError } from '../core/errors';
import { roundToStep, sigFigsDirectional, stripZeros } from '../core/numbers';
import { leverageAction } from './leverage';
import { fx, fxCeilToStep, fxFloorToStep, fxMax, fxMin, fxMul, fxStr, FX_DECIMALS, FX_ZERO, type Fx } from './fx';
import {
  HEDGE_HELD,
  TUNING,
  type Action,
  type LegSpec,
  type OrderRow,
  type PairRow,
  type Projection,
  type Report,
} from './types';

export const OPEN_ORDER_CAP_REASON =
  'Gate refused the order: too many open orders on this market. Cancel some on Gate, then start again.';
export const HEDGE_WALL_ALERT = 'Hedge orders keep failing. The position is not hedged. Check it on Gate.';
/** A close reason counts as a post-only rejection (requote), not a user STOP. */
export const POC_REASON = /POC|POST[-_ ]?ONLY|IMMEDIATE/i;

/**
 * Reservation accounting — the no-double-spend spine:
 *   reserved = full qty while PENDING/OPEN (in-doubt counts FULL — pessimism can
 *   only produce visible under-hedge, never over-hedge), final cum when CLOSED,
 *   0 when DEAD. Filled = Σ cum regardless of state.
 */
export function project(pair: PairRow, orders: OrderRow[]): Projection {
  let aFilled = FX_ZERO;
  let aReserved = FX_ZERO;
  let bFilled = FX_ZERO;
  let bReserved = FX_ZERO;
  let makerOrder: OrderRow | null = null;
  let lastHedge: OrderRow | null = null;
  let anyPending = false;
  let anyQuarantined = false;
  let quarantinedOrder: OrderRow | null = null;

  for (const o of orders) {
    const cum = fx(o.cumQty);
    const reserved =
      o.state === 'PENDING' || o.state === 'OPEN' ? fx(o.qty) : o.state === 'CLOSED' ? cum : FX_ZERO;
    if (o.leg === 'A') {
      aFilled += cum;
      aReserved += reserved;
      if (o.kind === 'maker' && (!makerOrder || o.seq > makerOrder.seq)) makerOrder = o;
    } else {
      bFilled += cum;
      bReserved += reserved;
      if (!lastHedge || o.seq > lastHedge.seq) lastHedge = o;
    }
    if (o.state === 'PENDING') anyPending = true;
    if (o.quarantinedStatus) {
      anyQuarantined = true;
      quarantinedOrder ??= o;
    }
  }

  const hedges = orders.filter((x) => x.leg === 'B').sort((x, y) => y.seq - x.seq);
  let hedgeReduceOnlyRefusals = 0;
  for (const o of hedges) {
    if (!isRefusedFor(o, 'reduce-only-violation')) break;
    hedgeReduceOnlyRefusals++;
  }
  let hedgeMisses = 0;
  for (const o of hedges) {
    if (!endedUnfilled(o)) break;
    hedgeMisses++;
  }

  const target = fx(pair.targetQty);
  return {
    hedgeReduceOnlyRefusals,
    hedgeMisses,
    aFilled: fxStr(aFilled),
    aReserved: fxStr(aReserved),
    bFilled: fxStr(bFilled),
    bReserved: fxStr(bReserved),
    unhedged: fxStr(fxMax(FX_ZERO, aFilled - bReserved)),
    residualA: fxStr(fxMax(FX_ZERO, target - aReserved)),
    makerOrder,
    lastHedge,
    anyPending,
    anyQuarantined,
    quarantinedOrder,
    allSettled:
      !anyPending &&
      !anyQuarantined &&
      orders.every((o) => o.state === 'CLOSED' || o.state === 'DEAD'),
  };
}

/**
 * Floor a raw quantity to a submittable size for a leg: floored DOWN to the lot,
 * zero when below minSize or below minNotional at `refPrice`. There is no
 * round-up path anywhere in the engine (hazard 8). When minNotional applies but
 * no reference price is available, returns null: "cannot size safely right now"
 * (the caller idles this tick rather than guessing).
 */
export function sizeFor(raw: Fx, leg: LegSpec, refPrice: string | null): Fx | null {
  const lot = fx(leg.lot);
  const floored = fxFloorToStep(raw, lot);
  if (floored <= FX_ZERO) return FX_ZERO;
  if (floored < fx(leg.minSize)) return FX_ZERO;
  const minNotional = fx(leg.minNotional);
  if (minNotional > FX_ZERO) {
    if (refPrice === null) return null;
    if (fxMul(floored, fx(refPrice)) < minNotional) return FX_ZERO;
  }
  return floored;
}

/** The quoted CONVERTING quantity must be identical to the submitted clip. */
export function convertingClipQty(pair: PairRow, p: Projection, refA: string | null, maxClip: string): Fx | null {
  return sizeFor(fxMin(fx(p.residualA), fx(maxClip)), pair.a, refA);
}


/**
 * How many whole PRICE LEVELS a resting quote has fallen BEHIND the current
 * same-side best — the `'best'` lag metric. A level is the recorded tick, or on
 * Hyperliquid the real 5-sig-fig step at the best (see priceLevel). BUY lags when
 * its price is below the best bid, SELL when above the best ask; a quote AT the
 * best or more aggressive is 0. Floored to whole levels so "at least two" is exact.
 *
 * BOTH inputs MUST already be FORMATTED prices in the same grid. Comparing
 * a raw book price against a formatted resting price is the trap this metric
 * exists to avoid: Hyperliquid's five-significant-figure truncation can give up
 * several ticks at large magnitudes, so an unformatted best would leave a
 * correctly-quoted maker permanently "behind" — an infinite re-place loop.
 */
export function lagTicks(resting: string, best: string, leg: Pick<LegSpec, 'contract' | 'tick' | 'side'>): number {
  const step = priceLevel(best, leg);
  if (step <= 0n) return 0;
  const diff = leg.side === 'BUY' ? fx(best) - fx(resting) : fx(resting) - fx(best);
  if (diff <= 0n) return 0; // at the best, or more aggressive — never chase
  return Number(diff / step);
}

/** The smallest placeable price step at `price`: the recorded tick, or on
 * Hyperliquid the coarser of that and the 5-significant-figure step (ETH ~2240
 * records 0.01 but can only move by 0.1). Measured on the best-price side, so a
 * move across a power of ten (9999.9 → 10000) uses the step at the best. */
function priceLevel(price: string, leg: Pick<LegSpec, 'contract' | 'tick'>): Fx {
  const tick = fx(leg.tick);
  if (!leg.contract.startsWith('HYPERLIQUID_')) return tick;
  // Digits before the point (or minus leading fraction zeros), read from the string:
  // sigFigsDirectional's ceil(log10) gives 0.1 at exactly 10000, where the step is 1.
  const [int, frac = ''] = price.split('.');
  const lead = int.replace(/^0+/, '').length || -/^0*/.exec(frac)![0].length;
  const pow = FX_DECIMALS + lead - 5;
  const sig = pow >= 0 ? 10n ** BigInt(pow) : 0n;
  return sig > tick ? sig : tick;
}

/** Marketable-limit price for a banded clip: ref·(1 ± bandBp/10000),
 * integer-exact (no float multipliers — 1 + 0.33/100 has float dust the fx
 * layer rejects), tick-rounded so the fill can never be worse than the band:
 * BUY floors (≤ ref·(1+band)), SELL ceils (≥ ref·(1−band)). Hyperliquid legs
 * are additionally capped to 5 significant figures IN THE SAME (band-preserving)
 * direction — HL rejects 6-sig-fig prices (TRADE_HYPERLIQUID_PRICE_SIGNIFICANT_
 * FIGURES_ERROR, verified live 2026-07-23). */
export function clipBandPrice(ref: string, leg: LegSpec, bandBp: number): string {
  const refFx = fx(ref);
  const bp = BigInt(Math.max(0, Math.round(bandBp)));
  const tick = fx(leg.tick);
  const dir = leg.side === 'BUY' ? 'down' : 'up';
  const raw =
    leg.side === 'BUY'
      ? fxFloorToStep((refFx * (10_000n + bp)) / 10_000n, tick)
      : fxCeilToStep((refFx * (10_000n - bp)) / 10_000n, tick);
  if (leg.contract.startsWith('HYPERLIQUID_')) {
    const capped = sigFigsDirectional(Number(fxStr(raw)), 5, dir);
    return stripZeros(roundToStep(capped, leg.tick, dir));
  }
  return fxStr(raw);
}

export function needsBestMakerQuote(pair: Pick<PairRow, 'pricePolicy' | 'repegBehindBp'>): boolean {
  return pair.pricePolicy === 'best' || (pair.pricePolicy === 'touch' && pair.repegBehindBp !== null);
}

export function canBestAutoReprice(
  pair: Pick<PairRow, 'pricePolicy' | 'lastMakerPlacementAt' | 'repriceCount'>,
  now: number,
): boolean {
  return (
    pair.pricePolicy === 'best' &&
    now - pair.lastMakerPlacementAt >= TUNING.REPRICE_MIN_INTERVAL_MS &&
    pair.repriceCount < TUNING.MAX_REPRICE_CYCLES
  );
}

export function canTouchAutoRepeg(
  pair: Pick<PairRow, 'pricePolicy' | 'repegBehindBp' | 'repegNotBefore'>,
  maker: Pick<OrderRow, 'createdAt' | 'cancelRequested'>,
  now: number,
): boolean {
  return (
    pair.pricePolicy === 'touch' &&
    pair.repegBehindBp !== null &&
    !maker.cancelRequested &&
    now >= pair.repegNotBefore &&
    now - maker.createdAt >= TUNING.REPEG_MIN_GAP_MS
  );
}

function isRepegDue(pair: PairRow, m: OrderRow, now: number, best: string | null): boolean {
  if (!canTouchAutoRepeg(pair, m, now)) return false;
  if (!best || m.price === null) return false;
  const bestFx = fx(best);
  const behind = pair.a.side === 'BUY' ? bestFx - fx(m.price) : fx(m.price) - bestFx;
  return behind > FX_ZERO && behind * 10_000n >= BigInt(Math.round(pair.repegBehindBp!)) * bestFx;
}

function refusalCategory(order: OrderRow): string | null {
  const label = order.closeReason?.startsWith('rejected:') ? order.closeReason.slice('rejected:'.length) : order.venueReason;
  if (!label) return null;
  return classifyGateError({ response: { data: { label } } }).category;
}

export function hasMarginRefusalLabel(order: OrderRow): boolean {
  return refusalCategory(order) === 'insufficient-margin';
}

function endedUnfilled(o: OrderRow): boolean {
  return (o.state === 'DEAD' || o.state === 'CLOSED') && fx(o.cumQty) === FX_ZERO;
}

function isRefusedFor(o: OrderRow | null, category: string): boolean {
  return o !== null && endedUnfilled(o) && refusalCategory(o) === category;
}

function isRefusedForMargin(o: OrderRow | null): boolean {
  return isRefusedFor(o, 'insufficient-margin');
}

function report(pair: PairRow, p: Projection, reason: string): Report {
  return {
    aFilled: p.aFilled,
    bFilled: p.bFilled,
    // A single-leg deal has no hedge obligation: projecting aFilled − bReserved
    // there would report the ENTIRE fill as "unhedged" (a false alarm).
    unhedged: pair.b ? p.unhedged : '0',
    reason,
  };
}

/**
 * Terminal check shared by every finishing mode. The gate must be EXACTLY the
 * complement of the hedge branch's ability to act, or a residual in the gap
 * livelocks: we finish precisely when the unhedged residual is PROVABLY
 * unsubmittable (`hedgeSized === 0n` — below lot/minSize/minNotional: permanent
 * dust, named in the report), idle while it is still hedgeable (> 0n), and idle
 * when we cannot tell (null — no reference price for the min-notional check).
 */
function finishIfSettled(pair: PairRow, p: Projection, reason: string, hedgeSized: Fx | null): Action {
  if (!p.allSettled) return { type: 'idle', reason: 'waiting for orders to settle' };
  if (hedgeSized === null) {
    return { type: 'idle', reason: 'cannot verify residual hedgeability (no reference price)' };
  }
  if (hedgeSized > FX_ZERO) {
    return { type: 'idle', reason: 'unhedged residual still hedgeable — hedge branch owns it' };
  }
  // Honesty: an unacquired A-side residual (sub-minimum, or an A-leg wall) and
  // any leftover UNHEDGED exposure must both be NAMED in the terminal report —
  // "converted"/"done" with a silent shortfall reads as success for a close that
  // closed nothing.
  const residual = fx(p.residualA);
  let named = reason;
  if (residual > FX_ZERO && !named.includes('residual')) {
    // A bare 'stopped' is a user Stop or a cancel on the venue: the rest went
    // unfilled because of the stop, not because a minimum or a wall blocked it.
    named +=
      reason === 'stopped'
        ? ` (unacquired residual ${p.residualA} — not filled before the stop)`
        : ` (unacquired residual ${p.residualA} — below the venue minimum or blocked)`;
  }
  if (pair.b !== null && fx(p.unhedged) > FX_ZERO && !named.includes('unhedged')) {
    named += ` (unhedged ${p.unhedged} — below ${pair.b.contract}'s lot, not submittable)`;
  }
  return { type: 'finish', report: report(pair, p, named) };
}

/**
 * THE decision function. Priority order is the correctness argument:
 *   0. terminal / freeze-while-in-doubt
 *   1. level-triggered mode edits (deadline, external cancel = STOP, hedge wall)
 *   2. hedge catch-up (every non-DONE mode — exposure never outruns the hedge)
 *   3. per-mode convergence (place/cancel/finish)
 * Returns exactly ONE action; the loop performs at most one wire mutation per tick.
 */
/** True when OPENING target quantity is filled, hedged (when paired), and all orders have settled. */
export function isOpeningTargetSettled(pair: PairRow, p: Projection): boolean {
  return (
    pair.mode === 'OPENING' &&
    p.allSettled &&
    fx(p.residualA) <= FX_ZERO &&
    (pair.b === null || fx(p.unhedged) === FX_ZERO)
  );
}

/** Keep budget exhaustion and completed orders actionable during a maker cooldown. */
export function inMakerBackoff(pair: PairRow, p: Projection, now: number): boolean {
  return pair.mode === 'OPENING' && p.makerOrder?.state !== 'OPEN' &&
    now < pair.makerNotBefore && fx(p.residualA) > FX_ZERO &&
    !(pair.pricePolicy === 'best' && pair.postOnlyRejects >= TUNING.MAX_POST_ONLY_REJECTS) &&
    pair.pocRejects < TUNING.MAX_POC_REJECTS &&
    !(pair.entryFloorBp != null && pair.b && pair.entryFloorRepriceCount >= TUNING.MAX_ENTRY_FLOOR_REPRICE_CYCLES);
}

/** Full decision: all required prices have been attempted. */
export function decide(pair: PairRow, p: Projection, now: number, ctx: DecideCtx): Action {
  return decideCore(pair, p, now, ctx, false)!;
}

/** Same priority rules, stopping before OPENING quotes or CONVERTING A-clip pricing.
 * null means fetch Maker prices; an Action is independent of them. */
export function decideBeforeMakerPrices(pair: PairRow, p: Projection, now: number, ctx: DecideCtx): Action | null {
  return decideCore(pair, p, now, ctx, true);
}

function decideCore(pair: PairRow, p: Projection, now: number, ctx: DecideCtx, deferMaker: boolean): Action | null {
  if (pair.mode === 'DONE') return { type: 'idle', reason: 'done' };
  const leverage = leverageAction(pair, p);
  if (leverage) return leverage;

  const m = p.makerOrder;
  const cancelOrWait = (o: OrderRow): Action =>
    o.cancelRequested && ctx.cancelAckPending
      ? { type: 'idle', reason: WAITING_CANCEL_SETTLE_REASON }
      : { type: 'cancel', order: o };

  // A maker cancel is ALWAYS safe — risk-reducing, idempotent, and needs no
  // sizing math — so it must NOT wait out the in-doubt freeze below. A Stop /
  // Convert / Re-peg on an in-doubt (PENDING) or resting (OPEN) maker gets the
  // cancel in flight on the very next tick instead of stalling until the ~90s
  // resolution window closes. Cancel-by-text handles the no-orderId case; a
  // create still racing in lands OPEN next tick and is re-canceled.
  const makerCancelable = m !== null && (m.state === 'OPEN' || m.state === 'PENDING') && !m.cancelRequested;
  if (makerCancelable) {
    if (pair.mode === 'STOPPING' || pair.mode === 'HALTED' || pair.mode === 'CONVERTING') {
      return { type: 'cancel', order: m };
    }
    if (pair.mode === 'OPENING' && pair.limitPrice !== null && m.price !== pair.limitPrice) {
      return { type: 'cancel', order: m }; // re-peg: converge to the new price
    }
    // An OPENING pair with a RESTING maker is the one combination the freeze
    // below does not make safe: it blocks placement (so no hedge can go out)
    // while the maker stays live on the venue and keeps filling to the full
    // target. Exposure grows with nothing neutralizing it, and no hedge order is
    // ever submitted — so bumpHedgeWall never fires, hedgeRejectStreak stays 0
    // and the HALTED transition is unreachable. Stop acquiring what we cannot
    // hedge. m.state OPEN (never PENDING) keeps a freshly-placed maker alive
    // through its own in-doubt window; once the freeze clears, decide() re-places.
    if (pair.mode === 'OPENING' && m.state === 'OPEN' && (p.anyPending || p.anyQuarantined)) {
      return { type: 'cancel', order: m };
    }
  }

  // A quarantine freezes the pair until a LATER read returns a status we know,
  // which a venue that already answered with an unknown string may never do.
  // So a user who asked to get out (Stop, or a halted pair) would wait forever
  // on "settling what filled". Keep cancelling the stuck order: performCancel
  // treats a confirmed cancel ('no further fills can land') as licence to close
  // it out, which is the only thing that can unfreeze the pair. Deliberately
  // NOT gated on cancelRequested — the first cancel is what got us here.
  if (p.quarantinedOrder && (pair.mode === 'STOPPING' || pair.mode === 'HALTED')) {
    return { type: 'cancel', order: p.quarantinedOrder };
  }

  // FREEZE: never PLACE (acquire/hedge) while any order's fate is unresolved —
  // only cancels (above) bypass it.
  if (p.anyPending) return { type: 'idle', reason: 'frozen: order in doubt' };
  if (p.anyQuarantined) return { type: 'idle', reason: 'frozen: unclassifiable venue status' };

  // ---- level-triggered mode edits ----
  // The venue-cancel STOP outranks the deadline: a user who killed the maker on
  // the exchange (possibly during an outage that crossed deadlineAt) said STOP —
  // converting would market-buy the full remainder against an explicit relinquish.
  if (
    pair.mode === 'OPENING' &&
    m?.state === 'CLOSED' &&
    // 'cancelled' means a HUMAN cancelled it on the venue: the loop encodes a
    // venue kill of an order that never rested as 'venue-cancel-unrested' and a
    // labelled would-cross POC as 'poc-reject', never 'cancelled'.
    m.closeReason === 'cancelled' &&
    !m.cancelRequested
  ) {
    return {
      type: 'setMode',
      mode: 'STOPPING',
      reason: 'maker canceled on venue = STOP',
      ...(pair.a.reduceOnly
        ? { alert: `The resting close order on ${pair.a.contract} was cancelled on the venue. The close stopped with the rest still open.` }
        : {}),
    };
  }
  if (pair.mode === 'OPENING' && pair.deadlineAt !== null && now >= pair.deadlineAt) {
    return { type: 'setMode', mode: 'CONVERTING', reason: 'maker timeout' };
  }
  // A hedge wall halts only the ACQUIRING modes: STOPPING already cancels the
  // maker and stops acquisition, so re-halting it would swallow a user STOP
  // (stop-on-HALTED must stick; the wall stays visible via the streak alert).
  if (
    pair.hedgeRejectStreak >= TUNING.HEDGE_REJECT_HALT &&
    (pair.mode === 'OPENING' || pair.mode === 'CONVERTING')
  ) {
    return {
      type: 'setMode',
      mode: 'HALTED',
      reason: 'persistent hedge wall',
      haltReason: `hedge failed ${pair.hedgeRejectStreak}x — stopped acquiring unhedgeable exposure`,
      haltKind: isRefusedForMargin(p.lastHedge) ? 'hedge-margin' : undefined,
    };
  }

  // ---- hedge catch-up: priority 1 in every live mode (slow retries in HALTED).
  // hedgeSized: >0n = submit now; 0n = provably unsubmittable (dust); null =
  // cannot size safely (min-notional needs a reference price we don't have).
  // Single-leg deals (no B) have no hedge obligation by definition: 0n.
  // On backoff/null we still FALL THROUGH: a STOPPING/HALTED maker cancel must
  // never wait on the hedge leg, and every branch that could WIDEN the gap
  // gates on `hedgeOwed` itself, so the obligation is never lost.
  const hedgeSized = pair.b ? sizeFor(fx(p.unhedged), pair.b, ctx.refB) : FX_ZERO;
  const hedgeOwed =
    pair.b !== null && (hedgeSized === null ? fx(p.unhedged) >= fx(pair.b.lot) : hedgeSized > FX_ZERO);
  // A reduce-only hedge refused this many times while stopping has no position
  // left to reduce. Retrying cannot succeed, so the STOPPING branch finishes
  // the deal and names what is left (see TUNING.STOP_HEDGE_GIVE_UP).
  const hedgeGaveUp =
    pair.mode === 'STOPPING' &&
    pair.b?.reduceOnly === true &&
    pair.hedgeRejectStreak >= TUNING.STOP_HEDGE_GIVE_UP &&
    p.hedgeReduceOnlyRefusals >= TUNING.STOP_HEDGE_GIVE_UP;
  const hedgeEnded =
    pair.mode === 'STOPPING' &&
    pair.haltKind === 'final-stop' &&
    (pair.hedgeNotBefore === HEDGE_HELD ||
      p.hedgeMisses >= TUNING.HEDGE_REJECT_HALT ||
      pair.hedgeRejectStreak >= TUNING.STOP_HEDGE_GIVE_UP);
  if (!hedgeGaveUp && !hedgeEnded && now >= pair.hedgeNotBefore && hedgeSized !== null && hedgeSized > FX_ZERO && pair.b) {
    if (pair.a.reduceOnly === true && pair.b.contract === pair.a.contract && m?.state === 'OPEN') {
      return { type: 'cancel', order: m };
    }
    // Taker legs are pure MARKET IOC. The venue crosses within ITS OWN price-
    // limit band (measured against its mark), which IS the slippage protection;
    // a book-mid-derived LIMIT band can't reliably stay inside that venue band
    // and gets price-limit-rejected, blocking the fill. Reduce-only can't flip.
    // The order is capped at maxClip: one large maker fill must not go out as
    // one market order that walks the whole hedge book. The rest follows on the
    // next ticks. A cap below the leg's minimum falls back to the full size.
    const capped = sizeFor(fxMin(fx(p.unhedged), fx(ctx.maxClip)), pair.b, ctx.refB);
    const qty = capped !== null && capped > FX_ZERO ? capped : hedgeSized;
    return { type: 'place', leg: 'B', kind: 'taker', tif: 'ioc', qty: fxStr(qty) };
  }

  switch (pair.mode) {
    case 'HALTED':
      // Stop acquiring exposure that cannot be hedged: the maker must not rest.
      if (m && m.state === 'OPEN') return cancelOrWait(m);
      return { type: 'idle', reason: 'halted — awaiting operator' };

    case 'STOPPING': {
      if (m && m.state === 'OPEN') return cancelOrWait(m);
      if (hedgeGaveUp && pair.b) {
        if (!p.allSettled) return { type: 'idle', reason: 'waiting for orders to settle' };
        const why = `hedge leg refused ${p.hedgeReduceOnlyRefusals} times — its position may already be closed`;
        return {
          type: 'finish',
          report: report(pair, p, `${pair.haltReason ?? 'stopped'} (${why}; unhedged ${p.unhedged})`),
          alert: `The close stopped: ${pair.b.contract} refused ${p.hedgeReduceOnlyRefusals} reduce-only orders in a row, so its position may already be closed. Check both legs on Gate.`,
        };
      }
      if (hedgeEnded && hedgeSized !== FX_ZERO) {
        if (!p.allSettled) return { type: 'idle', reason: 'waiting for orders to settle' };
        return { type: 'finish', report: report(pair, p, pair.haltReason ?? 'stopped'), alert: HEDGE_WALL_ALERT };
      }
      return finishIfSettled(pair, p, pair.haltReason ?? 'stopped', hedgeSized);
    }

    case 'CONVERTING': {
      if (m && m.state === 'OPEN') return cancelOrWait(m);
      // A-leg failure budget: repeated zero-progress clip terminals (definite
      // rejects — e.g. REDUCE_ONLY when the position vanished, margin walls —
      // or persistent banded whiffs) must TERMINATE the deal honestly, not
      // retry forever. Mirrors OPENING's POC budget; the loop bumps pocRejects
      // on every zero-fill A-leg terminal and resets it on any A-leg fill.
      if (pair.pocRejects >= TUNING.MAX_POC_REJECTS) {
        const why = 'A-leg failing repeatedly (position gone, venue wall, or persistent whiffs) — stopped honestly';
        return { type: 'setMode', mode: 'STOPPING', reason: why, haltReason: why };
      }
      // Hedge-first gating: never widen the unhedged gap while a hedge is owed
      // (or while we cannot prove it isn't).
      if (hedgeOwed) return { type: 'idle', reason: 'convert paused: hedge owed first' };
      if (now < pair.makerNotBefore) return { type: 'idle', reason: 'clip backoff' };
      if (deferMaker) return null;
      const clip = convertingClipQty(pair, p, ctx.refA, ctx.maxClip);
      if (clip === null) return { type: 'idle', reason: 'clip deferred: no reference price' };
      if (clip > FX_ZERO) {
        if (pair.entryFloorBp != null && pair.b &&
          entrySpreadBelowFloor(pair.a.side, ctx.entryQuoteA, ctx.entryQuoteB, pair.entryFloorBp)) {
          return { type: 'idle', reason: ENTRY_TAKER_PAUSE_REASON };
        }
        // With a band set (closes carry the user's slippage as clipBandBp) the
        // clip is a MARKETABLE LIMIT at ref·(1 ± band) — this is what the close
        // UI promises verbatim: "a reduce-only IOC limit at mid ± slippage".
        // The band is priced off the leg venue's book mid, as that UI promises.
        // The venue's own price-limit band is measured from its mark, so a user
        // band wider than the venue's, or a mid far from mark in a crash, draws
        // a reject that counts toward MAX_POC_REJECTS and stops the close
        // honestly. clipBandPrice rounds BUY down / SELL up so the fill can
        // never be worse than the band.
        // Without a band (opens) it stays a plain MARKET IOC and the venue's own
        // band is the cap. A banded clip that whiffs is already accounted for:
        // bumpClipWall counts zero-progress terminals and decide() stops the
        // deal honestly at MAX_POC_REJECTS rather than retrying forever.
        if (pair.clipBandBp !== null) {
          // '0' is the loop's "not fetched" sentinel, not a price.
          const ref = ctx.refA && ctx.refA !== '0' ? ctx.refA : null;
          // Never fall back to an unpriced MARKET here: the user set a cap, and
          // silently ignoring it is exactly the bug this branch exists to fix.
          // Defer like the min-notional path above and retry next tick.
          if (ref === null) {
            return { type: 'idle', reason: 'clip deferred: no reference price for the slippage band' };
          }
          return {
            type: 'place',
            leg: 'A',
            kind: 'taker',
            tif: 'ioc',
            qty: fxStr(clip),
            price: clipBandPrice(ref, pair.a, pair.clipBandBp),
          };
        }
        return { type: 'place', leg: 'A', kind: 'taker', tif: 'ioc', qty: fxStr(clip) };
      }
      return finishIfSettled(pair, p, 'converted', hedgeSized);
    }

    case 'OPENING': {
      // An owed hedge with a missing reference cannot be sized.
      // Without this the maker kept re-placing for the full residual and leg A
      // filled to target while nothing hedged it. loop.ts counts the stall so
      // HALTED stays reachable.
      if (hedgeOwed && hedgeSized === null) {
        if (m && m.state === 'OPEN') return cancelOrWait(m);
        return { type: 'idle', reason: 'acquisition paused: hedge owed but cannot be sized (no reference price)' };
      }
      if (hedgeOwed && now < pair.hedgeNotBefore) {
        if (m && m.state === 'OPEN') return cancelOrWait(m);
        return { type: 'idle', reason: 'acquisition paused: hedge failed, waiting out its backoff' };
      }
      if ((pair.entryFloorBp != null || needsBestMakerQuote(pair)) && m?.state === 'OPEN' && m.cancelRequested) {
        return cancelOrWait(m);
      }
      if (isOpeningTargetSettled(pair, p)) {
        return finishIfSettled(pair, p, 'target reached', hedgeSized);
      }
      if (ctx.makerBackoff || inMakerBackoff(pair, p, now)) {
        return { type: 'idle', reason: 'maker backoff' };
      }
      if (deferMaker) return null;
      const makerPrice = makerIntentPrice(pair, ctx, now);
      const entryBlocked = pair.entryFloorBp != null && pair.b && fx(openingQuoteQty(pair, p)) > FX_ZERO &&
        entrySpreadBelowFloor(pair.a.side, makerPrice, ctx.entryQuoteB, pair.entryFloorBp);
      const restingEntryBlocked = !ctx.entryQuotePending && pair.entryFloorBp != null && pair.b && m?.state === 'OPEN' &&
        !ctx.entryQuoteDeferred &&
        entrySpreadBelowFloor(pair.a.side, m.price, ctx.entryQuoteB, pair.entryFloorBp);
      if (restingEntryBlocked && m?.state === 'OPEN') return { type: 'cancel', order: m, reprice: 'entry-floor' };
      if (m && m.state === 'OPEN') {
        // Re-peg is an intent edit: live maker price ≠ intent price → converge.
        if (pair.limitPrice !== null && m.price !== pair.limitPrice) {
          return cancelOrWait(m);
        }
        // ---- book-outage pause (ticket 04) --------------------------------
        // A 'best' deal whose book is CURTAILED neither places nor reprices.
        // How long the outage has lasted — and nothing else — decides the rest:
        //   - under BOOK_OUTAGE_CANCEL_MS: PRESERVE the resting maker. It can
        //     still fill, and the loop keeps observing it and hedging confirmed
        //     fills; a market-data blip alone must not discard its queue slot.
        //   - at/over the threshold: REQUEST its cancellation — but only where
        //     that is a safe, executable action, which is exactly what a
        //     non-null `ctx.bookOutageObservedAt` certifies. The loop sets it
        //     only when this tick issued a curtailed book lookup after its
        //     ORDER-status reads succeeded; if those reads failed, the WHOLE
        //     venue is unreachable, the cancel's own outcome would be unknown,
        //     and the freeze rules above own the tick — so nothing is emitted,
        //     guessed, or resent.
        // Duration grading is deliberately blind to the reprice cycle: this
        // branch sits ahead of the reprice block, so an outage beginning inside
        // a reprice cycle behaves identically to one beginning between cycles.
        // A cancel ALREADY initiated (an in-flight reprice cycle whose outcome is
        // unknown, or a crash between commit and wire) is confirmed idempotently
        // above without waiting on book quotes or consuming a second quota unit.
        const outageAt = ctx.bookOutageObservedAt;
        if (pair.pricePolicy === 'best' && ctx.bestA === null && outageAt !== null) {
          const startedAt = pair.bookOutageStartedAt > 0 ? pair.bookOutageStartedAt : outageAt;
          const outageMs = outageAt - startedAt;
          if (outageMs >= TUNING.BOOK_OUTAGE_CANCEL_MS) {
            return { type: 'cancel', order: m };
          }
          return {
            type: 'idle',
            reason: `book unavailable — quoting paused (${Math.floor(outageMs / 1000)}s)`,
          };
        }
        if (ctx.makerQuotePending) return { type: 'idle', reason: WAITING_MAKER_BOOK_REASON };
        if (ctx.entryQuotePending) return { type: 'idle', reason: WAITING_HEDGE_BOOK_REASON };
        // 'best' auto-reprice: a resting quote that has fallen at least
        // REPRICE_LAG_TICKS behind the CURRENT same-side best is canceled and
        // replaced, throttled by (a) at least REPRICE_MIN_INTERVAL_MS since the
        // last maker PLACEMENT and (b) remaining quota. Reached only AFTER the
        // hedge-first gates above, so a quote held back for the hedge is never
        // mistaken for a chase. Gated on a FRESH, VALID best: with no quotable
        // book there is nothing to chase, and a quote at/more aggressive than the
        // best (lag 0) is never canceled merely to follow the book. The cancel is
        // flagged `reprice` so the loop consumes exactly one quota unit at the
        // cancel-initiation boundary.
        if (pair.pricePolicy === 'best') {
          if (m.price !== null && ctx.bestA !== null && !entryBlocked) {
            const lag = lagTicks(m.price, ctx.bestA, pair.a);
            if (lag >= TUNING.REPRICE_LAG_TICKS && canBestAutoReprice(pair, now)) {
              return { type: 'cancel', order: m, reprice: 'best-quote' };
            }
          }
        }
        if (isRepegDue(pair, m, now, ctx.bestA)) return { type: 'cancel', order: m };
        return {
          type: 'idle',
          reason: ctx.entryQuoteDeferred && ctx.entryQuoteBFailure ? HEDGE_BOOK_RETRY_REASON : 'maker resting',
        };
      }
      // No live maker (fresh pair, POC reject, insta-cancel, or post-repeg-cancel).
      // 'best' takes the fresh bare same-side best and NOTHING else: unlike
      // 'touch' there is no `?? pair.limitPrice` fallback, because a 'best' deal
      // that has placed once always has a non-empty retained price, so a fallback
      // would make "no quotable book → place nothing" unreachable and re-seed the
      // book with a stale intent price. A 'best' deal must never be auto-quoted
      // from a retained 'fixed' price either (spec: auto-reprice never overrides
      // a user's explicit fixed price — that is handled by pricePolicy).
      const rawResidual = fx(p.residualA);
      if (rawResidual <= FX_ZERO) {
        return finishIfSettled(pair, p, 'target reached', hedgeSized);
      }
      const price = makerPrice;
      // Maker is a LIMIT order: its min-notional is checked at the placement price.
      const residual = price !== null ? sizeFor(rawResidual, pair.a, price) : null;
      if (residual !== null && residual <= FX_ZERO) {
        return finishIfSettled(pair, p, `target reached (unacquired sub-minimum residual ${p.residualA} on the maker leg)`, hedgeSized);
      }
      // 'best' post-only budget: quoting AT the same-side best puts the order at
      // the most easily-crossed position in the book, so a would-cross reject is
      // an expected book-jitter event, not a "the price is wrong" fault. When the
      // SEPARATE post-only budget is spent, CONVERT — cancel the quote and finish
      // the remainder with taker — rather than stop at honest partial fill. This
      // is the no-live-maker branch (after the target-reached check); CONVERTING
      // never reads this counter, so post-only rejects spent during OPENING
      // cannot cut off the conversion path. A non-'best' deal never carries the
      // counter, so it falls straight through to the old budget below.
      if (pair.pricePolicy === 'best' && pair.postOnlyRejects >= TUNING.MAX_POST_ONLY_REJECTS) {
        return {
          type: 'setMode',
          mode: 'CONVERTING',
          reason: `post-only quote rejected ${TUNING.MAX_POST_ONLY_REJECTS} times — completing the remainder at market`,
        };
      }
      if (pair.pocRejects >= TUNING.MAX_POC_REJECTS) {
        // The venue rejects a post-only order whose price would cross the book,
        // so the maker never rested. haltReason carries the cause into the
        // terminal report — STOPPING finishes with `haltReason ?? 'stopped'`,
        // and a bare "stopped" hides the one failure the user can immediately
        // fix (the modal keys its try-again guidance off this text).
        const openOrderCap = /MAX_ORDERS_ERROR/.test(p.makerOrder?.closeReason ?? '');
        const why = openOrderCap
          ? OPEN_ORDER_CAP_REASON
          : `the limit price kept crossing the market — the venue rejected the post-only maker ${TUNING.MAX_POC_REJECTS} times in a row`;
        // A close the trader asked for finishes at market rather than stopping
        // half done: the timeout would send the same market clips anyway.
        if (pair.a.reduceOnly && pair.deadlineAt !== null) {
          return {
            type: 'setMode',
            mode: 'CONVERTING',
            reason: `${why} — closing the rest at market`,
            haltReason: why,
            resetClipBudget: true,
            alert: openOrderCap
              ? `Gate refused the resting close order on ${pair.a.contract}: too many open orders on this market. Closing the rest at market.`
              : `The resting close order on ${pair.a.contract} kept crossing the market. Closing the rest at market.`,
          };
        }
        return { type: 'setMode', mode: 'STOPPING', reason: why, haltReason: why };
      }
      // A spent floor quota can never quote again; stop now so the trader re-opens with a lower floor
      // instead of a deal idling to its deadline while the spread is back above the floor.
      if (pair.entryFloorBp != null && pair.b && pair.entryFloorRepriceCount >= TUNING.MAX_ENTRY_FLOOR_REPRICE_CYCLES) {
        const why = `the entry spread fell below the ${pair.entryFloorBp} bp floor ${TUNING.MAX_ENTRY_FLOOR_REPRICE_CYCLES} times, canceling the maker each time — lower the floor and open again`;
        return { type: 'setMode', mode: 'STOPPING', reason: why, haltReason: why };
      }
      if (ctx.makerQuotePending) return { type: 'idle', reason: WAITING_MAKER_BOOK_REASON };
      if (ctx.entryQuotePending) return { type: 'idle', reason: WAITING_HEDGE_BOOK_REASON };
      if (entryBlocked) return { type: 'idle', reason: ENTRY_MAKER_PAUSE_REASON };
      if (pair.entryFloorBp != null && pair.b && m?.cancelRequested && now - pair.lastMakerPlacementAt < TUNING.ENTRY_FLOOR_RECOVERY_MS) {
        return { type: 'idle', reason: 'entry spread recovery: reprice interval' };
      }
      if (price === null || residual === null) {
        return { type: 'idle', reason: 'no price available — never place blind' };
      }
      return { type: 'place', leg: 'A', kind: 'maker', tif: 'poc', qty: fxStr(residual), price };
    }
  }
}
