/**
 * Read-only attribution of realized carry income: CrossEx / Hyperliquid funding
 * fees versus Boros settlement, over one or more lookback windows.
 *
 * It answers "is this position actually earning?" without touching state: no
 * orders, no transfers, no ledger writes. Only the two read-only feeds below.
 *
 *   1. CrossEx account book (`listCrossexAccountBook`) — every statement the
 *      CrossEx account posted: FUNDING_FEE, TRADING_FEE, INTEREST_ISOLATED and
 *      TRANSFER_IN/OUT. Transfers are principal moves, never income, so they are
 *      counted separately and excluded from both net figures.
 *   2. The local Boros settlement ledger (`data/boros-ledger-<root>.json`,
 *      the same file risk_monitor.py reads). `settlementToken` is already net of
 *      its fee, so the fee is never subtracted twice.
 *
 * USD conversion: USDT/USDC at the project-wide 1:1 assumption; ETH/BTC at the
 * Gate spot last price observed by this run. That differs slightly from the
 * risk report, which prices collateral from Boros market metadata.
 *
 *   npx tsx scripts/attribute_carry.ts
 *   npx tsx scripts/attribute_carry.ts --hours 24,72,168 --equity 3813
 *   npx tsx scripts/attribute_carry.ts --from 2026-11-01 --to 2026-12-01 --equity 12305
 *   npx tsx scripts/attribute_carry.ts --json
 *
 * `--hours` looks back from now; `--from/--to` name one closed range in Taipei
 * time. They are mutually exclusive, so an explicit month never has to be
 * reconstructed by subtracting one lookback from another.
 *
 * Exit codes: 0 = computed; 2 = computed but a window exceeds what a feed
 * covers (or paging hit its cap), so the totals for that window are partial;
 * 1 = query or config failure, do not read the numbers as a verdict.
 */
import { readFileSync } from 'node:fs';
import { makeClients } from '../src/core/clients';
import {
  PAGE_LIMIT,
  buildWindowReport,
  fetchAccountBook,
  hasCoverageGap,
  resolveWindows,
  assertKnownArgs,
  flagValue,
  type LedgerRow,
  type TradeFill,
} from './attribute_carry_core';
import { buildStrategySplit, type StrategyPosition, type StrategySliceLeg } from './strategy_split';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

const fmt = (n: number, digits = 4) => (n >= 0 ? '+' : '') + n.toFixed(digits);

const kindLabel = { fixed: '固定利差(四腿/三腿)', floating: '浮动利差(两腿)', unknown: '无法归类' } as const;

/** Read the terminal's slice record: `funding-two-leg` is the floating book.
 * Asks for the booked movements too: without them a slice redeemed inside the
 * window would be treated as never floating, and its funding plus its closing
 * fees would be charged to the fixed book. */
async function readSlices(): Promise<{ legs: StrategySliceLeg[]; withMovements: boolean }> {
  const port = process.env.PORT ?? '6688';
  const token = readFileSync('api-token', 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/slices?movements=1`, { headers: { 'x-arb-token': token } });
  if (!res.ok) throw new Error(`GET /api/slices → ${res.status}`);
  const body = (await res.json()) as { data?: { slices?: unknown } };
  const slices = (body.data?.slices ?? []) as Array<{
    kind?: string; createdAt?: number;
    legs?: Array<{ leg?: string; contract?: string; side?: string; unit?: string; qty?: string }>;
    movements?: Array<{ leg?: string | null; delta?: string; observedAt?: number }>;
  }>;
  const legs: StrategySliceLeg[] = [];
  let withMovements = false;
  for (const s of slices) {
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
      // A redeemed leg (qty 0, booked history) stays in: it was floating
      // before the redemption and that history belongs to the floating book.
      if (!booked && qty <= 0) continue;
      legs.push({
        contract: leg.contract, side: leg.side, qty, createdAtSec,
        ...(booked ? { events: booked } : {}),
      });
    }
  }
  return { legs, withMovements };
}

/**
 * Live venue positions with the initial margin each one occupies — the perp
 * half of a strategy's capital, exactly the figure the position page shows.
 */
async function readPositions(c: ReturnType<typeof makeClients>): Promise<StrategyPosition[]> {
  const body = ((await c.crossEx.listCrossexPositions()).body ?? []) as Array<{
    positionId?: string; symbol?: string; positionQty?: string; initialMargin?: string;
  }>;
  const out: StrategyPosition[] = [];
  for (const p of body) {
    const qty = Number(p.positionQty);
    if (!p.positionId || !p.symbol || !Number.isFinite(qty) || qty === 0) continue;
    const margin = Math.abs(Number(p.initialMargin));
    out.push({ positionId: p.positionId, symbol: p.symbol, qty, marginUsd: Number.isFinite(margin) ? margin : 0 });
  }
  return out;
}

/**
 * Boros initial margin per coin from the position page (`/api/asset-view`), the
 * only feed that prices a Boros leg's margin. A locked spread's capital is its
 * perps PLUS this; without it the return would be flattered, so a failure is
 * reported as a gap and the fixed buckets' annualisation stays empty.
 */
async function readBorosMargin(root: string): Promise<Record<string, number>> {
  const port = process.env.PORT ?? '6688';
  const token = readFileSync('api-token', 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/asset-view/${root}`, { headers: { 'x-arb-token': token } });
  if (!res.ok) throw new Error(`GET /api/asset-view → ${res.status}`);
  const body = (await res.json()) as { data?: { assets?: Array<{ base?: string; borosOpen?: Array<{ imUsd?: number }> }> } };
  const out: Record<string, number> = {};
  for (const asset of body.data?.assets ?? []) {
    if (!asset.base) continue;
    const usd = (asset.borosOpen ?? []).reduce((sum, leg) => sum + (Number.isFinite(leg.imUsd) ? Number(leg.imUsd) : 0), 0);
    if (usd > 0) out[asset.base] = usd;
  }
  return out;
}

/** Trade fills, the only feed naming the CONTRACT a fee was charged on. */
async function readFills(c: ReturnType<typeof makeClients>, fromMs: number) {
  const fills: TradeFill[] = [];
  const notes: string[] = [];
  let capped = false;
  for (let page = 1; page <= 50; page += 1) {
    const body = ((await c.crossEx.listCrossexHistoryTrades({ page, limit: PAGE_LIMIT, from: fromMs })).body ?? []) as Array<{
      symbol?: string; fee?: string; feeCoin?: string; createTime?: string; qty?: string;
    }>;
    for (const f of body) {
      const atMs = Number(f.createTime);
      const sec = Math.floor(atMs / 1000);
      const fee = Number(f.fee);
      const qty = Number(f.qty);
      if (!f.symbol || !Number.isFinite(sec) || !Number.isFinite(fee)) continue;
      if (f.feeCoin && !['USDT', 'USDC'].includes(f.feeCoin)) {
        notes.push(`成交手续费以 ${f.feeCoin} 计（未折算）· ${f.symbol}`);
        continue;
      }
      if (sec * 1000 < fromMs) continue;
      fills.push({
        symbol: f.symbol, sec, feeUsd: Math.abs(fee),
        ...(Number.isFinite(atMs) ? { atMs } : {}), ...(Number.isFinite(qty) && qty > 0 ? { qty } : {}),
      });
    }
    if (body.length < PAGE_LIMIT) break;
    if (page === 50) capped = true;
  }
  if (capped) notes.push('成交记录达到 50 页上限 — 分币手续费不完整');
  return { fills, notes };
}

const stamp = (sec: number) =>
  new Date(sec * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Taipei', hour12: false });

/** Gate spot last price; the same quote the terminal treats as ~spot. */
async function spotPrices(c: ReturnType<typeof makeClients>): Promise<{ ETH: number; BTC: number }> {
  const out = { ETH: 0, BTC: 0 };
  for (const base of ['ETH', 'BTC'] as const) {
    const res = await c.spot.listTickers({ currencyPair: `${base}_USDT` });
    const last = Number((res.body?.[0] as { last?: string } | undefined)?.last);
    if (!Number.isFinite(last) || last <= 0) throw new Error(`no spot price for ${base}_USDT`);
    out[base] = last;
  }
  return out;
}

function loadLedger(root: string) {
  const path = `data/boros-ledger-${root.toLowerCase()}.json`;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { rows?: LedgerRow[] };
  const seen = new Set<string>();
  const rows: LedgerRow[] = [];
  for (const r of raw.rows ?? []) {
    if (!r || typeof r.id !== 'string' || seen.has(r.id)) continue;
    const sec = Number(r.timeSec);
    const amt = Number(r.settlementToken);
    if (!Number.isFinite(sec) || sec <= 0 || !Number.isFinite(amt)) continue;
    seen.add(r.id);
    rows.push(r);
  }
  return rows;
}

/** Terminal width: a CJK glyph takes two columns, so padEnd alone misaligns. */
const widthOf = (text: string) =>
  [...text].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1), 0);
const padTo = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - widthOf(text)));

/** Thousands separator for margin, the one figure read at a glance. */
const money = (n: number) => n.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

interface Cell {
  netUsd: number | null;
  marginUsd: number | null;
  annualizedOnMargin: number | null;
}

/** `净 / 保证金 / 年化`, the three numbers a construction is judged by. */
function cellOf(s: Cell | undefined): string {
  if (!s) return '—';
  const net = s.netUsd === null ? '未知' : fmt(s.netUsd, 2);
  const margin = s.marginUsd === null ? '未知' : money(s.marginUsd);
  const annual = s.annualizedOnMargin === null
    ? '未知'
    : `${s.annualizedOnMargin >= 0 ? '+' : ''}${(s.annualizedOnMargin * 100).toFixed(1)}%`;
  return `${net} / ${margin} / ${annual}`;
}

/** Sum of a kind's buckets; a null anywhere makes the total null, never a guess. */
function combine(list: Cell[], hours: number): Cell {
  const net = list.length === 0 || list.some((s) => s.netUsd === null)
    ? null
    : list.reduce((a, s) => a + (s.netUsd as number), 0);
  const margin = list.length === 0 || list.some((s) => s.marginUsd === null)
    ? null
    : list.reduce((a, s) => a + (s.marginUsd as number), 0);
  const annualizedOnMargin = net !== null && margin !== null && margin > 0
    ? (net * (365 * 24)) / hours / margin
    : null;
  return { netUsd: net, marginUsd: margin, annualizedOnMargin };
}

/** One row per coin, fixed and floating side by side, then the two totals. */
function printCoinTable(w: ReturnType<typeof buildWindowReport>) {
  const buckets = w.byStrategy ?? [];
  const pick = (base: string, kind: string) => buckets.find((s) => s.base === base && s.kind === kind);
  const bases = [...new Set(buckets.filter((s) => s.kind !== 'unknown').map((s) => s.base))];
  const fixed = buckets.filter((s) => s.kind === 'fixed');
  const floating = buckets.filter((s) => s.kind === 'floating');
  console.log(`  ${padTo('币种', 6)}${padTo('固定利差 净/保证金/年化', 30)}浮动利差 净/保证金/年化`);
  for (const base of bases) {
    console.log(`  ${padTo(base, 6)}${padTo(cellOf(pick(base, 'fixed')), 30)}${cellOf(pick(base, 'floating'))}`);
  }
  const unplaced = buckets.filter((s) => s.kind === 'unknown');
  if (unplaced.length > 0) console.log(`  ${padTo('未归类', 6)}${cellOf(combine(unplaced, w.hours))}`);
  console.log(`  ${padTo('小计', 6)}${padTo(cellOf(combine(fixed, w.hours)), 30)}${cellOf(combine(floating, w.hours))}`);
}

/** `7d`/`24h` for the default lookbacks, otherwise the window's own length. */
const windowLabel = (hours: number) =>
  hours === 168 ? '7d' : hours === 24 ? '24h' : `${Number(hours.toFixed(2))}h`;

async function main() {
  assertKnownArgs(argv);
  const equity = Number(flagValue(argv, '--equity'));
  const nowSec = Math.floor(Date.now() / 1000);
  const windows = resolveWindows({
    hours: flagValue(argv, '--hours'),
    from: flagValue(argv, '--from'),
    to: flagValue(argv, '--to'),
    nowSec,
  });
  // One read span covers every window: the widest range asked for.
  const fromSec = Math.min(...windows.map((w) => w.fromSec));
  const toSec = Math.max(...windows.map((w) => w.toSec));
  const fromMs = fromSec * 1000;
  const cfg = JSON.parse(readFileSync('data/risk-monitor/config.json', 'utf8')) as { root?: string };
  const root = (cfg.root ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(root)) throw new Error('config root is not a 20-byte address');

  const c = makeClients();
  const [book, prices, ledger] = await Promise.all([
    fetchAccountBook(c.crossEx, fromMs, toSec * 1000),
    spotPrices(c),
    Promise.resolve(loadLedger(root)),
  ]);

  /* Per coin × construction. Every piece is optional and self-reporting: a
     failed slice or fill read degrades the split, never the totals. */
  const splitNotes: string[] = [];
  let split = null as ReturnType<typeof buildStrategySplit> | null;
  let fills: TradeFill[] | null = null;
  let splitGap: string | null = null;
  try {
    const [positions, slices, borosMargin] = await Promise.all([
      readPositions(c),
      readSlices(),
      readBorosMargin(root).catch((err) => {
        splitNotes.push(`Boros 保证金读不到（${(err as Error).message}）— 固定利差的保证金与年化留空`);
        return null;
      }),
    ]);
    // A Boros leg settles hourly, so a coin that settled inside the longest
    // window still holds one; its residual perp quantity is that hedge.
    const borosCoins = new Set<string>();
    for (const r of ledger) {
      if (Number(r.timeSec) <= fromSec) continue;
      const tokenId = /^0x[0-9a-f]{40}[0-9a-f]{4}([0-9a-f]{2})[0-9a-f]{6}$/.exec(String(r.marketAcc ?? '').toLowerCase())?.[1];
      const base = tokenId === '02' ? 'ETH' : tokenId === '01' ? 'BTC' : null;
      if (base) borosCoins.add(base);
    }
    split = buildStrategySplit({ positions, slices: slices.legs, borosCoins, borosMargin });
    if (!slices.withMovements) {
      splitNotes.push('切片变动历史不可用（GET /api/slices 未返回 movements）— 窗口内被赎回的切片，其资金费与平仓费可能被记入固定利差');
    }
  } catch (err) {
    splitGap = `策略分类不可用（${(err as Error).message}）— 下方按币种×策略的数字缺失`;
  }
  if (split) {
    try {
      const read = await readFills(c, fromMs);
      fills = read.fills;
      splitNotes.push(...read.notes);
    } catch (err) {
      splitNotes.push(`成交记录读不到（${(err as Error).message}）— 分币手续费显示为未知`);
    }
  }

  const report = windows.map((w) => buildWindowReport({
    fromSec: w.fromSec,
    toSec: w.toSec,
    bookRows: book.rows,
    ledger,
    prices,
    equityUsd: equity,
    split,
    fills,
    splitGap,
  }));
  const partial = hasCoverageGap(report, book.truncated);

  if (asJson) {
    console.log(JSON.stringify({ observedAt: nowSec, prices, equityUsd: Number.isFinite(equity) ? equity : null, truncated: book.truncated, partial, splitNotes, windows: report }, null, 2));
  } else {
    console.log(`资金费 vs Boros 结算归因  快照 ${stamp(nowSec)}（台北）`);
    console.log(`价格：ETH ${prices.ETH} / BTC ${prices.BTC}（Gate 现货最新价）· USDT/USDC 按 1:1`);
    // A past window keeps today's margin and equity denominators; say so rather
    // than let the annualised figures read as measured.
    if (toSec < nowSec - 60) {
      console.log(`⚠ 窗口结束于过去：保证金与权益取当前快照，分币与折权益年化仅作尺度参考`);
    }
    for (const note of splitNotes) console.log(`⚠ ${note}`);
    for (const w of report) {
      console.log(`\n【${windowLabel(w.hours)}】${stamp(w.fromSec)} → ${stamp(w.toSec)}`);
      if (w.byStrategy) printCoinTable(w);
      const venues = w.funding.byVenue.map((f) => `${f.venue} ${fmt(f.usd, 2)}`).join(' / ');
      const boros = w.boros.pools.map((p) => `${p.pool.replace(' cross', '')} ${fmt(p.usd, 2)}`).join(' / ');
      console.log(`  资金费 ${fmt(w.funding.usd)} USD（${venues || '无'}）· Boros ${fmt(w.boros.usd)} USD（${boros || '无'}）`);
      const equityApr = w.annualizedOnEquity === null ? '' : ` · 折权益年化 ${(w.annualizedOnEquity * 100).toFixed(1)}%`;
      console.log(`  ══ 毛净 ${fmt(w.netExclFeesUsd)} · 费用 ${fmt(w.tradingFee.usd)} · 利息 ${fmt(w.interest.usd)}`
        + ` → 净 ${fmt(w.netInclFeesUsd)}（日均 ${fmt(w.perDayUsd)}）${equityApr}`);
      if (w.excludedTransfers > 0) console.log(`     已排除 ${w.excludedTransfers} 笔划转（本金移动）`);
      if (w.unsupportedCoins.length > 0) console.log(`     ⚠ 未折算币种：${w.unsupportedCoins.join(', ')}（已跳过，合计偏低）`);
      for (const p of w.boros.pools.filter((x) => x.unknownPrice)) {
        console.log(`     ⚠ ${p.pool} 无可用价：${p.native.toPrecision(6)} 原生币未折算成 USD`);
      }
      if (w.boros.partial) console.log(`     ⚠ Boros 账本覆盖不足：最早记录 ${w.boros.firstEventSec ? stamp(w.boros.firstEventSec) : '缺失'}，本窗口结算可能不完整`);
      for (const note of w.strategyProblems) console.log(`     ⚠ ${note}`);
      if (w.strategyGap) console.log(`     ⚠ ${w.strategyGap}`);
    }
    console.log(`\n结论：读数为已实现收付，不含未结算浮盈亏；单窗口样本不足以外推年化。${partial ? ' 存在覆盖缺口，见上方 ⚠。' : ''}`);
  }
  // exitCode, not exit(): a piped stdout write must drain before the process ends.
  process.exitCode = partial ? 2 : 0;
}

main().catch((err) => {
  console.error(`归因失败：${(err as Error).message}`);
  process.exit(1);
});
