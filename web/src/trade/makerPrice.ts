import type { RestEstimate } from '../api/types';

/** The default maker resting price: one bid–ask gap BEHIND the touch (BUY at
 * bid − gap, SELL at ask + gap). Both edges sit on the venue tick so the offset
 * does too; toFixed re-round kills FP noise. Degenerate books (one-sided,
 * crossed, or an offset that would go non-positive) fall back to the plain
 * same-side touch. Mirrors the engine's venueGate.touch. */
export function restOffsetPrice(rest: RestEstimate, isBuy: boolean): number {
  const { bestBid: bid, bestAsk: ask } = rest;
  const touch = isBuy ? bid : ask;
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= bid) return touch;
  const px = isBuy ? 2 * bid - ask : 2 * ask - bid;
  return px > 0 ? Number(px.toFixed(12)) : touch;
}
