import {
  STABLE,
  borosTokenInfo,
  classifyStatementType,
  dedupeBookRows,
  dedupeLedger,
  dedupeTrades,
  hourlyPriceAt,
  type PeriodDump,
  type PeriodReport,
} from './attribute_period_types';
import { buildPeriodStrategyAndWeekly } from './attribute_period_split';
import { buildEquityAndBridge, buildExecutionMetrics } from './attribute_period_bridge';

export { hourlyPriceAt } from './attribute_period_types';
export type {
  HistoryPositionRef,
  PeriodBookRow,
  PeriodCoinTradeStat,
  PeriodDump,
  PeriodPosition,
  PeriodReport,
  PeriodStrategyRow,
  PeriodTrade,
  PeriodTransfer,
  PeriodWeekRow,
} from './attribute_period_types';

/** Build full period attribution, strategy split, execution basis, and equity bridge from a dump. */
export function buildPeriodReport(dump: PeriodDump, equityOverrideUsd?: number | null): PeriodReport {
  const { fromSec, toSec } = dump;
  const fromMs = fromSec * 1000;
  const toMs = toSec * 1000;
  const hours = (toSec - fromSec) / 3600;
  if (!(hours > 0)) throw new Error('period report requires fromSec < toSec');
  const days = hours / 24;

  const gaps = [...dump.fetchNotes];
  if (dump.truncation.book) gaps.push('CrossEx 账户流水触及分页上限，区间统计可能不完整');
  if (dump.truncation.trades) gaps.push('CrossEx 成交流水触及分页上限，分币手续费/历史持仓还原与基差可能不完整');
  if (!dump.slicesWithMovements && dump.slices.length > 0) {
    gaps.push('切片变动历史不可用 — 窗口内已赎回切片的资金费与手续费可能归入固定利差');
  }

  const bookRows = dedupeBookRows(dump.bookRows);
  const trades = dedupeTrades(dump.trades);
  const ledger = dedupeLedger(dump.ledger);
  const ethHr = new Map(dump.hourlyPrices.ETH);
  const btcHr = new Map(dump.hourlyPrices.BTC);
  const priceMap = (base: 'ETH' | 'BTC') => (base === 'ETH' ? ethHr : btcHr);

  const prices = {
    start: {
      ETH: hourlyPriceAt(ethHr, fromSec - 3600) ?? hourlyPriceAt(ethHr, fromSec),
      BTC: hourlyPriceAt(btcHr, fromSec - 3600) ?? hourlyPriceAt(btcHr, fromSec),
    },
    end: {
      ETH: hourlyPriceAt(ethHr, toSec - 3600) ?? hourlyPriceAt(ethHr, toSec),
      BTC: hourlyPriceAt(btcHr, toSec - 3600) ?? hourlyPriceAt(btcHr, toSec),
    },
    now: dump.spotNow,
  };

  const fundingByVenue = new Map<string, number>();
  const feesByVenue = new Map<string, number>();
  const interestByVenue = new Map<string, number>();
  const unsupported = new Set<string>();
  const windowRows = [];
  let excludedTransfers = 0;

  for (const r of bookRows) {
    const t = Number(r.createTime);
    if (!(t > fromMs && t <= toMs)) continue;
    windowRows.push(r);
    if (r.statementType === 'TRANSFER_IN' || r.statementType === 'TRANSFER_OUT') {
      excludedTransfers += 1;
      continue;
    }
    if (!STABLE.has(r.coin)) {
      unsupported.add(r.coin);
      continue;
    }
    const usd = Number(r.change);
    if (!Number.isFinite(usd)) continue;
    const venue = r.exchangeType || 'UNKNOWN';
    const component = classifyStatementType(r.statementType);
    if (component) {
      const target = component === 'funding' ? fundingByVenue : component === 'tradingFee' ? feesByVenue : interestByVenue;
      target.set(venue, (target.get(venue) ?? 0) + usd);
    }
  }
  if (unsupported.size > 0) gaps.push(`存在未折算非稳定币流水：${[...unsupported].join(', ')}`);

  const sumMap = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const toEntries = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([venue, usd]) => ({ venue, usd }));

  const fundingUsd = sumMap(fundingByVenue);
  const tradingFeeUsd = sumMap(feesByVenue);
  const interestUsd = sumMap(interestByVenue);

  const poolsMap = new Map<string, {
    tokenId: string; base: 'ETH' | 'BTC' | null; native: number;
    usdAtTime: number; usdAtEnd: number; usdAtNow: number; unknownPrice: boolean; events: number;
  }>();
  const periodBorosCoins = new Set<string>();
  for (const r of ledger) {
    const sec = Number(r.timeSec);
    if (!(sec > fromSec && sec <= toSec)) continue;
    const { tokenHex, base, suffix } = borosTokenInfo(r);
    if (base) periodBorosCoins.add(base);
    const key = `${tokenHex}:${suffix}`;
    const cur = poolsMap.get(key) ?? {
      tokenId: tokenHex, base, native: 0, usdAtTime: 0, usdAtEnd: 0, usdAtNow: 0, unknownPrice: false, events: 0,
    };
    const amt = Number(r.settlementToken);
    cur.native += amt;
    cur.events += 1;
    if (!base) {
      cur.unknownPrice = true;
    } else {
      const pxTime = hourlyPriceAt(priceMap(base), sec);
      const pxEnd = prices.end[base];
      const pxNow = dump.spotNow[base];
      if (pxTime === null || pxEnd === null) cur.unknownPrice = true;
      cur.usdAtTime += amt * (pxTime ?? pxNow);
      cur.usdAtEnd += amt * (pxEnd ?? pxNow);
      cur.usdAtNow += amt * pxNow;
    }
    poolsMap.set(key, cur);
  }
  const borosPools = [...poolsMap.entries()].map(([key, p]) => ({
    pool: p.base ? `${p.base} cross` : `tokenId ${p.tokenId} (${key})`,
    tokenId: p.tokenId,
    base: p.base,
    native: p.native,
    usdAtTime: p.usdAtTime,
    usdAtEnd: p.usdAtEnd,
    usdAtNow: p.usdAtNow,
    unknownPrice: p.unknownPrice,
    events: p.events,
  }));
  const firstEventSec = ledger.length > 0 ? Math.min(...ledger.map((r) => Number(r.timeSec))) : null;
  const ledgerPartial = firstEventSec === null || firstEventSec > fromSec;
  if (ledgerPartial) gaps.push('Boros 本地账本覆盖晚于区间起点，Boros 结算可能不完整');
  if (borosPools.some((p) => p.unknownPrice)) gaps.push('部分 Boros 结算缺少历史价格，USD 折算存在近似或缺失');

  const borosUsdAtTime = borosPools.reduce((a, p) => a + p.usdAtTime, 0);
  const borosUsdAtEnd = borosPools.reduce((a, p) => a + p.usdAtEnd, 0);
  const borosUsdAtNow = borosPools.reduce((a, p) => a + p.usdAtNow, 0);
  const netExclFeesUsd = fundingUsd + borosUsdAtTime;
  const netInclFeesUsd = netExclFeesUsd + tradingFeeUsd + interestUsd;
  const roundingErrorUsd = netInclFeesUsd - (netExclFeesUsd + tradingFeeUsd + interestUsd);
  const perDayUsd = (netInclFeesUsd * 24) / hours;

  const windowTrades = trades.filter((t) => t.atMs > fromMs && t.atMs <= toMs);
  const { byStrategy, strategyUnplaced, strategyTotals, weekly } = buildPeriodStrategyAndWeekly({
    fromSec,
    toSec,
    windowRows,
    windowTrades,
    allTradesAsc: trades,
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
    gaps,
  });

  const { execution, closeTxnBizIds } = buildExecutionMetrics({
    windowRows,
    windowTrades,
    transfers: dump.transfers,
  });

  const { equity, bridge } = buildEquityAndBridge({
    fromSec,
    toSec,
    bookRows,
    trades,
    windowTrades,
    positions: dump.positions,
    ledger,
    borosBalanceNow: dump.borosBalanceNow,
    borosRateUpnlUsd: dump.borosRateUpnlUsd,
    borosUsdAtEnd,
    prices,
    ethHr,
    btcHr,
    spotNow: dump.spotNow,
    tradesTruncated: dump.truncation.trades,
    fundingUsd,
    tradingFeeUsd,
    interestUsd,
    netInclFeesUsd,
    perDayUsd,
    execution,
    closeTxnBizIds,
    equityOverrideUsd,
    gaps,
    openingBalances: dump.openingBalances,
  });

  const partial = dump.truncation.book || dump.truncation.trades || ledgerPartial
    || unsupported.size > 0 || borosPools.some((p) => p.unknownPrice) || gaps.length > 0;

  return {
    fromSec,
    toSec,
    observedAt: dump.observedAt,
    hours,
    days,
    prices,
    funding: { byVenue: toEntries(fundingByVenue), usd: fundingUsd },
    boros: {
      pools: borosPools,
      usdAtTime: borosUsdAtTime,
      usdAtEnd: borosUsdAtEnd,
      usdAtNow: borosUsdAtNow,
      partial: ledgerPartial,
      firstEventSec,
    },
    tradingFee: { byVenue: toEntries(feesByVenue), usd: tradingFeeUsd },
    interest: { byVenue: toEntries(interestByVenue), usd: interestUsd },
    netExclFeesUsd,
    netInclFeesUsd,
    roundingErrorUsd,
    perDayUsd,
    excludedTransfers,
    unsupportedCoins: [...unsupported],
    byStrategy,
    strategyUnplaced,
    strategyTotals,
    weekly,
    execution,
    equity,
    bridge,
    partial,
    gaps,
  };
}
