/**
 * The week's typical entry spread for a maker/hedge venue pair, priced the way
 * the funding preview prices one entry: the maker rests at its own-side touch,
 * the hedge walks the opposite book for the whole quantity (scenario `walk`),
 * and the gap is `entrySpreadBp`. A minute counts only when both venues were
 * sampled and the hedge book was deep enough.
 */
import { add, cmp, decimal, div, exact, sign, type Exact } from '../../../core/funding/exact';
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

const levels = (rows: Level[]): Array<[Exact, Exact]> | null => {
  const out: Array<[Exact, Exact]> = [];
  for (const [p, q] of rows) {
    const price = exact(p);
    const size = exact(q);
    if (!price || !size) return null;
    out.push([price, size]);
  }
  return out;
};

function spreadAt(maker: BookSample, hedge: BookSample, makerSide: Side, qty: Exact): Exact | null {
  const touch = makerSide === 'SELL' ? maker.asks[0]?.[0] : maker.bids[0]?.[0];
  const book = levels(makerSide === 'SELL' ? hedge.asks : hedge.bids);
  const hedgePrice = book && walk(book, qty);
  const bp = hedgePrice ? entrySpreadBp(makerSide, touch, decimal(hedgePrice)) : null;
  return bp === null ? null : exact(bp);
}

export function entrySpreadMedian(input: MedianInput): MedianResult {
  const start = input.nowMinute - WINDOW_MINUTES;
  const qty = exact(input.qty);
  if (!qty || sign(qty) <= 0) throw new Error(`entry-spread median: quantity must be positive, got ${input.qty}`);
  const hedge = new Map(input.hedge.filter((s) => s.minute > start).map((s) => [s.minute, s]));
  const spreads: Exact[] = [];
  for (const maker of input.maker) {
    const other = maker.minute > start && maker.minute <= input.nowMinute ? hedge.get(maker.minute) : undefined;
    const bp = other ? spreadAt(maker, other, input.makerSide, qty) : null;
    if (bp) spreads.push(bp);
  }
  const coverage = spreads.length / WINDOW_MINUTES;
  if (input.earliestMinute === null || input.earliestMinute > start + 1) return { status: 'none', reason: 'short-history', coverage };
  if (coverage < MIN_COVERAGE) return { status: 'none', reason: 'low-coverage', coverage };
  spreads.sort(cmp);
  const mid = spreads.length >> 1;
  const median = spreads.length % 2 ? spreads[mid]! : div(add(spreads[mid - 1]!, spreads[mid]!), { n: 2n, d: 1n });
  return { status: 'known', medianBp: decimal(median), coverage };
}

export interface MedianQuery { base: string; makerVenue: string; hedgeVenue: string; makerSide: Side; qty: string; nowMs: number }

/** The week's median for one maker/hedge venue pair, from the kept samples. */
export function readEntrySpreadMedian(store: Pick<BookSampleStore, 'read' | 'earliest'>, q: MedianQuery): MedianResult {
  const nowMinute = Math.floor(q.nowMs / 60_000);
  const since = nowMinute - WINDOW_MINUTES;
  const oldest = [store.earliest(q.makerVenue, q.base), store.earliest(q.hedgeVenue, q.base)];
  return entrySpreadMedian({
    maker: store.read(q.makerVenue, q.base, since), hedge: store.read(q.hedgeVenue, q.base, since),
    makerSide: q.makerSide, qty: q.qty, nowMinute,
    earliestMinute: oldest.includes(null) ? null : Math.max(...(oldest as number[])),
  });
}
