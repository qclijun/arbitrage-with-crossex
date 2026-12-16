import type { AccountRow, LedgerRow } from './attribute_carry_core';
import type { StrategyPosition, StrategySliceLeg } from './strategy_split';

export const STABLE = new Set(['USDT', 'USDC']);
export const UNPLACED = '未归类';

export interface PeriodBookRow extends AccountRow {
  balance?: string;
}

export interface PeriodTrade {
  transactionId?: string;
  symbol: string;
  exchangeType?: string;
  side: 'BUY' | 'SELL';
  positionSide?: string;
  qty: number;
  price: number;
  feeUsd: number;
  feeCoin?: string;
  rpnlUsd: number;
  atMs: number;
}

export interface HistoryPositionRef {
  positionId: string;
  symbol: string;
  side: 'long' | 'short';
}

export interface PeriodTransfer {
  id: string;
  coin: string;
  fromAccountType: string;
  toAccountType: string;
  amount: number;
  status?: string;
  atMs: number;
}

export interface PeriodPosition extends StrategyPosition {
  entryPrice?: number;
  markPrice?: number;
  upnl?: number;
}

export interface PeriodDump {
  version: 1;
  observedAt: number;
  fromSec: number;
  toSec: number;
  bookRows: PeriodBookRow[];
  trades: PeriodTrade[];
  positions: PeriodPosition[];
  historyPositions: HistoryPositionRef[];
  transfers: PeriodTransfer[];
  slices: StrategySliceLeg[];
  slicesWithMovements: boolean;
  ledger: LedgerRow[];
  hourlyPrices: { ETH: Array<[number, number]>; BTC: Array<[number, number]> };
  spotNow: { ETH: number; BTC: number };
  borosBalanceNow: { ETH: number; BTC: number } | null;
  borosRateUpnlUsd: number | null;
  truncation: { book: boolean; trades: boolean };
  fetchNotes: string[];
  /**
   * Optional per-wallet cash balances at `fromSec` (`exchangeType|coin`). A
   * narrow single-day collection fetched without the account-book lookback
   * carries no pre-window rows, so it supplies the opening balances here to
   * keep the equity bridge from flagging a missing-opening gap.
   */
  openingBalances?: WalletBalance[];
}

/** Per-wallet stablecoin cash balance (one entry per `exchangeType|coin`). */
export interface WalletBalance {
  exchangeType: string;
  coin: string;
  balance: number;
}

export interface PeriodStrategyRow {
  base: string;
  fixed: { fundingUsd: number; borosUsd: number; feeUsd: number; netUsd: number } | null;
  floating: { fundingUsd: number; feeUsd: number; netUsd: number } | null;
}

export interface PeriodWeekRow {
  label: string;
  fromSec: number;
  toSec: number;
  days: number;
  fundingUsd: number;
  borosUsd: number;
  grossUsd: number;
  feeUsd: number;
  interestUsd: number;
  netUsd: number;
  perDayUsd: number;
}

export interface PeriodCoinTradeStat {
  coin: string;
  buyQty: number;
  sellQty: number;
  buyNotionalUsd: number;
  sellNotionalUsd: number;
  feeUsd: number;
  balanced: boolean;
  basisUsd: number | null;
  basisBps: number | null;
}

export interface PeriodReport {
  fromSec: number;
  toSec: number;
  observedAt: number;
  hours: number;
  days: number;
  prices: {
    start: { ETH: number | null; BTC: number | null };
    end: { ETH: number | null; BTC: number | null };
    now: { ETH: number; BTC: number };
  };
  funding: { byVenue: Array<{ venue: string; usd: number }>; usd: number };
  boros: {
    pools: Array<{
      pool: string;
      tokenId: string;
      base: 'ETH' | 'BTC' | null;
      native: number;
      usdAtTime: number;
      usdAtEnd: number;
      usdAtNow: number;
      unknownPrice: boolean;
      events: number;
    }>;
    usdAtTime: number;
    usdAtEnd: number;
    usdAtNow: number;
    partial: boolean;
    firstEventSec: number | null;
  };
  tradingFee: { byVenue: Array<{ venue: string; usd: number }>; usd: number };
  interest: { byVenue: Array<{ venue: string; usd: number }>; usd: number };
  netExclFeesUsd: number;
  netInclFeesUsd: number;
  roundingErrorUsd: number;
  perDayUsd: number;
  excludedTransfers: number;
  unsupportedCoins: string[];
  byStrategy: PeriodStrategyRow[];
  strategyUnplaced: { fundingUsd: number; borosUsd: number; feeUsd: number; netUsd: number } | null;
  strategyTotals: {
    fixed: { fundingUsd: number; borosUsd: number; feeUsd: number; netUsd: number };
    floating: { fundingUsd: number; feeUsd: number; netUsd: number };
  };
  weekly: PeriodWeekRow[];
  execution: {
    byCoin: PeriodCoinTradeStat[];
    unbalancedCoins: string[];
    totalTradeBasisUsd: number | null;
    balancedTradeBasisUsd: number;
    closeRealizedPnlUsd: number;
    fxSpreadUsd: number;
    fxByVenue: Array<{ venue: string; usd: number }>;
    internalBridgeFeesUsd: number;
    externalDepositsCreditedUsd: number;
    externalBridgeFeesUsd: number;
  };
  equity: {
    avgCrossExUsd: number;
    avgBorosUsd: number | null;
    avgTotalUsd: number | null;
    endTotalUsd: number | null;
    overrideUsd: number | null;
    annualizedOnAvgEquity: number | null;
    annualizedOnEndEquity: number | null;
    annualizedOnOverrideEquity: number | null;
  };
  bridge: {
    crossEx: {
      startCashUsd: number;
      endCashUsd: number;
      startEntryBasisUsd: number | null;
      endEntryBasisUsd: number | null;
      expectedEndCashUsd: number;
      cashBridgeResidualUsd: number;
    };
    boros: {
      startEth: number;
      endEth: number;
      startBtc: number;
      endBtc: number;
      startUsd: number;
      endUsd: number;
      collateralPriceMtmUsd: number;
      rateUpnlNowUsd: number | null;
    } | null;
    economicNetUsd: number | null;
    fullUsdChangeInclBorosMtm: number | null;
  };
  partial: boolean;
  gaps: string[];
}

/** Core component a book row's statementType belongs to; null = not a core
 * component (transfers and anything else). The single classifier shared by
 * the interval core and the daily slicer, so the two can never drift. */
export type StatementComponent = 'funding' | 'tradingFee' | 'interest';

export function classifyStatementType(statementType: string): StatementComponent | null {
  if (statementType.startsWith('FUNDING')) return 'funding';
  if (statementType.startsWith('TRADING')) return 'tradingFee';
  if (statementType.startsWith('INTEREST')) return 'interest';
  return null;
}

/** Look up closest hourly close price within ±24h; returns null if missing. */
export function hourlyPriceAt(map: ReadonlyMap<number, number>, sec: number): number | null {
  if (map.size === 0) return null;
  const hr = Math.floor(sec / 3600) * 3600;
  for (const cand of [hr, hr - 3600, hr + 3600]) {
    const px = map.get(cand);
    if (px !== undefined && Number.isFinite(px) && px > 0) return px;
  }
  let bestPx: number | null = null;
  let bestDist = Infinity;
  for (const [t, px] of map) {
    const dist = Math.abs(t - sec);
    if (dist <= 86_400 && dist < bestDist && Number.isFinite(px) && px > 0) {
      bestDist = dist;
      bestPx = px;
    }
  }
  return bestPx;
}

export function borosTokenInfo(r: LedgerRow): { tokenHex: string; base: 'ETH' | 'BTC' | null; suffix: string } {
  const acc = String(r.marketAcc ?? '').toLowerCase();
  const m = /^0x[0-9a-f]{40}[0-9a-f]{4}([0-9a-f]{2})([0-9a-f]{6})$/.exec(acc);
  const rawTokenId = (r as { tokenId?: number }).tokenId;
  const tokenHex = m?.[1] ?? (Number.isInteger(rawTokenId) ? Number(rawTokenId).toString(16).padStart(2, '0') : '??');
  const tokenNum = /^[0-9a-f]{2}$/.test(tokenHex) ? String(parseInt(tokenHex, 16)) : tokenHex;
  const base: 'ETH' | 'BTC' | null = tokenNum === '2' ? 'ETH' : tokenNum === '1' ? 'BTC' : null;
  return { tokenHex, base, suffix: m?.[2] ?? acc.slice(-6) };
}

export function dedupeBookRows(rows: PeriodBookRow[]): PeriodBookRow[] {
  const seen = new Set<string>();
  const out: PeriodBookRow[] = [];
  for (const r of rows) {
    const t = Number(r.createTime);
    if (!Number.isFinite(t)) continue;
    if (r.id) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
    }
    out.push(r);
  }
  return out.sort((a, b) => Number(a.createTime) - Number(b.createTime));
}

export function dedupeTrades(trades: PeriodTrade[]): PeriodTrade[] {
  const seen = new Set<string>();
  const out: PeriodTrade[] = [];
  for (const f of trades) {
    if (!Number.isFinite(f.atMs)) continue;
    if (f.transactionId) {
      if (seen.has(f.transactionId)) continue;
      seen.add(f.transactionId);
    }
    out.push(f);
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

export function dedupeLedger(rows: LedgerRow[]): LedgerRow[] {
  const seen = new Set<string>();
  const out: LedgerRow[] = [];
  for (const r of rows) {
    if (!r.id || seen.has(r.id)) continue;
    if (!Number.isFinite(Number(r.timeSec)) || !Number.isFinite(Number(r.settlementToken))) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}
