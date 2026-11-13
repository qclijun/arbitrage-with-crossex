/**
 * The week's typical entry spread for a maker/hedge venue pair, priced the way
 * the funding preview prices one entry: the maker rests at its own-side touch,
 * the hedge walks the opposite book for the whole quantity (scenario `walk`),
 * and the gap is `entrySpreadBp`. A minute counts only when both venues were
 * sampled and the hedge book was deep enough.
 */
import { add, decimal, div, exact, sign, type Exact } from '../../../core/funding/exact';
import { walk, type Level } from '../../../core/funding/scenario';
import { entrySpreadBp } from '../../../engine/entry-spread';
import type { Side } from '../../../engine/types';
import type { BookSampleStore } from './store';

export const WINDOW_MINUTES = 7 * 24 * 60;
export const MIN_COVERAGE = 0.7;

/** One venue's book as sampled in one minute (`minute` = epoch ms / 60 000). */
export interface BookSample { minute: number; bids: Level[]; asks: Level[] }

export type MedianResult =
  | { status: 'known'; medianBp: string; coverage: number }
  | { status: 'none'; reason: 'short-history' | 'low-coverage'; coverage: number };

export interface MedianInput {
  maker: BookSample[];
  hedge: BookSample[];
  makerSide: Side;
  qty: string;
  nowMinute: number;
  /** The later of the two venues' oldest kept sample; null = one has none. */
  earliestMinute: number | null;
}

// Floats only rank the week: ~10 000 minutes per preview run on the trading loop's thread, and
// pricing each in bigints cost ~100 ms. The one or two middle minutes are then priced again
// exactly, by the preview's own `walk` and `entrySpreadBp`, so the median is an exact spread.
const DEPTH_SLACK = 1e-12;

/** `walk` in floats: the average price for the whole quantity, null past the book's depth or on a bad level. */
function walkFloat(rows: Level[], qty: number): number | null {
  let remaining = qty;
  let cost = 0;
  for (const [p, q] of rows) {
    const price = Number(p);
    const size = Number(q);
    if (!(price > 0) || !(size > 0)) return null;
    const take = Math.min(remaining, size);
    cost += take * price;
    remaining -= take;
    if (remaining <= qty * DEPTH_SLACK) return cost / (qty - remaining);
  }
  return null;
}

/** `entrySpreadBp` in floats, for ranking only. */
function roughSpread(maker: BookSample, hedge: BookSample, makerSide: Side, qty: number): number | null {
  const touch = Number(makerSide === 'SELL' ? maker.asks[0]?.[0] : maker.bids[0]?.[0]);
  const hedgePrice = walkFloat(makerSide === 'SELL' ? hedge.asks : hedge.bids, qty);
  if (!(touch > 0) || hedgePrice === null || !(hedgePrice > 0)) return null;
  return ((makerSide === 'SELL' ? touch - hedgePrice : hedgePrice - touch) * 10_000) / hedgePrice;
}

/** The preview's pricing of one minute: the maker's own-side touch against the hedge walked for `qty`. */
function exactSpread(maker: BookSample, hedge: BookSample, makerSide: Side, qty: Exact): Exact | null {
  const touch = makerSide === 'SELL' ? maker.asks[0]?.[0] : maker.bids[0]?.[0];
  const levels: Array<[Exact, Exact]> = [];
  for (const [p, q] of makerSide === 'SELL' ? hedge.asks : hedge.bids) {
    const price = exact(p);
    const size = exact(q);
    if (!price || !size || sign(price) <= 0 || sign(size) <= 0) return null;
    levels.push([price, size]);
  }
  const hedgePrice = walk(levels, qty);
  const bp = hedgePrice ? entrySpreadBp(makerSide, touch, decimal(hedgePrice)) : null;
  return bp === null ? null : exact(bp);
}

export function entrySpreadMedian(input: MedianInput): MedianResult {
  const start = input.nowMinute - WINDOW_MINUTES;
  const qty = exact(input.qty);
  if (!qty || sign(qty) <= 0) throw new Error(`entry-spread median: quantity must be positive, got ${input.qty}`);
  const size = Number(input.qty);
  const hedge = new Map(input.hedge.filter((s) => s.minute > start).map((s) => [s.minute, s]));
  const ranked: Array<{ bp: number; maker: BookSample; hedge: BookSample }> = [];
  for (const maker of input.maker) {
    const other = maker.minute > start && maker.minute <= input.nowMinute ? hedge.get(maker.minute) : undefined;
    const bp = other ? roughSpread(maker, other, input.makerSide, size) : null;
    if (other && bp !== null && Number.isFinite(bp)) ranked.push({ bp, maker, hedge: other });
  }
  if (input.earliestMinute === null || input.earliestMinute > start + 1) {
    return { status: 'none', reason: 'short-history', coverage: ranked.length / WINDOW_MINUTES };
  }
  ranked.sort((a, b) => a.bp - b.bp);
  for (;;) {
    const coverage = ranked.length / WINDOW_MINUTES;
    if (coverage < MIN_COVERAGE) return { status: 'none', reason: 'low-coverage', coverage };
    const mid = ranked.length >> 1;
    const picks = ranked.length % 2 ? [mid] : [mid - 1, mid];
    const values = picks.map((i) => exactSpread(ranked[i]!.maker, ranked[i]!.hedge, input.makerSide, qty));
    // Only a book within float slack of the size can pass the rough walk and fail the exact one: drop it.
    const bad = values.findIndex((v) => v === null);
    if (bad >= 0) {
      ranked.splice(picks[bad]!, 1);
      continue;
    }
    const median = values.length === 1 ? values[0]! : div(add(values[0]!, values[1]!), { n: 2n, d: 1n });
    return { status: 'known', medianBp: decimal(median), coverage };
  }
}

/** A pair's samples for the window ending now: everything the median needs but the side and size. */
export type SpreadHistory = Omit<MedianInput, 'makerSide' | 'qty'>;

/** None, unreadable, or not yet a week: a preview without a median falls back to its own spread. */
export type EntryMedian = MedianResult | { status: 'none'; reason: 'unavailable'; coverage: null };

export const NO_MEDIAN: EntryMedian = { status: 'none', reason: 'unavailable', coverage: null };

export function readSpreadHistory(store: Pick<BookSampleStore, 'read' | 'earliest'>,
  q: { base: string; makerVenue: string; hedgeVenue: string; nowMs: number }): SpreadHistory {
  const nowMinute = Math.floor(q.nowMs / 60_000);
  const since = nowMinute - WINDOW_MINUTES;
  const oldest = [store.earliest(q.makerVenue, q.base), store.earliest(q.hedgeVenue, q.base)];
  return {
    maker: store.read(q.makerVenue, q.base, since), hedge: store.read(q.hedgeVenue, q.base, since), nowMinute,
    earliestMinute: oldest.includes(null) ? null : Math.max(...(oldest as number[])),
  };
}

/** The median for one preview; a size it cannot price is no median, never a failed preview. */
export function entryMedianOf(history: SpreadHistory | null | undefined, makerSide: Side, qty: string | null): EntryMedian {
  if (!history || qty === null) return NO_MEDIAN;
  try {
    return entrySpreadMedian({ ...history, makerSide, qty });
  } catch {
    return NO_MEDIAN;
  }
}
