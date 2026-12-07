/** Exact entry spread comparison: prices and the floor never pass through Number. */
import { cmp, decimal, div, exact, mul, sign, sub } from '../core/funding/exact';
import { fx, fxFloorToStep, fxStr } from './fx';
import type { DecideCtx } from './decide-context';
import type { PairRow, Projection, Side } from './types';

export const ENTRY_MAKER_PAUSE_REASON = '入场价差超出下限，暂停挂单';
export const ENTRY_TAKER_PAUSE_REASON = '入场价差超出下限，暂停转 taker';

export function isEntrySpreadPauseReason(reason: string | undefined): reason is typeof ENTRY_MAKER_PAUSE_REASON | typeof ENTRY_TAKER_PAUSE_REASON {
  return reason === ENTRY_MAKER_PAUSE_REASON || reason === ENTRY_TAKER_PAUSE_REASON;
}

/** New placements use the prescribed intent quote, independently of a resting order. */
export function makerIntentPrice(pair: PairRow, ctx: Pick<DecideCtx, 'bestA' | 'touchA'>, now: number): string | null {
  if (pair.pricePolicy === 'best') return ctx.bestA;
  // 'touch' with a re-peg distance follows the bare best; a refused re-peg holds the limit until repegNotBefore.
  if (pair.pricePolicy !== 'touch' || now < pair.repegNotBefore) return pair.limitPrice;
  return (pair.repegBehindBp == null ? ctx.touchA : ctx.bestA) ?? pair.limitPrice;
}

/** Signed opening basis in bp; B is always the hedge-price denominator. */
export function entrySpreadBp(
  aSide: Side, priceA: string | null | undefined, priceB: string | null | undefined,
): string | null {
  const a = priceA == null ? null : exact(priceA);
  const b = priceB == null ? null : exact(priceB);
  if (!a || !b || sign(a) <= 0 || sign(b) <= 0) return null;
  return decimal(div(mul(aSide === 'SELL' ? sub(a, b) : sub(b, a), { n: 10000n, d: 1n }), b));
}

export function entrySpreadBelowFloor(
  aSide: Side, priceA: string | null | undefined, priceB: string | null | undefined, floorBp: string,
): boolean {
  const a = priceA == null ? null : exact(priceA);
  const b = priceB == null ? null : exact(priceB);
  const floor = exact(floorBp);
  if (!a || !b || !floor || sign(a) <= 0 || sign(b) <= 0) return true;
  const spread = aSide === 'SELL' ? sub(a, b) : sub(b, a);
  return cmp(mul(spread, { n: 10000n, d: 1n }), mul(floor, b)) < 0;
}

/** Reservations make residualA zero while a maker rests; quote its unfilled size. */
export function openingQuoteQty(pair: PairRow, p: Projection): string {
  const maker = p.makerOrder;
  const residual = fxFloorToStep(fx(p.residualA), fx(pair.a.lot));
  return maker && (maker.state === 'OPEN' || maker.state === 'PENDING')
    ? fxStr(fx(maker.qty) - fx(maker.cumQty)) : fxStr(residual < fx(pair.a.minSize) ? 0n : residual);
}
