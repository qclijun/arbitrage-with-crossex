/** Exact entry spread comparison: prices and the floor never pass through Number. */
import { cmp, exact, mul, sign, sub } from '../core/funding/exact';
import { fx, fxFloorToStep, fxStr } from './fx';
import type { PairRow, Projection, Side } from './types';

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
