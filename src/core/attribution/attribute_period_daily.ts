/**
 * Daily slicing of a period-attribution dump (pure, no IO).
 *
 * The interval-direct `buildPeriodReport` stays authoritative for totals.
 * Each Taipei day reuses the same pure pieces the interval core uses —
 * book-row classification, Boros settlement pricing at the settlement hour,
 * `buildPeriodStrategyAndWeekly` fed the GLOBAL period context (all trades,
 * positions, slices, and the interval-wide Boros-coin set, so a funding
 * row's fixed/floating share is decided exactly as the interval decides
 * it), and `buildExecutionMetrics` on that day's rows/trades. Partitioning
 * every event into exactly one `(dayStart, dayEnd]` bucket makes the daily
 * four components and the strategy nets sum to the interval totals.
 *
 * One honest exception: internal-transfer bridge pairing runs per day, so
 * a pair straddling Taipei midnight is unpaired on both days while the
 * interval pairs it. The fee difference (≤5 USD per pair, the pairing
 * tolerance) is reported in `driftNotes`, never fudged away.
 */
import type { LedgerRow } from './attribute_carry_core';
import { buildPeriodReport } from './attribute_period_core';
import {
  STABLE,
  borosTokenInfo,
  classifyStatementType,
  dedupeBookRows,
  dedupeLedger,
  dedupeTrades,
  hourlyPriceAt,
  type PeriodBookRow,
  type PeriodDump,
  type PeriodReport,
  type PeriodStrategyRow,
  type PeriodTrade,
} from './attribute_period_types';
import { buildExecutionMetrics } from './attribute_period_bridge';
import { buildPeriodStrategyAndWeekly } from './attribute_period_split';

const DAY_SEC = 86_400;
const TAIPEI_OFFSET_SEC = 8 * 3600;

export interface DailyComponent {
  usd: number;
  byVenue: Array<{ venue: string; usd: number }>;
}

export interface DailyBorosPool {
  pool: string;
  tokenId: string;
  base: 'ETH' | 'BTC' | null;
  native: number;
  usdAtTime: number;
  usdAtEnd: number;
  usdAtNow: number;
  unknownPrice: boolean;
  events: number;
}

export interface DailyRow {
  /** Taipei calendar date `YYYY-MM-DD` this bucket mostly covers. */
  date: string;
  fromSec: number;
  toSec: number;
  /** True when the bucket does not span the whole Taipei calendar day. */
  partial: boolean;
  funding: DailyComponent;
  boros: { usdAtTime: number; pools: DailyBorosPool[] };
  tradingFee: DailyComponent;
  interest: DailyComponent;
  /** Core realized carry for the day: funding + Boros(at settlement hour) + fees + interest. */
  netUsd: number;
  excludedTransfers: number;
  byStrategy: PeriodStrategyRow[];
  strategyUnplaced: PeriodReport['strategyUnplaced'];
  strategyTotals: PeriodReport['strategyTotals'];
  economic: {
    /** Signed open/close basis of the day's futures trades (sell − buy notionals). */
    tradeBasisUsd: number;
    fxSpreadUsd: number;
    internalBridgeFeesUsd: number;
    /** Core net plus the three economic-layer items above. */
    netUsd: number;
  };
}

export interface DailyAttribution {
  /** Interval-direct report; authoritative for totals. */
  report: PeriodReport;
  days: DailyRow[];
  /** Daily-vs-interval classification drift, stated with both numbers. */
  driftNotes: string[];
}

/** Epoch second of the Taipei midnight starting the day containing `sec`. */
export function taipeiDayStartSec(sec: number): number {
  return Math.floor((sec + TAIPEI_OFFSET_SEC) / DAY_SEC) * DAY_SEC - TAIPEI_OFFSET_SEC;
}

/** Taipei calendar date `YYYY-MM-DD` containing `sec`. */
export function taipeiDateOfSec(sec: number): string {
  const d = new Date((sec + TAIPEI_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

interface DayBucket { startSec: number; endSec: number; date: string; partial: boolean }

function dayBuckets(fromSec: number, toSec: number): DayBucket[] {
  const buckets: DayBucket[] = [];
  let cursor = fromSec;
  while (cursor < toSec) {
    const dayStart = taipeiDayStartSec(cursor);
    const endSec = Math.min(dayStart + DAY_SEC, toSec);
    // The bucket is (cursor, endSec]; its calendar day is the day of endSec-1
    // (an event exactly at Taipei midnight closes the previous day).
    const labelDayStart = taipeiDayStartSec(endSec - 1);
    buckets.push({
      startSec: cursor,
      endSec,
      date: taipeiDateOfSec(endSec - 1),
      partial: cursor > labelDayStart || endSec < labelDayStart + DAY_SEC,
    });
    cursor = endSec;
  }
  return buckets;
}

const fmtUsd = (n: number) => (Object.is(Math.round(n * 100) / 100, -0) ? '0.00' : (Math.round(n * 100) / 100).toFixed(2));

/** Slice one collected dump into Taipei-day rows plus the interval-direct report. */
export function buildDailyAttribution(dump: PeriodDump): DailyAttribution {
  const report = buildPeriodReport(dump);
  const { fromSec, toSec } = dump;
  const bookRows = dedupeBookRows(dump.bookRows);
  const tradesAsc = dedupeTrades(dump.trades);
  const ledger: LedgerRow[] = dedupeLedger(dump.ledger);
  const ethHr = new Map(dump.hourlyPrices.ETH);
  const btcHr = new Map(dump.hourlyPrices.BTC);
  const priceMap = (base: 'ETH' | 'BTC') => (base === 'ETH' ? ethHr : btcHr);

  // Interval-wide Boros coins: the strategy split's residual rule ("fixed
  // when the coin had a Boros pool in-period") must stay the interval's.
  const periodBorosCoins = new Set<string>();
  for (const r of ledger) {
    const sec = Number(r.timeSec);
    if (!(sec > fromSec && sec <= toSec)) continue;
    const { base } = borosTokenInfo(r);
    if (base) periodBorosCoins.add(base);
  }

  const days: DailyRow[] = [];
  for (const bucket of dayBuckets(fromSec, toSec)) {
    const { startSec: windowStartSec, endSec: windowEndSec } = bucket;
    const windowStartMs = windowStartSec * 1000;
    const windowEndMs = windowEndSec * 1000;
    const windowRows: PeriodBookRow[] = [];
    const fundingByVenue = new Map<string, number>();
    const feesByVenue = new Map<string, number>();
    const interestByVenue = new Map<string, number>();
    let excludedTransfers = 0;
    for (const r of bookRows) {
      const t = Number(r.createTime);
      if (!(t > windowStartMs && t <= windowEndMs)) continue;
      windowRows.push(r);
      if (r.statementType === 'TRANSFER_IN' || r.statementType === 'TRANSFER_OUT') {
        excludedTransfers += 1;
        continue;
      }
      if (!STABLE.has(r.coin)) continue;
      const usd = Number(r.change);
      if (!Number.isFinite(usd)) continue;
      const venue = r.exchangeType || 'UNKNOWN';
      const component = classifyStatementType(r.statementType);
      if (component) {
        const target = component === 'funding' ? fundingByVenue : component === 'tradingFee' ? feesByVenue : interestByVenue;
        target.set(venue, (target.get(venue) ?? 0) + usd);
      }
    }
    const sumMap = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    const toEntries = (m: Map<string, number>) =>
      [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([venue, usd]) => ({ venue, usd }));
    const fundingUsd = sumMap(fundingByVenue);
    const tradingFeeUsd = sumMap(feesByVenue);
    const interestUsd = sumMap(interestByVenue);

    // Boros pools for the day, priced exactly as the interval core prices them.
    const poolsMap = new Map<string, Omit<DailyBorosPool, 'pool'> & { key: string }>();
    for (const r of ledger) {
      const sec = Number(r.timeSec);
      if (!(sec > windowStartSec && sec <= windowEndSec)) continue;
      const { tokenHex, base, suffix } = borosTokenInfo(r);
      const key = `${tokenHex}:${suffix}`;
      const cur = poolsMap.get(key) ?? {
        key, tokenId: tokenHex, base, native: 0, usdAtTime: 0, usdAtEnd: 0, usdAtNow: 0, unknownPrice: false, events: 0,
      };
      const amt = Number(r.settlementToken);
      cur.native += amt;
      cur.events += 1;
      if (!base) {
        cur.unknownPrice = true;
      } else {
        const pxTime = hourlyPriceAt(priceMap(base), sec);
        const pxEnd = report.prices.end[base];
        const pxNow = dump.spotNow[base];
        if (pxTime === null || pxEnd === null) cur.unknownPrice = true;
        cur.usdAtTime += amt * (pxTime ?? pxNow);
        cur.usdAtEnd += amt * (pxEnd ?? pxNow);
        cur.usdAtNow += amt * pxNow;
      }
      poolsMap.set(key, cur);
    }
    const borosPools: DailyBorosPool[] = [...poolsMap.values()].map((p) => ({
      pool: p.base ? `${p.base} cross` : `tokenId ${p.tokenId} (${p.key})`,
      tokenId: p.tokenId,
      base: p.base,
      native: p.native,
      usdAtTime: p.usdAtTime,
      usdAtEnd: p.usdAtEnd,
      usdAtNow: p.usdAtNow,
      unknownPrice: p.unknownPrice,
      events: p.events,
    }));
    const borosUsdAtTime = borosPools.reduce((a, p) => a + p.usdAtTime, 0);

    const windowTrades: PeriodTrade[] = tradesAsc.filter((t) => t.atMs > windowStartMs && t.atMs <= windowEndMs);
    const { byStrategy, strategyUnplaced, strategyTotals } = buildPeriodStrategyAndWeekly({
      fromSec: windowStartSec,
      toSec: windowEndSec,
      windowRows,
      windowTrades,
      allTradesAsc: tradesAsc,
      positions: dump.positions,
      historyPositions: dump.historyPositions,
      slices: dump.slices,
      ledger,
      borosPools,
      periodBorosCoins,
      tradingFeeUsd,
      ethHr,
      btcHr,
      spotNow: dump.spotNow,
      gaps: [],
    });

    const { execution } = buildExecutionMetrics({ windowRows, windowTrades, transfers: dump.transfers });
    const tradeBasisUsd = execution.byCoin.reduce((a, c) => a + (c.sellNotionalUsd - c.buyNotionalUsd), 0);
    const netUsd = fundingUsd + borosUsdAtTime + tradingFeeUsd + interestUsd;

    days.push({
      date: bucket.date,
      fromSec: windowStartSec,
      toSec: windowEndSec,
      partial: bucket.partial,
      funding: { usd: fundingUsd, byVenue: toEntries(fundingByVenue) },
      boros: { usdAtTime: borosUsdAtTime, pools: borosPools },
      tradingFee: { usd: tradingFeeUsd, byVenue: toEntries(feesByVenue) },
      interest: { usd: interestUsd, byVenue: toEntries(interestByVenue) },
      netUsd,
      excludedTransfers,
      byStrategy,
      strategyUnplaced,
      strategyTotals,
      economic: {
        tradeBasisUsd,
        fxSpreadUsd: execution.fxSpreadUsd,
        internalBridgeFeesUsd: execution.internalBridgeFeesUsd,
        netUsd: netUsd + tradeBasisUsd + execution.fxSpreadUsd + execution.internalBridgeFeesUsd,
      },
    });
  }

  const driftNotes: string[] = [];
  const drift = (label: string, dailySum: number, intervalUsd: number | null, note: string) => {
    if (intervalUsd === null) return;
    if (Math.abs(dailySum - intervalUsd) <= 1e-6) return;
    driftNotes.push(
      `${label}逐日合计 ${fmtUsd(dailySum)} USD 与区间直算 ${fmtUsd(intervalUsd)} USD 相差 ${fmtUsd(dailySum - intervalUsd)} USD（${note}；逐日与区间各自如实呈现，未静默修正）`,
    );
  };
  drift('内部桥接费', days.reduce((a, d) => a + d.economic.internalBridgeFeesUsd, 0),
    report.execution.internalBridgeFeesUsd, '跨午夜配对的分类差，每笔至多 5 USD');
  drift('换汇价差', days.reduce((a, d) => a + d.economic.fxSpreadUsd, 0),
    report.execution.fxSpreadUsd, '跨午夜 TRANSACTION 分组的分类差');
  drift('开平仓基差', days.reduce((a, d) => a + d.economic.tradeBasisUsd, 0),
    report.execution.totalTradeBasisUsd, '逐日与区间口径差');

  return { report, days, driftNotes };
}
