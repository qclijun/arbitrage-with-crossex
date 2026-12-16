import type { LedgerRow } from './attribute_carry_core';
import { coinOfSymbol, type SpreadKind, type StrategySliceLeg } from './strategy_split';
import {
  STABLE,
  UNPLACED,
  borosTokenInfo,
  hourlyPriceAt,
  type HistoryPositionRef,
  type PeriodBookRow,
  type PeriodPosition,
  type PeriodReport,
  type PeriodStrategyRow,
  type PeriodTrade,
  type PeriodWeekRow,
} from './attribute_period_types';

const BOOKING_LAG_MS = 5_000;

function taipeiDayLabel(sec: number): string {
  const d = new Date(sec * 1000 + 8 * 3600 * 1000);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

function legQtyAt(leg: StrategySliceLeg, ms: number): number {
  if (leg.events) {
    return Math.max(0, leg.events.reduce((sum, e) => (e.ms <= ms ? sum + e.delta : sum), 0));
  }
  return leg.createdAtSec * 1000 <= ms ? leg.qty : 0;
}

/** Reconstruct historical fixed/floating coin buckets and weekly carry rollups. */
export function buildPeriodStrategyAndWeekly(input: {
  fromSec: number;
  toSec: number;
  windowRows: PeriodBookRow[];
  windowTrades: PeriodTrade[];
  allTradesAsc: PeriodTrade[];
  positions: PeriodPosition[];
  historyPositions: HistoryPositionRef[];
  slices: StrategySliceLeg[];
  ledger: LedgerRow[];
  borosPools: PeriodReport['boros']['pools'];
  periodBorosCoins: ReadonlySet<string>;
  tradingFeeUsd: number;
  ethHr: ReadonlyMap<number, number>;
  btcHr: ReadonlyMap<number, number>;
  spotNow: { ETH: number; BTC: number };
  gaps: string[];
}) {
  const {
    fromSec, toSec, windowRows, windowTrades, allTradesAsc, positions, historyPositions,
    slices, ledger, borosPools, periodBorosCoins, tradingFeeUsd, ethHr, btcHr, spotNow, gaps,
  } = input;

  const posRefMap = new Map<string, { symbol: string; side: 'long' | 'short'; coin: string | null }>();
  for (const hp of historyPositions) {
    posRefMap.set(hp.positionId, { symbol: hp.symbol, side: hp.side, coin: coinOfSymbol(hp.symbol) });
  }
  const liveLong = new Map<string, number>();
  const liveShort = new Map<string, number>();
  for (const p of positions) {
    const side: 'long' | 'short' = p.qty < 0 ? 'short' : 'long';
    posRefMap.set(p.positionId, { symbol: p.symbol, side, coin: coinOfSymbol(p.symbol) });
    if (p.qty > 0) liveLong.set(p.symbol, (liveLong.get(p.symbol) ?? 0) + p.qty);
    else if (p.qty < 0) liveShort.set(p.symbol, (liveShort.get(p.symbol) ?? 0) + Math.abs(p.qty));
  }

  const tradesBySymDesc = new Map<string, PeriodTrade[]>();
  for (let i = allTradesAsc.length - 1; i >= 0; i -= 1) {
    const t = allTradesAsc[i];
    if (!t.symbol.includes('_FUTURE_')) continue;
    const arr = tradesBySymDesc.get(t.symbol) ?? [];
    arr.push(t);
    tradesBySymDesc.set(t.symbol, arr);
  }

  const venueQtyAt = (symbol: string, side: 'long' | 'short', ms: number): number => {
    let longQ = liveLong.get(symbol) ?? 0;
    let shortQ = liveShort.get(symbol) ?? 0;
    let signed = longQ - shortQ;
    let hasDual = false;
    for (const t of tradesBySymDesc.get(symbol) ?? []) {
      if (t.atMs <= ms) break;
      if (t.positionSide === 'LONG') {
        hasDual = true;
        longQ -= t.side === 'BUY' ? t.qty : -t.qty;
      } else if (t.positionSide === 'SHORT') {
        hasDual = true;
        shortQ -= t.side === 'SELL' ? t.qty : -t.qty;
      } else {
        signed -= t.side === 'BUY' ? t.qty : -t.qty;
      }
    }
    if (hasDual) return side === 'long' ? Math.max(0, longQ) : Math.max(0, shortQ);
    return side === 'long' ? Math.max(0, signed) : Math.max(0, -signed);
  };

  const sliceLegsByKey = new Map<string, StrategySliceLeg[]>();
  for (const leg of slices) {
    const key = `${leg.contract}|${leg.side}`;
    sliceLegsByKey.set(key, [...(sliceLegsByKey.get(key) ?? []), leg]);
  }
  const floatingAt = (symbol: string, side: 'long' | 'short', ms: number) =>
    (sliceLegsByKey.get(`${symbol}|${side}`) ?? []).reduce((s, l) => s + legQtyAt(l, ms), 0);

  const stratBuckets = new Map<string, { base: string; kind: SpreadKind; funding: number; boros: number; fee: number }>();
  const getStrat = (base: string, kind: SpreadKind) => {
    const k = `${base}|${kind}`;
    const found = stratBuckets.get(k) ?? { base, kind, funding: 0, boros: 0, fee: 0 };
    stratBuckets.set(k, found);
    return found;
  };
  const residualFor = (coin: string | null): SpreadKind => (coin && periodBorosCoins.has(coin) ? 'fixed' : 'unknown');

  for (const r of windowRows) {
    if (!r.statementType.startsWith('FUNDING') || !STABLE.has(r.coin)) continue;
    const usd = Number(r.change);
    if (!Number.isFinite(usd)) continue;
    const pid = String(r.businessId ?? '').split('_')[0];
    const ref = posRefMap.get(pid);
    if (!ref) {
      getStrat(UNPLACED, 'unknown').funding += usd;
      continue;
    }
    const t = Number(r.createTime);
    const fQty = floatingAt(ref.symbol, ref.side, t);
    const vQty = Math.max(venueQtyAt(ref.symbol, ref.side, t), fQty);
    const share = vQty > 0 ? Math.min(1, fQty / vQty) : 0;
    if (share > 0) getStrat(ref.coin ?? UNPLACED, 'floating').funding += usd * share;
    if (1 - share > 1e-12) getStrat(ref.coin ?? UNPLACED, residualFor(ref.coin)).funding += usd * (1 - share);
  }
  for (const p of borosPools) {
    getStrat(p.base ?? UNPLACED, 'fixed').boros += p.usdAtTime;
  }

  const feeTrades = windowTrades.filter((t) => t.feeUsd !== 0);
  const fillsFeeTotal = feeTrades.reduce((a, t) => a + Math.abs(t.feeUsd), 0);
  if (Math.abs(fillsFeeTotal + tradingFeeUsd) > 0.5) {
    gaps.push(`成交流水手续费合计 ${fillsFeeTotal.toFixed(2)} 与账本 ${tradingFeeUsd.toFixed(2)} 差超 0.5 USD`);
  }
  for (const t of feeTrades) {
    const feeAbs = Math.abs(t.feeUsd);
    const matched = (['short', 'long'] as const)
      .map((side) => {
        const moved = (sliceLegsByKey.get(`${t.symbol}|${side}`) ?? [])
          .flatMap((leg) => leg.events ?? [])
          .filter((e) => Math.abs(e.ms - t.atMs) <= BOOKING_LAG_MS)
          .reduce((sum, e) => sum + e.delta, 0);
        return { side, moved };
      })
      .filter((m) => m.moved !== 0 && (t.qty <= 0 || Math.abs(m.moved) >= t.qty / 2))
      .sort((a, b) => Math.abs(Math.abs(b.moved) - t.qty) - Math.abs(Math.abs(a.moved) - t.qty))[0];

    let fShare: number;
    if (matched) {
      if (matched.moved < 0) {
        const before = floatingAt(t.symbol, matched.side, t.atMs - BOOKING_LAG_MS);
        fShare = t.qty > 0 ? Math.min(1, Math.min(before, Math.abs(matched.moved)) / t.qty) : 1;
      } else {
        fShare = t.qty > 0 ? Math.min(1, Math.min(t.qty, matched.moved) / t.qty) : 1;
      }
    } else {
      let fSum = 0;
      let vSum = 0;
      for (const side of ['short', 'long'] as const) {
        const fQ = floatingAt(t.symbol, side, t.atMs);
        const vQ = Math.max(venueQtyAt(t.symbol, side, t.atMs), fQ);
        fSum += fQ;
        vSum += vQ;
      }
      fShare = vSum > 0 ? Math.min(1, fSum / vSum) : 0;
    }
    const base = coinOfSymbol(t.symbol);
    if (fShare > 0) getStrat(base ?? UNPLACED, 'floating').fee -= feeAbs * fShare;
    if (1 - fShare > 1e-12) getStrat(base ?? UNPLACED, residualFor(base)).fee -= feeAbs * (1 - fShare);
  }

  const bases = [...new Set([...stratBuckets.values()].filter((b) => b.kind !== 'unknown').map((b) => b.base))].sort();
  const byStrategy: PeriodStrategyRow[] = bases.map((base) => {
    const fx = stratBuckets.get(`${base}|fixed`);
    const fl = stratBuckets.get(`${base}|floating`);
    return {
      base,
      fixed: fx
        ? { fundingUsd: fx.funding, borosUsd: fx.boros, feeUsd: fx.fee, netUsd: fx.funding + fx.boros + fx.fee }
        : null,
      floating: fl
        ? { fundingUsd: fl.funding, feeUsd: fl.fee, netUsd: fl.funding + fl.fee }
        : null,
    };
  });
  const unplaced = [...stratBuckets.values()].filter((b) => b.kind === 'unknown');
  const strategyUnplaced = unplaced.length > 0
    ? {
      fundingUsd: unplaced.reduce((a, b) => a + b.funding, 0),
      borosUsd: unplaced.reduce((a, b) => a + b.boros, 0),
      feeUsd: unplaced.reduce((a, b) => a + b.fee, 0),
      netUsd: unplaced.reduce((a, b) => a + b.funding + b.boros + b.fee, 0),
    }
    : null;
  const fixedList = [...stratBuckets.values()].filter((b) => b.kind === 'fixed');
  const floatList = [...stratBuckets.values()].filter((b) => b.kind === 'floating');
  const strategyTotals = {
    fixed: {
      fundingUsd: fixedList.reduce((a, b) => a + b.funding, 0),
      borosUsd: fixedList.reduce((a, b) => a + b.boros, 0),
      feeUsd: fixedList.reduce((a, b) => a + b.fee, 0),
      netUsd: fixedList.reduce((a, b) => a + b.funding + b.boros + b.fee, 0),
    },
    floating: {
      fundingUsd: floatList.reduce((a, b) => a + b.funding, 0),
      feeUsd: floatList.reduce((a, b) => a + b.fee, 0),
      netUsd: floatList.reduce((a, b) => a + b.funding + b.fee, 0),
    },
  };

  const weekly: PeriodWeekRow[] = [];
  if ((toSec - fromSec) / 86_400 > 7) {
    const spans: Array<[number, number]> = [];
    for (let s = fromSec; s < toSec; s += 7 * 86_400) spans.push([s, Math.min(s + 7 * 86_400, toSec)]);
    if (spans.length >= 2 && (spans[spans.length - 1][1] - spans[spans.length - 1][0]) / 86_400 < 4) {
      const last = spans.pop()!;
      spans[spans.length - 1][1] = last[1];
    }
    spans.forEach(([ws, we], i) => {
      const wMs0 = ws * 1000;
      const wMs1 = we * 1000;
      let wf = 0;
      let wfee = 0;
      let wint = 0;
      for (const r of windowRows) {
        const t = Number(r.createTime);
        if (!(t > wMs0 && t <= wMs1) || !STABLE.has(r.coin)) continue;
        const v = Number(r.change);
        if (r.statementType.startsWith('FUNDING')) wf += v;
        else if (r.statementType.startsWith('TRADING')) wfee += v;
        else if (r.statementType.startsWith('INTEREST')) wint += v;
      }
      let wbor = 0;
      for (const r of ledger) {
        const sec = Number(r.timeSec);
        if (!(sec > ws && sec <= we)) continue;
        const { base } = borosTokenInfo(r);
        const px = base ? (hourlyPriceAt(base === 'ETH' ? ethHr : btcHr, sec) ?? spotNow[base]) : 0;
        wbor += Number(r.settlementToken) * px;
      }
      const wdays = (we - ws) / 86_400;
      const net = wf + wbor + wfee + wint;
      weekly.push({
        label: `W${i + 1} ${taipeiDayLabel(ws)}-${taipeiDayLabel(we - 1)}`,
        fromSec: ws,
        toSec: we,
        days: wdays,
        fundingUsd: wf,
        borosUsd: wbor,
        grossUsd: wf + wbor,
        feeUsd: wfee,
        interestUsd: wint,
        netUsd: net,
        perDayUsd: net / wdays,
      });
    });
  }

  return { byStrategy, strategyUnplaced, strategyTotals, weekly };
}
