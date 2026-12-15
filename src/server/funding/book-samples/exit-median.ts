/**
 * Read-only 7d exit spread medians & 24h per-contract spread/mid stats from
 * `book-samples.sqlite`, aligning with `screen_market.py`.
 */
import type { Level } from '../../../core/funding/scenario';
import type { Side } from '../../../engine/types';
import { isSampledBook } from './index';
import type { BookSample } from './median';
import type { BookSampleStore } from './store';

const EXIT_WINDOW_MINUTES = 7 * 24 * 60;
const DAY_MINUTES = 24 * 60;
const MIN_MATCHED_MINUTES = 10;
const DEPTH_SLACK = 1e-12;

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

function median(values: number[]): number | null {
  if (values.length < MIN_MATCHED_MINUTES) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface PairExitMedian7d {
  closeMakerExit7dMedBp: string | null;
  closeBothTaker7dMedBp: string | null;
  minutes: number;
}

export function readPairExitMedian7d(
  store: Pick<BookSampleStore, 'read'> | undefined,
  q: {
    base: string;
    shortVenue: string;
    shortQuote: string;
    longVenue: string;
    longQuote: string;
    makerSide: 'short' | 'long';
    qty: string;
    nowMs: number;
  },
): PairExitMedian7d | null {
  if (!store) return null;
  if (!isSampledBook(q.shortVenue, q.shortQuote) || !isSampledBook(q.longVenue, q.longQuote)) return null;
  const qty = Number(q.qty);
  if (!(qty > 0)) return null;

  const nowMinute = Math.floor(q.nowMs / 60_000);
  const since = nowMinute - EXIT_WINDOW_MINUTES;
  const rawShort = store.read(q.shortVenue, q.base, q.shortQuote, since);
  const rawLong = store.read(q.longVenue, q.base, q.longQuote, since);
  const downsample = rawShort.length > 2000;
  const shortRows = downsample ? rawShort.filter((r) => r.minute % 10 === 0) : rawShort;
  const longRows = downsample ? rawLong.filter((r) => r.minute % 10 === 0) : rawLong;
  const longByMin = new Map<number, BookSample>(longRows.map((r) => [r.minute, r]));

  const closeMk: number[] = [];
  const closeTt: number[] = [];
  for (const s of shortRows) {
    const l = longByMin.get(s.minute);
    if (!l || !s.bids.length || !s.asks.length || !l.bids.length || !l.asks.length) continue;
    const sb0 = Number(s.bids[0]![0]);
    const la0 = Number(l.asks[0]![0]);
    const lSell = walkFloat(l.bids, qty);
    const sBuy = walkFloat(s.asks, qty);
    if (lSell && sBuy && sBuy > 0) {
      closeTt.push(((lSell - sBuy) / sBuy) * 10_000);
    }
    if (q.makerSide === 'short') {
      if (lSell && sb0 > 0) closeMk.push(((lSell - sb0) / sb0) * 10_000);
    } else if (sBuy && la0 > 0 && sBuy > 0) {
      closeMk.push(((la0 - sBuy) / sBuy) * 10_000);
    }
  }

  const mkMed = median(closeMk);
  const ttMed = median(closeTt);
  if (mkMed === null && ttMed === null) return null;
  return {
    closeMakerExit7dMedBp: mkMed === null ? null : mkMed.toFixed(4),
    closeBothTaker7dMedBp: ttMed === null ? null : ttMed.toFixed(4),
    minutes: Math.max(closeMk.length, closeTt.length),
  };
}

export interface ContractBookStats24h {
  medBidAskBp: string;
  medMidUsd: string;
  minutes: number;
}

export function readContractBookStats24h(
  store: Pick<BookSampleStore, 'read'> | undefined,
  q: { venue: string; base: string; quote: string; nowMs: number },
): ContractBookStats24h | null {
  if (!store || !isSampledBook(q.venue, q.quote)) return null;
  const nowMinute = Math.floor(q.nowMs / 60_000);
  const rows = store.read(q.venue, q.base, q.quote, nowMinute - DAY_MINUTES);
  const spreads: number[] = [];
  const mids: number[] = [];
  for (const r of rows) {
    const bid = Number(r.bids[0]?.[0]);
    const ask = Number(r.asks[0]?.[0]);
    if (!(bid > 0) || !(ask > 0) || bid > ask) continue;
    const mid = (bid + ask) / 2;
    spreads.push(((ask - bid) / mid) * 10_000);
    mids.push(mid);
  }
  const medSpread = median(spreads);
  const medMid = median(mids);
  if (medSpread === null || medMid === null) return null;
  return {
    medBidAskBp: medSpread.toFixed(4),
    medMidUsd: medMid.toFixed(6),
    minutes: spreads.length,
  };
}

/** Order side of deal leg A when `makerSide` is resting in `entrySpreadMedian`. */
export const makerOrderSide = (side: 'short' | 'long', isClose: boolean): Side =>
  isClose ? (side === 'short' ? 'BUY' : 'SELL') : (side === 'short' ? 'SELL' : 'BUY');
