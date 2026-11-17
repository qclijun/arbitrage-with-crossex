import { cmp, decimal, div, exact, mul, sign, sub } from '../../core/funding/exact';

/** Shared by the confirmation form and server's omitted-floor default. */
export const ENTRY_FLOOR_OFFSET_BP = '2';
export const ENTRY_FLOOR_MIN_HEDGE_TICKS = 3n;

export interface HedgeTickContext {
  tick?: string | null;
  price?: string | null;
}

/** The offset below the better of the current spread and the pair's typical (median) one:
 * an entry never gives up more than the offset against either, and leaves at least
 * ENTRY_FLOOR_MIN_HEDGE_TICKS of hedge-leg tick room when hedge tick/price are known. */
export function defaultEntryFloorBp(
  spreadBp: string | null,
  medianBp: string | null = null,
  hedge?: HedgeTickContext,
): string | null {
  const spread = spreadBp === null ? null : exact(spreadBp);
  const median = medianBp === null ? null : exact(medianBp);
  const anchor = spread && median && cmp(median, spread) > 0 ? median : spread;
  if (!anchor) return null;
  let offset = exact(ENTRY_FLOOR_OFFSET_BP)!;
  const tick = hedge?.tick == null ? null : exact(hedge.tick);
  const price = hedge?.price == null ? null : exact(hedge.price);
  if (tick && price && sign(tick) > 0 && sign(price) > 0) {
    const threeTicksBp = div(mul(tick, { n: ENTRY_FLOOR_MIN_HEDGE_TICKS * 10_000n, d: 1n }), price);
    if (cmp(threeTicksBp, offset) > 0) offset = threeTicksBp;
  }
  // 2 decimals so the bound floor reads the same as what the form shows.
  return decimal(sub(anchor, offset), 2);
}
