/**
 * Read-only period / calendar-month carry attribution (`--month` / `--from --to` / `--from-dump`).
 * Fetches CrossEx book, trades, positions, transfers, hourly Gate spot klines,
 * local Boros ledger, live Boros collateral, and terminal slice movements once.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeClients, type Clients } from '../src/core/clients';
import { fetchBorosCollaterals, fetchBorosMarketsByIds, norm18 } from '../src/core/boros/client';
import { PERIOD_FLAGS, PERIOD_USAGE, hasHelpFlag } from './attribute_cli';
import { assertKnownArgs, flagValue, resolveWindows } from './attribute_windows';
import type { LedgerRow } from './attribute_carry_core';
import type { StrategySliceLeg } from './strategy_split';
import {
  buildPeriodReport,
  type HistoryPositionRef,
  type PeriodBookRow,
  type PeriodDump,
  type PeriodPosition,
  type PeriodTrade,
  type PeriodTransfer,
} from './attribute_period_core';
import { formatPeriodReport } from './attribute_period_format';

const PAGE_LIMIT = 100;
const MAX_CHUNKS_PAGES = 200;
const DAY_MS = 86_400_000;

async function fetchAccountBookRange(c: Clients, fromMs: number, toMs: number) {
  const rows: PeriodBookRow[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (let s = fromMs; s < toMs; s += 5 * DAY_MS) {
    const e = Math.min(s + 5 * DAY_MS, toMs);
    for (let page = 1; page <= MAX_CHUNKS_PAGES; page += 1) {
      const res = await c.crossEx.listCrossexAccountBook({ limit: PAGE_LIMIT, page, from: s - 1_000, to: e + 1_000 });
      const batch = (res.body ?? []) as Array<PeriodBookRow & { userId?: string }>;
      if (batch.length === 0) break;
      for (const r of batch) {
        const key = r.id ? String(r.id) : `${r.createTime}|${r.statementType}|${r.exchangeType}|${r.coin}|${r.change}|${r.businessId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const t = Number(r.createTime);
        if (!Number.isFinite(t) || t < fromMs || t > toMs) continue;
        rows.push({
          ...(r.id ? { id: String(r.id) } : {}),
          statementType: r.statementType,
          exchangeType: r.exchangeType,
          coin: r.coin,
          change: r.change,
          createTime: r.createTime,
          ...(r.businessId !== undefined ? { businessId: r.businessId } : {}),
          ...(r.balance !== undefined ? { balance: r.balance } : {}),
        });
      }
      if (batch.length < PAGE_LIMIT) break;
      if (page === MAX_CHUNKS_PAGES) truncated = true;
    }
  }
  return { rows, truncated };
}

async function fetchTradesRange(c: Clients, fromMs: number, toMs: number) {
  const trades: PeriodTrade[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (let s = fromMs; s < toMs; s += 5 * DAY_MS) {
    const e = Math.min(s + 5 * DAY_MS, toMs);
    for (let page = 1; page <= 100; page += 1) {
      const batch = ((await c.crossEx.listCrossexHistoryTrades({ limit: PAGE_LIMIT, page, from: s - 1_000, to: e + 1_000 })).body ?? []) as Array<{
        transactionId?: string; orderId?: string; symbol?: string; exchangeType?: string; side?: string;
        positionSide?: string; qty?: string; price?: string; fee?: string; feeCoin?: string; rpnl?: string; createTime?: string;
      }>;
      if (batch.length === 0) break;
      for (const f of batch) {
        const key = f.transactionId ? String(f.transactionId) : `${f.createTime}|${f.orderId ?? ''}|${f.symbol}|${f.qty}|${f.price}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const atMs = Number(f.createTime);
        const qty = Math.abs(Number(f.qty));
        const price = Number(f.price);
        const fee = Number(f.fee ?? 0);
        if (!f.symbol || !Number.isFinite(atMs) || atMs <= fromMs || atMs > toMs || !Number.isFinite(qty) || !Number.isFinite(price)) continue;
        if (f.feeCoin && !['USDT', 'USDC'].includes(f.feeCoin) && Math.abs(fee) > 0) {
          notes.push(`成交手续费以 ${f.feeCoin} 计（未折算）· ${f.symbol}`);
        }
        trades.push({
          ...(f.transactionId ? { transactionId: String(f.transactionId) } : {}),
          symbol: f.symbol,
          ...(f.exchangeType ? { exchangeType: f.exchangeType } : {}),
          side: String(f.side).toUpperCase() === 'BUY' ? 'BUY' : 'SELL',
          ...(f.positionSide ? { positionSide: f.positionSide } : {}),
          qty,
          price,
          feeUsd: f.feeCoin && !['USDT', 'USDC'].includes(f.feeCoin) ? 0 : Math.abs(Number.isFinite(fee) ? fee : 0),
          ...(f.feeCoin ? { feeCoin: f.feeCoin } : {}),
          rpnlUsd: Number.isFinite(Number(f.rpnl)) ? Number(f.rpnl) : 0,
          atMs,
        });
      }
      if (batch.length < PAGE_LIMIT) break;
      if (page === 100) truncated = true;
    }
  }
  return { trades, notes, truncated };
}

async function fetchPositionsAndHistory(c: Clients, fromMs: number, toMs: number) {
  const rawOpen = ((await c.crossEx.listCrossexPositions()).body ?? []) as Array<{
    positionId?: string; symbol?: string; positionQty?: string; initialMargin?: string;
    entryPrice?: string; markPrice?: string; upnl?: string;
  }>;
  const positions: PeriodPosition[] = [];
  for (const p of rawOpen) {
    const qty = Number(p.positionQty);
    if (!p.positionId || !p.symbol || !Number.isFinite(qty) || qty === 0) continue;
    const im = Math.abs(Number(p.initialMargin));
    const entry = Number(p.entryPrice);
    const mark = Number(p.markPrice);
    const upnl = Number(p.upnl);
    positions.push({
      positionId: p.positionId,
      symbol: p.symbol,
      qty,
      marginUsd: Number.isFinite(im) ? im : 0,
      ...(Number.isFinite(entry) ? { entryPrice: entry } : {}),
      ...(Number.isFinite(mark) ? { markPrice: mark } : {}),
      ...(Number.isFinite(upnl) ? { upnl } : {}),
    });
  }

  const historyPositions: HistoryPositionRef[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 20; page += 1) {
    const batch = ((await c.crossEx.listCrossexHistoryPositions({ limit: PAGE_LIMIT, page, from: fromMs - 30 * DAY_MS, to: toMs })).body ?? []) as Array<{
      positionId?: string; symbol?: string; positionSide?: string;
    }>;
    if (batch.length === 0) break;
    for (const p of batch) {
      if (!p.positionId || !p.symbol || seen.has(p.positionId)) continue;
      seen.add(p.positionId);
      historyPositions.push({
        positionId: p.positionId,
        symbol: p.symbol,
        side: String(p.positionSide).toUpperCase() === 'SHORT' ? 'short' : 'long',
      });
    }
    if (batch.length < PAGE_LIMIT) break;
  }
  return { positions, historyPositions };
}

async function fetchTransfers(c: Clients): Promise<PeriodTransfer[]> {
  const out: PeriodTransfer[] = [];
  const seen = new Set<string>();
  for (const coin of ['USDT', 'USDC']) {
    const batch = (await c.crossEx.listCrossexTransfers({ coin, limit: PAGE_LIMIT })).body ?? [];
    for (const tr of batch as Array<{
      id?: string | number; coin?: string; fromAccountType?: string; toAccountType?: string;
      amount?: string | number; status?: string; createTime?: string | number;
    }>) {
      if (!tr.id || seen.has(String(tr.id))) continue;
      seen.add(String(tr.id));
      const amount = Number(tr.amount);
      const atMs = Number(tr.createTime);
      if (!Number.isFinite(amount) || !Number.isFinite(atMs)) continue;
      out.push({
        id: String(tr.id),
        coin: tr.coin ?? coin,
        fromAccountType: String(tr.fromAccountType ?? ''),
        toAccountType: String(tr.toAccountType ?? ''),
        amount,
        ...(tr.status ? { status: tr.status } : {}),
        atMs,
      });
    }
  }
  return out;
}

async function fetchHourlyKlines(c: Clients, pair: 'ETH_USDT' | 'BTC_USDT', fromSec: number, toSec: number) {
  const rows = new Map<number, number>();
  for (let s = fromSec; s < toSec; s += 15 * 86_400) {
    const e = Math.min(s + 15 * 86_400, toSec);
    const res = await c.spot.listCandlesticks(pair, { interval: '1h', from: s, to: e });
    for (const r of ((res.body ?? []) as string[][])) {
      const t = Number(r[0]);
      const close = Number(r[2]);
      if (Number.isFinite(t) && Number.isFinite(close) && close > 0) rows.set(t, close);
    }
  }
  return [...rows.entries()].sort((a, b) => a[0] - b[0]);
}

async function fetchSpotNow(c: Clients) {
  const out = { ETH: 0, BTC: 0 };
  for (const base of ['ETH', 'BTC'] as const) {
    const res = await c.spot.listTickers({ currencyPair: `${base}_USDT` });
    const last = Number((res.body?.[0] as { last?: string } | undefined)?.last);
    if (!Number.isFinite(last) || last <= 0) throw new Error(`no spot price for ${base}_USDT`);
    out[base] = last;
  }
  return out;
}

async function fetchSlicesWithMovements(): Promise<{ slices: StrategySliceLeg[]; withMovements: boolean }> {
  const port = process.env.PORT ?? '6688';
  const token = readFileSync('api-token', 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/slices?movements=1`, { headers: { 'x-arb-token': token } });
  if (!res.ok) throw new Error(`GET /api/slices → ${res.status}`);
  const body = (await res.json()) as { data?: { slices?: unknown } };
  const raw = (body.data?.slices ?? []) as Array<{
    kind?: string; createdAt?: number;
    legs?: Array<{ leg?: string; contract?: string; side?: string; unit?: string; qty?: string }>;
    movements?: Array<{ leg?: string | null; delta?: string; observedAt?: number }>;
  }>;
  const legs: StrategySliceLeg[] = [];
  let withMovements = false;
  for (const s of raw) {
    if (s.kind !== 'funding-two-leg') continue;
    const createdAtSec = Math.floor(Number(s.createdAt) / 1000);
    const events = new Map<string, Array<{ ms: number; delta: number }>>();
    for (const m of s.movements ?? []) {
      const delta = Number(m.delta);
      const ms = Number(m.observedAt);
      if (!m.leg || !Number.isFinite(delta) || !Number.isFinite(ms) || ms <= 0) continue;
      events.set(m.leg, [...(events.get(m.leg) ?? []), { ms, delta }]);
    }
    if (Array.isArray(s.movements)) withMovements = true;
    for (const leg of s.legs ?? []) {
      const qty = Number(leg.qty);
      if (!leg.contract || (leg.side !== 'short' && leg.side !== 'long') || leg.unit !== 'base') continue;
      if (!Number.isFinite(qty) || qty < 0) continue;
      const booked = leg.leg ? events.get(leg.leg) : undefined;
      if (!booked && qty <= 0) continue;
      legs.push({ contract: leg.contract, side: leg.side, qty, createdAtSec, ...(booked ? { events: booked } : {}) });
    }
  }
  return { slices: legs, withMovements };
}

function loadLedger(root: string): LedgerRow[] {
  const path = `data/boros-ledger-${root.toLowerCase()}.json`;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { rows?: Array<LedgerRow & { marketId?: number; tokenId?: number }> };
  const seen = new Set<string>();
  const rows: LedgerRow[] = [];
  for (const r of raw.rows ?? []) {
    if (!r || typeof r.id !== 'string' || seen.has(r.id)) continue;
    if (!Number.isFinite(Number(r.timeSec)) || !Number.isFinite(Number(r.settlementToken))) continue;
    seen.add(r.id);
    rows.push(r);
  }
  return rows;
}

async function fetchBorosNow(root: string, ledger: LedgerRow[], spotNow: { ETH: number; BTC: number }) {
  const marketIds = [...new Set(ledger.map((r) => Number((r as { marketId?: number }).marketId)).filter((n) => Number.isInteger(n) && n > 0))];
  const mkts = marketIds.length > 0 ? [...(await fetchBorosMarketsByIds(fetch, marketIds)).values()] : [];
  const zones = await fetchBorosCollaterals(fetch, root, mkts, 0);
  const bal = { ETH: 0, BTC: 0 };
  let rateUpnl = 0;
  for (const z of zones) {
    const base = z.tokenId === 2 ? 'ETH' : z.tokenId === 1 ? 'BTC' : null;
    if (!base) continue;
    for (const g of [z.cross, ...z.isolated]) {
      if (!g) continue;
      // Boros `netBalance` already includes `unrealisedPnl`; subtract it for settled-only collateral.
      const groupUpnlNative = (g.marketPositions ?? []).reduce((sum, mp) => sum + norm18(mp.pnl?.unrealisedPnl), 0);
      bal[base] += norm18(g.netBalance) - groupUpnlNative;
      rateUpnl += groupUpnlNative * spotNow[base];
    }
  }
  return { borosBalanceNow: bal, borosRateUpnlUsd: rateUpnl };
}

async function collectDump(fromSec: number, toSec: number, nowSec: number): Promise<PeriodDump> {
  const cfg = JSON.parse(readFileSync('data/risk-monitor/config.json', 'utf8')) as { root?: string };
  const root = (cfg.root ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(root)) throw new Error('config root is not a 20-byte address');

  const c = makeClients();
  const ledger = loadLedger(root);
  const fromMs = fromSec * 1000;
  const toMs = toSec * 1000;
  const nowMs = nowSec * 1000;
  const fetchNotes: string[] = [];

  const [book, tradeRes, posRes, transfers, ethHr, btcHr, spotNow, sliceRes] = await Promise.all([
    fetchAccountBookRange(c, fromMs - 5 * DAY_MS, toMs),
    fetchTradesRange(c, fromMs, nowMs),
    fetchPositionsAndHistory(c, fromMs, nowMs),
    fetchTransfers(c).catch((err) => {
      fetchNotes.push(`划转明细不可用（${(err as Error).message}）— 内部调仓配对降级`);
      return [] as PeriodTransfer[];
    }),
    fetchHourlyKlines(c, 'ETH_USDT', fromSec - 7_200, Math.max(toSec, nowSec) + 3_600),
    fetchHourlyKlines(c, 'BTC_USDT', fromSec - 7_200, Math.max(toSec, nowSec) + 3_600),
    fetchSpotNow(c),
    fetchSlicesWithMovements().catch((err) => {
      fetchNotes.push(`切片读取失败（${(err as Error).message}）— 无法拆分固定/浮动策略`);
      return { slices: [] as StrategySliceLeg[], withMovements: false };
    }),
  ]);
  fetchNotes.push(...tradeRes.notes);

  let borosBalanceNow: { ETH: number; BTC: number } | null = null;
  let borosRateUpnlUsd: number | null = null;
  try {
    const b = await fetchBorosNow(root, ledger, spotNow);
    borosBalanceNow = b.borosBalanceNow;
    borosRateUpnlUsd = b.borosRateUpnlUsd;
  } catch (err) {
    fetchNotes.push(`Boros 实时抵押品余额读不到（${(err as Error).message}）— 跳过 Boros 币价 MTM 与均权`);
  }

  return {
    version: 1,
    observedAt: nowSec,
    fromSec,
    toSec,
    bookRows: book.rows,
    trades: tradeRes.trades,
    positions: posRes.positions,
    historyPositions: posRes.historyPositions,
    transfers,
    slices: sliceRes.slices,
    slicesWithMovements: sliceRes.withMovements,
    ledger,
    hourlyPrices: { ETH: ethHr, BTC: btcHr },
    spotNow,
    borosBalanceNow,
    borosRateUpnlUsd,
    truncation: { book: book.truncated, trades: tradeRes.truncated },
    fetchNotes,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log(PERIOD_USAGE);
    return;
  }
  assertKnownArgs(argv, PERIOD_FLAGS);
  const asJson = argv.includes('--json');
  const dumpPath = flagValue(argv, '--dump');
  const fromDumpPath = flagValue(argv, '--from-dump');
  const month = flagValue(argv, '--month');
  const from = flagValue(argv, '--from');
  const to = flagValue(argv, '--to');
  const equityRaw = flagValue(argv, '--equity');
  const equityOverride = equityRaw !== undefined ? Number(equityRaw) : undefined;

  let dump: PeriodDump;
  if (fromDumpPath !== undefined) {
    if (dumpPath !== undefined || month !== undefined || from !== undefined || to !== undefined) {
      throw new Error('--from-dump 不能与 --dump/--month/--from/--to 同时使用');
    }
    dump = JSON.parse(readFileSync(fromDumpPath, 'utf8')) as PeriodDump;
    if (!dump || dump.version !== 1) throw new Error(`无效的 dump 版本：${fromDumpPath}`);
  } else {
    if (month === undefined && from === undefined && to === undefined) {
      throw new Error('请指定 --month YYYY-MM、--from/--to 或 --from-dump <path>');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const [win] = resolveWindows({ month, from, to, nowSec });
    dump = await collectDump(win.fromSec, win.toSec, nowSec);
    if (dumpPath !== undefined) {
      mkdirSync(dirname(dumpPath), { recursive: true });
      writeFileSync(dumpPath, JSON.stringify(dump, null, 2), { mode: 0o600 });
    }
  }

  const report = buildPeriodReport(dump, equityOverride);
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else console.log(formatPeriodReport(report));
  process.exitCode = report.partial ? 2 : 0;
}

main().catch((err) => {
  console.error(`期间归因失败：${(err as Error).message}`);
  process.exit(1);
});
