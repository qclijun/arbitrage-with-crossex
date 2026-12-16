import type { LedgerRow } from './attribute_carry_core';
import { coinOfSymbol } from './strategy_split';
import {
  STABLE,
  UNPLACED,
  borosTokenInfo,
  hourlyPriceAt,
  type PeriodBookRow,
  type PeriodCoinTradeStat,
  type PeriodPosition,
  type PeriodReport,
  type PeriodTrade,
  type PeriodTransfer,
  type WalletBalance,
} from './attribute_period_types';

const DAY_MS = 86_400_000;
const REBALANCE_MAX_GAP_MS = 30 * 60_000;

export function buildExecutionMetrics(input: {
  windowRows: PeriodBookRow[];
  windowTrades: PeriodTrade[];
  transfers: PeriodTransfer[];
}) {
  const { windowRows, windowTrades, transfers } = input;
  const coinTrades = new Map<string, { buyQ: number; buyV: number; sellQ: number; sellV: number; fee: number }>();
  for (const t of windowTrades) {
    if (!t.symbol.includes('_FUTURE_')) continue;
    const coin = coinOfSymbol(t.symbol) ?? UNPLACED;
    const g = coinTrades.get(coin) ?? { buyQ: 0, buyV: 0, sellQ: 0, sellV: 0, fee: 0 };
    if (t.side === 'BUY') {
      g.buyQ += t.qty;
      g.buyV += t.qty * t.price;
    } else {
      g.sellQ += t.qty;
      g.sellV += t.qty * t.price;
    }
    g.fee += Math.abs(t.feeUsd);
    coinTrades.set(coin, g);
  }
  const byCoin: PeriodCoinTradeStat[] = [...coinTrades.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([coin, g]) => {
      const balanced = Math.abs(g.buyQ - g.sellQ) <= Math.max(1e-6, 1e-4 * Math.max(g.buyQ, g.sellQ));
      const basisUsd = balanced ? g.sellV - g.buyV : null;
      const basisBps = balanced && g.buyV > 0 ? ((g.sellV - g.buyV) / g.buyV) * 10_000 : null;
      return {
        coin,
        buyQty: g.buyQ,
        sellQty: g.sellQ,
        buyNotionalUsd: g.buyV,
        sellNotionalUsd: g.sellV,
        feeUsd: -g.fee,
        balanced,
        basisUsd,
        basisBps,
      };
    });
  const unbalancedCoins = byCoin.filter((c) => !c.balanced).map((c) => c.coin);
  const balancedTradeBasisUsd = byCoin.reduce((a, c) => a + (c.basisUsd ?? 0), 0);
  const totalTradeBasisUsd = unbalancedCoins.length === 0 ? balancedTradeBasisUsd : null;

  const txnGroups = new Map<string, PeriodBookRow[]>();
  windowRows.forEach((r, idx) => {
    if (r.statementType !== 'TRANSACTION') return;
    const k = r.businessId ? String(r.businessId) : `__row_${idx}`;
    txnGroups.set(k, [...(txnGroups.get(k) ?? []), r]);
  });
  let closeRealizedPnlUsd = 0;
  let fxSpreadUsd = 0;
  const fxVenues = new Map<string, number>();
  const closeTxnBizIds = new Set<string>();
  for (const [k, rows] of txnGroups) {
    const coins = new Set(rows.map((r) => r.coin));
    const hasPos = rows.some((r) => Number(r.change) > 0);
    const hasNeg = rows.some((r) => Number(r.change) < 0);
    const sum = rows.reduce((a, r) => a + (STABLE.has(r.coin) ? Number(r.change) : 0), 0);
    if (coins.size >= 2 && hasPos && hasNeg) {
      fxSpreadUsd += sum;
      const venue = rows.map((r) => r.exchangeType).find((v) => v && v !== 'CROSSEX') ?? 'OTHER';
      fxVenues.set(venue, (fxVenues.get(venue) ?? 0) + sum);
    } else {
      closeRealizedPnlUsd += sum;
      if (!k.startsWith('__row_')) closeTxnBizIds.add(k);
    }
  }

  const transferById = new Map(transfers.map((tr) => [tr.id, tr]));
  const transferOuts: Array<{ idx: number; coin: string; t: number; amt: number }> = [];
  const transferIns: Array<{ idx: number; coin: string; t: number; amt: number }> = [];
  windowRows.forEach((r, idx) => {
    if (!STABLE.has(r.coin)) return;
    const t = Number(r.createTime);
    const amt = Number(r.change);
    const tr = transferById.get(String(r.businessId ?? '').split('_')[0]);
    if (r.statementType === 'TRANSFER_OUT') {
      if (!tr || tr.toAccountType === 'SPOT') transferOuts.push({ idx, coin: r.coin, t, amt });
    } else if (r.statementType === 'TRANSFER_IN') {
      if (!tr || tr.fromAccountType === 'SPOT') transferIns.push({ idx, coin: r.coin, t, amt });
    }
  });
  const pairedIdx = new Set<number>();
  let internalBridgeFeesUsd = 0;
  for (const outRow of transferOuts) {
    const outMag = Math.abs(outRow.amt);
    const match = transferIns
      .filter((inRow) => !pairedIdx.has(inRow.idx) && inRow.coin === outRow.coin
        && inRow.t >= outRow.t && inRow.t - outRow.t <= REBALANCE_MAX_GAP_MS
        && inRow.amt <= outMag + 1e-6 && outMag - inRow.amt <= 5)
      .sort((a, b) => Math.abs(outMag - a.amt) - Math.abs(outMag - b.amt))[0];
    if (match) {
      pairedIdx.add(outRow.idx);
      pairedIdx.add(match.idx);
      internalBridgeFeesUsd += match.amt - outMag;
    }
  }
  let externalDepositsCreditedUsd = 0;
  let externalBridgeFeesUsd = 0;
  windowRows.forEach((r, idx) => {
    if ((r.statementType !== 'TRANSFER_IN' && r.statementType !== 'TRANSFER_OUT') || !STABLE.has(r.coin)) return;
    if (pairedIdx.has(idx)) return;
    const amt = Number(r.change);
    externalDepositsCreditedUsd += amt;
    if (r.statementType === 'TRANSFER_IN') {
      const tr = transferById.get(String(r.businessId ?? '').split('_')[0]);
      if (tr && tr.amount > 0 && amt <= tr.amount) externalBridgeFeesUsd += amt - tr.amount;
    }
  });

  return {
    execution: {
      byCoin,
      unbalancedCoins,
      totalTradeBasisUsd,
      balancedTradeBasisUsd,
      closeRealizedPnlUsd,
      fxSpreadUsd,
      fxByVenue: [...fxVenues.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([venue, usd]) => ({ venue, usd })),
      internalBridgeFeesUsd,
      externalDepositsCreditedUsd,
      externalBridgeFeesUsd,
    },
    closeTxnBizIds,
  };
}

export function buildEquityAndBridge(input: {
  fromSec: number;
  toSec: number;
  bookRows: PeriodBookRow[];
  trades: PeriodTrade[];
  windowTrades: PeriodTrade[];
  positions: PeriodPosition[];
  ledger: LedgerRow[];
  borosBalanceNow: { ETH: number; BTC: number } | null;
  borosRateUpnlUsd: number | null;
  borosUsdAtEnd: number;
  prices: PeriodReport['prices'];
  ethHr: ReadonlyMap<number, number>;
  btcHr: ReadonlyMap<number, number>;
  spotNow: { ETH: number; BTC: number };
  tradesTruncated: boolean;
  fundingUsd: number;
  tradingFeeUsd: number;
  interestUsd: number;
  netInclFeesUsd: number;
  perDayUsd: number;
  execution: PeriodReport['execution'];
  closeTxnBizIds: ReadonlySet<string>;
  equityOverrideUsd?: number | null;
  gaps: string[];
  /** Opening per-wallet cash balances (seeds `walletBal` when the collection
   * carried no pre-window account-book rows). */
  openingBalances?: WalletBalance[];
}) {
  const {
    fromSec, toSec, bookRows, trades, windowTrades, positions, ledger,
    borosBalanceNow, borosRateUpnlUsd, borosUsdAtEnd, prices, ethHr, btcHr, spotNow,
    tradesTruncated, fundingUsd, tradingFeeUsd, interestUsd, netInclFeesUsd, perDayUsd,
    execution, closeTxnBizIds, equityOverrideUsd, gaps, openingBalances,
  } = input;
  const fromMs = fromSec * 1000;
  const toMs = toSec * 1000;

  const walletBal = new Map<string, number>();
  const walletSeenBefore = new Set<string>();
  const walletChecked = new Set<string>();
  for (const ob of openingBalances ?? []) {
    const k = `${ob.exchangeType}|${ob.coin}`;
    walletBal.set(k, ob.balance);
    walletSeenBefore.add(k);
  }
  let bIdx = 0;
  while (bIdx < bookRows.length && Number(bookRows[bIdx].createTime) <= fromMs) {
    const r = bookRows[bIdx++];
    if (!STABLE.has(r.coin) || r.balance === undefined) continue;
    const k = `${r.exchangeType}|${r.coin}`;
    walletBal.set(k, Number(r.balance));
    walletSeenBefore.add(k);
  }
  const startCashUsd = [...walletBal.values()].reduce((a, b) => a + b, 0);

  let startEntryBasisUsd: number | null = null;
  let endEntryBasisUsd: number | null = null;
  const coinNetQty = new Map<string, number>();
  const hasAllEntryPrices = positions.length === 0 || positions.every((p) => Number.isFinite(p.entryPrice));
  for (const p of positions) {
    const coin = coinOfSymbol(p.symbol) ?? UNPLACED;
    coinNetQty.set(coin, (coinNetQty.get(coin) ?? 0) + p.qty);
  }
  const allNeutral = [...coinNetQty.values()].every((q) => Math.abs(q) <= 1e-4);
  const postTrades = trades.filter((t) => t.atMs > toMs);
  const postCoinDelta = new Map<string, number>();
  for (const t of postTrades) {
    if (!t.symbol.includes('_FUTURE_')) continue;
    const coin = coinOfSymbol(t.symbol) ?? UNPLACED;
    postCoinDelta.set(coin, (postCoinDelta.get(coin) ?? 0) + (t.side === 'BUY' ? t.qty : -t.qty));
  }
  const postNeutral = [...postCoinDelta.values()].every((q) => Math.abs(q) <= 1e-4);
  if (hasAllEntryPrices && allNeutral && postNeutral && !tradesTruncated) {
    const nowEntryBasis = positions.reduce((a, p) => a - p.qty * (p.entryPrice ?? 0), 0);
    const postBasis = postTrades
      .filter((t) => t.symbol.includes('_FUTURE_'))
      .reduce((a, t) => a + (t.side === 'SELL' ? 1 : -1) * t.qty * t.price, 0);
    const postRpnl = postTrades.reduce((a, t) => a + t.rpnlUsd, 0);
    endEntryBasisUsd = nowEntryBasis - postBasis + postRpnl;
    if (execution.totalTradeBasisUsd !== null) {
      startEntryBasisUsd = endEntryBasisUsd - execution.totalTradeBasisUsd + execution.closeRealizedPnlUsd;
    }
  }

  let borosBridge: PeriodReport['bridge']['boros'] = null;
  if (borosBalanceNow !== null) {
    let postEth = 0;
    let postBtc = 0;
    let perEth = 0;
    let perBtc = 0;
    for (const r of ledger) {
      const sec = Number(r.timeSec);
      const amt = Number(r.settlementToken);
      const { base } = borosTokenInfo(r);
      if (sec > toSec) {
        if (base === 'ETH') postEth += amt;
        else if (base === 'BTC') postBtc += amt;
      } else if (sec > fromSec && sec <= toSec) {
        if (base === 'ETH') perEth += amt;
        else if (base === 'BTC') perBtc += amt;
      }
    }
    const endEth = borosBalanceNow.ETH - postEth;
    const endBtc = borosBalanceNow.BTC - postBtc;
    const startEth = endEth - perEth;
    const startBtc = endBtc - perBtc;
    if (prices.start.ETH !== null && prices.start.BTC !== null && prices.end.ETH !== null && prices.end.BTC !== null) {
      const startUsd = startEth * prices.start.ETH + startBtc * prices.start.BTC;
      const endUsd = endEth * prices.end.ETH + endBtc * prices.end.BTC;
      borosBridge = {
        startEth,
        endEth,
        startBtc,
        endBtc,
        startUsd,
        endUsd,
        collateralPriceMtmUsd: (endUsd - startUsd) - borosUsdAtEnd,
        rateUpnlNowUsd: borosRateUpnlUsd,
      };
    }
  }

  let cumCloseRpnl = 0;
  let cumTradeBasis = 0;
  let wCrossExSum = 0;
  let wBorosSum = 0;
  let wWeightSum = 0;
  let tIdx = 0;
  const futWindowTrades = windowTrades.filter((t) => t.symbol.includes('_FUTURE_'));

  for (let dayStartMs = fromMs; dayStartMs < toMs; dayStartMs += DAY_MS) {
    const dayEndMs = Math.min(dayStartMs + DAY_MS, toMs);
    const weight = (dayEndMs - dayStartMs) / DAY_MS;
    while (bIdx < bookRows.length && Number(bookRows[bIdx].createTime) <= dayEndMs) {
      const r = bookRows[bIdx++];
      if (!STABLE.has(r.coin) || r.balance === undefined) continue;
      const k = `${r.exchangeType}|${r.coin}`;
      if (!walletSeenBefore.has(k) && !walletChecked.has(k)) {
        walletChecked.add(k);
        if (Math.abs(Number(r.balance) - Number(r.change)) > 0.05) {
          gaps.push(`钱包 ${k} 缺少期初前平衡记录，期初现金可能有偏差`);
        }
      }
      walletBal.set(k, Number(r.balance));
      if (r.statementType === 'TRANSACTION' && r.businessId && closeTxnBizIds.has(String(r.businessId))) {
        cumCloseRpnl += Number(r.change);
      }
    }
    while (tIdx < futWindowTrades.length && futWindowTrades[tIdx].atMs <= dayEndMs) {
      const f = futWindowTrades[tIdx++];
      cumTradeBasis += (f.side === 'SELL' ? 1 : -1) * f.qty * f.price;
    }
    const cash = [...walletBal.values()].reduce((a, b) => a + b, 0);
    const crossEq = startEntryBasisUsd !== null
      ? cash + startEntryBasisUsd + cumTradeBasis - cumCloseRpnl
      : cash - cumCloseRpnl;
    wCrossExSum += crossEq * weight;
    if (borosBridge) {
      const midSec = (dayStartMs + dayEndMs) / 2000;
      const frac = (midSec - fromSec) / (toSec - fromSec);
      const ethB = borosBridge.startEth + frac * (borosBridge.endEth - borosBridge.startEth);
      const btcB = borosBridge.startBtc + frac * (borosBridge.endBtc - borosBridge.startBtc);
      const dayEndSec = Math.floor(dayEndMs / 1000);
      const ethPx = hourlyPriceAt(ethHr, dayEndSec - 3600) ?? hourlyPriceAt(ethHr, dayEndSec) ?? spotNow.ETH;
      const btcPx = hourlyPriceAt(btcHr, dayEndSec - 3600) ?? hourlyPriceAt(btcHr, dayEndSec) ?? spotNow.BTC;
      wBorosSum += (ethB * ethPx + btcB * btcPx) * weight;
    }
    wWeightSum += weight;
  }

  const endCashUsd = [...walletBal.values()].reduce((a, b) => a + b, 0);
  const carryNetCrossEx = fundingUsd + tradingFeeUsd + interestUsd;
  const expectedEndCashUsd = startCashUsd + execution.externalDepositsCreditedUsd + carryNetCrossEx
    + execution.fxSpreadUsd + execution.internalBridgeFeesUsd + execution.closeRealizedPnlUsd;
  const cashBridgeResidualUsd = endCashUsd - expectedEndCashUsd;

  const avgCrossExUsd = wWeightSum > 0 ? wCrossExSum / wWeightSum : startCashUsd;
  const avgBorosUsd = borosBridge && wWeightSum > 0 ? wBorosSum / wWeightSum : null;
  const avgTotalUsd = avgBorosUsd !== null ? avgCrossExUsd + avgBorosUsd : null;
  const endCrossExEq = endEntryBasisUsd !== null
    ? endCashUsd + endEntryBasisUsd
    : endCashUsd - execution.closeRealizedPnlUsd;
  const endTotalUsd = borosBridge ? endCrossExEq + borosBridge.endUsd : null;
  const validOverride = typeof equityOverrideUsd === 'number' && Number.isFinite(equityOverrideUsd) && equityOverrideUsd > 0
    ? equityOverrideUsd
    : null;

  const annOver = (eq: number | null) => (eq !== null && eq > 0 ? (perDayUsd * 365) / eq : null);
  const economicNetUsd = execution.totalTradeBasisUsd !== null
    ? netInclFeesUsd + execution.totalTradeBasisUsd + execution.fxSpreadUsd + execution.internalBridgeFeesUsd
    : null;
  const fullUsdChangeInclBorosMtm = execution.totalTradeBasisUsd !== null && borosBridge
    ? (fundingUsd + borosUsdAtEnd + tradingFeeUsd + interestUsd) + execution.totalTradeBasisUsd
      + execution.fxSpreadUsd + execution.internalBridgeFeesUsd + borosBridge.collateralPriceMtmUsd
    : null;

  return {
    equity: {
      avgCrossExUsd,
      avgBorosUsd,
      avgTotalUsd,
      endTotalUsd,
      overrideUsd: validOverride,
      annualizedOnAvgEquity: annOver(avgTotalUsd),
      annualizedOnEndEquity: annOver(endTotalUsd),
      annualizedOnOverrideEquity: annOver(validOverride),
    },
    bridge: {
      crossEx: {
        startCashUsd,
        endCashUsd,
        startEntryBasisUsd,
        endEntryBasisUsd,
        expectedEndCashUsd,
        cashBridgeResidualUsd,
      },
      boros: borosBridge,
      economicNetUsd,
      fullUsdChangeInclBorosMtm,
    },
  };
}
