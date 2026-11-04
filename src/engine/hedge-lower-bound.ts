/**
 * Skips the hedge book read before a hedge: the Maker leg's confirmed fill VWAP
 * is a lower-bound reference for the hedge leg's minNotional check ONLY — never a
 * price, limit or band. Same base on both legs (engine quantities are
 * venue-normalized base; LegSpec has no contract size), so cross-venue /
 * cross-quote drift is far below the 2x margin. Changing the multiple needs review.
 */
import { parseSymbol } from '../core/numbers';
import { sizeFor } from './decide';
import { fx, fxMul, FX_ZERO } from './fx';
import type { PairRow, Projection } from './types';

const MARGIN = 2n;

/** The bound to use as refB, or null = read the hedge book as before. */
export function hedgeLowerBound(pair: PairRow, p: Projection, makerAvg: string | null): string | null {
  const b = pair.b;
  if (!b || p.anyPending || p.anyQuarantined || makerAvg === null) return null;
  const min = fx(b.minNotional), avg = fx(makerAvg);
  if (min <= FX_ZERO || avg <= FX_ZERO) return null;
  if (parseSymbol(pair.a.contract).base !== parseSymbol(b.contract).base) return null;
  const qty = sizeFor(fx(p.unhedged), b, makerAvg); // floored to lot, minSize applied
  return qty !== null && qty > FX_ZERO && fxMul(qty, avg) >= MARGIN * min ? makerAvg : null;
}
