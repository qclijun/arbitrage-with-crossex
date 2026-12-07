export const PAGE_LIMIT = 100;
export const MAX_PAGES = 200;

import { coinOfSymbol, residualKind, type StrategySplit, type SpreadKind } from './strategy_split';
import {
  CARRY_USAGE,
  assertKnownArgs,
  flagValue,
  hasHelpFlag,
  parseTaipeiMonth,
  parseTaipeiTime,
  resolveWindows,
  type Window,
} from './attribute_windows';

export {
  CARRY_USAGE,
  assertKnownArgs,
  flagValue,
  hasHelpFlag,
  parseTaipeiMonth,
  parseTaipeiTime,
  resolveWindows,
  type Window,
};

const STABLE = new Set(['USDT', 'USDC']);
const TOKEN_SYMBOL: Record<string, { base: 'ETH' | 'BTC' | null; label: string }> = {
  '2': { base: 'ETH', label: 'ETH cross' },
  '1': { base: 'BTC', label: 'BTC cross' },
};

export interface AccountRow {
  id?: string;
  statementType: string;
  exchangeType: string;
  coin: string;
  change: string;
  createTime: string;
  /** `<positionId>_<periodEndSec>` on FUNDING_FEE — the only coin handle a
   * funding row has. Absent on fees and interest. */
  businessId?: string;
}

export interface LedgerRow {
  id: string;
  marketAcc: string;
  timeSec: number;
  settlementToken: string;
}

/** One filled trade, the only feed that names the CONTRACT a fee was charged on. */
export interface TradeFill {
  symbol: string;
  sec: number;
  /** Positive cost in USD (the venue reports a negative change). */
  feeUsd: number;
  /** Fill instant and base size: together they let the split recognise the
   * fill as the slice movement it caused, instead of pro-rating by the book
   * that happens to be open now. */
  atMs?: number;
  qty?: number;
}

/** One coin × construction the window's dollars came from. */
export interface StrategyBucketOut {
  base: string;
  kind: SpreadKind;
  fundingByVenue: Array<{ venue: string; usd: number }>;
  fundingUsd: number;
  borosUsd: number;
  /** Null when the fill feed could not be read, never zero. */
  feeUsd: number | null;
  netExclFeesUsd: number;
  netUsd: number | null;
  /** Initial margin this construction occupies now: perps + (fixed only) Boros. */
  marginUsd: number | null;
  /** `netUsd` extrapolated to a year over `marginUsd`; null when either is unknown. */
  annualizedOnMargin: number | null;
}

/** A settlement in the last day identifies a leg that is still open now.
 * A historical query's left edge must not resurrect a leg closed weeks ago. */
export function recentBorosCoins(ledger: LedgerRow[], nowSec: number): Set<string> {
  const coins = new Set<string>();
  for (const r of ledger) {
    const sec = Number(r.timeSec);
    if (sec <= nowSec - 24 * 3600 || sec > nowSec) continue;
    const tokenId = /^0x[0-9a-f]{40}[0-9a-f]{4}([0-9a-f]{2})[0-9a-f]{6}$/
      .exec(String(r.marketAcc ?? '').toLowerCase())?.[1];
    const base = tokenId === '02' ? 'ETH' : tokenId === '01' ? 'BTC' : null;
    if (base) coins.add(base);
  }
  return coins;
}

interface AccountBookClient {
  listCrossexAccountBook(request: { limit: number; page: number; from: number; to: number }): Promise<{ body?: unknown }>;
}

/** Every statement in (from, to], paging until the feed is exhausted. */
export async function fetchAccountBook(c: AccountBookClient, fromMs: number, toMs: number) {
  const rows: AccountRow[] = [];
  const seen = new Set<string>();
  let page = 1;
  let truncated = false;
  for (; page <= MAX_PAGES; page += 1) {
    const res = await c.listCrossexAccountBook({ limit: PAGE_LIMIT, page, from: fromMs, to: toMs });
    const batch = (res.body ?? []) as AccountRow[];
    if (batch.length === 0) break;
    for (const r of batch) {
      if (r.id) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
      }
      const t = Number(r.createTime);
      if (!Number.isFinite(t)) continue;
      if (t > fromMs && t <= toMs) rows.push(r);
    }
    if (batch.length < PAGE_LIMIT) break;
    if (page === MAX_PAGES) truncated = true;
  }
  return { rows, truncated };
}

interface TradeFillClient {
  listCrossexHistoryTrades(request: { limit: number; page: number; from: number; to: number }): Promise<{ body?: unknown }>;
}

/** Every fill in (fromMs, toMs], with no read beyond the requested right edge. */
export async function fetchTradeFills(c: TradeFillClient, fromMs: number, toMs: number) {
  const fills: TradeFill[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (let page = 1; page <= 50; page += 1) {
    const body = ((await c.listCrossexHistoryTrades({ page, limit: PAGE_LIMIT, from: fromMs, to: toMs })).body ?? []) as Array<{
      transactionId?: string; symbol?: string; fee?: string; feeCoin?: string; createTime?: string; qty?: string;
    }>;
    for (const f of body) {
      if (f.transactionId) {
        if (seen.has(f.transactionId)) continue;
        seen.add(f.transactionId);
      }
      const atMs = Number(f.createTime);
      if (!f.symbol || !Number.isFinite(atMs) || atMs <= fromMs || atMs > toMs) continue;
      const fee = Number(f.fee);
      const qty = Number(f.qty);
      if (!Number.isFinite(fee)) continue;
      if (f.feeCoin && !['USDT', 'USDC'].includes(f.feeCoin)) {
        notes.push(`成交手续费以 ${f.feeCoin} 计（未折算）· ${f.symbol}`);
        continue;
      }
      fills.push({
        symbol: f.symbol, sec: Math.floor(atMs / 1000), feeUsd: Math.abs(fee), atMs,
        ...(Number.isFinite(qty) && qty > 0 ? { qty } : {}),
      });
    }
    if (body.length < PAGE_LIMIT) break;
    if (page === 50) truncated = true;
  }
  if (truncated) notes.push('成交记录达到 50 页上限 — 分币手续费不完整');
  return { fills, notes, truncated };
}

export function buildWindowReport(input: {
  fromSec: number;
  toSec: number;
  bookRows: AccountRow[];
  ledger: LedgerRow[];
  prices: { ETH: number; BTC: number };
  equityUsd?: number | null;
  /** Positions, slices and fees behind the per-coin × construction split. */
  split?: StrategySplit | null;
  fills?: TradeFill[] | null;
  /** Why the split is missing, when it is; a gap, not a zero. */
  splitGap?: string | null;
}) {
  const { fromSec, toSec, bookRows, ledger, prices, equityUsd } = input;
  const hours = (toSec - fromSec) / 3600;
  if (!(hours > 0)) throw new Error('window needs fromSec < toSec');
  const fromMs = fromSec * 1000;
  const funding = new Map<string, number>();
  const fees = new Map<string, number>();
  const interest = new Map<string, number>();
  const unsupported = new Set<string>();
  let transfers = 0;
  for (const r of bookRows) {
    const t = Number(r.createTime);
    if (!(t > fromMs && t <= toSec * 1000)) continue;
    if (r.statementType === 'TRANSFER_IN' || r.statementType === 'TRANSFER_OUT') {
      transfers += 1;
      continue;
    }
    if (!STABLE.has(r.coin)) {
      unsupported.add(r.coin);
      continue;
    }
    const venue = r.exchangeType || 'UNKNOWN';
    const usd = Number(r.change);
    const bucket = r.statementType.startsWith('FUNDING')
      ? funding
      : r.statementType.startsWith('TRADING')
        ? fees
        : r.statementType.startsWith('INTEREST')
          ? interest
          : null;
    if (!bucket) continue;
    bucket.set(venue, (bucket.get(venue) ?? 0) + usd);
  }

  const sums = (m: Map<string, number>) => [...m.entries()].map(([venue, usd]) => ({ venue, usd }));
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const fundingUsd = total(funding);
  const norm = (tokenId: string) => (/^[0-9a-f]{2}$/.test(tokenId) ? String(parseInt(tokenId, 16)) : tokenId);
  const price = (tokenId: string) => (norm(tokenId) === '2' ? prices.ETH : norm(tokenId) === '1' ? prices.BTC : 0);

  const pools = new Map<string, { tokenId: string; native: number; events: number; firstSec: number }>();
  for (const r of ledger) {
    const sec = Number(r.timeSec);
    if (sec <= fromSec || sec > toSec) continue;
    const acc = String(r.marketAcc ?? '').toLowerCase();
    // 0x · root(40) · accountId(4) · tokenId(2) · marketId(6)
    const tokenId = /^0x[0-9a-f]{40}[0-9a-f]{4}([0-9a-f]{2})[0-9a-f]{6}$/.exec(acc)?.[1] ?? '??';
    const key = `${tokenId}:${acc.slice(-6)}`;
    const p = pools.get(key) ?? { tokenId, native: 0, events: 0, firstSec: sec };
    p.native += Number(r.settlementToken);
    p.events += 1;
    p.firstSec = Math.min(p.firstSec, sec);
    pools.set(key, p);
  }
  const borosPools = [...pools.entries()].map(([key, p]) => {
    const q = price(p.tokenId);
    return {
      pool: TOKEN_SYMBOL[norm(p.tokenId)]?.label ?? `tokenId ${p.tokenId} (${key})`,
      tokenId: p.tokenId,
      base: TOKEN_SYMBOL[norm(p.tokenId)]?.base ?? null,
      native: p.native,
      usd: p.native * q,
      // No quote for this token: the USD total would silently understate.
      unknownPrice: q === 0,
      events: p.events,
      firstEventSec: p.firstSec,
    };
  });
  const borosUsd = borosPools.reduce((a, p) => a + p.usd, 0);
  const ledgerSpanSec = ledger.length > 0 ? Math.min(...ledger.map((r) => Number(r.timeSec))) : null;
  const ledgerPartial = ledgerSpanSec === null || ledgerSpanSec > fromSec;
  const netExclFees = fundingUsd + borosUsd;
  const netInclFees = netExclFees + total(fees) + total(interest);
  const perDay = (netInclFees * 24) / hours;
  const validEquity = typeof equityUsd === 'number' && Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : null;

  /* Per coin × construction. Funding rows know their positionId but not their
     coin, so they are placed through the live position that paid them; a
     position the venue has since closed cannot be placed and is reported as
     未归类 rather than folded into a coin. */
  const split = input.split ?? null;
  const fills = input.fills ?? null;
  const UNPLACED = '未归类';
  const buckets = new Map<string, {
    base: string; kind: SpreadKind; funding: Map<string, number>; boros: number; fee: number;
    margin: number; marginKnown: boolean;
  }>();
  const bucketOf = (base: string, kind: SpreadKind) => {
    const key = `${base}|${kind}`;
    const found = buckets.get(key) ?? {
      base, kind, funding: new Map<string, number>(), boros: 0, fee: 0, margin: 0, marginKnown: true,
    };
    buckets.set(key, found);
    return found;
  };
  const structural: string[] = [];
  const notes: string[] = [];
  if (split) {
    for (const r of bookRows) {
      if (!r.statementType.startsWith('FUNDING') || !STABLE.has(r.coin)) continue;
      const t = Number(r.createTime);
      if (!(t > fromMs && t <= toSec * 1000)) continue;
      const usd = Number(r.change);
      if (!Number.isFinite(usd)) continue;
      const ref = split.position.get(String(r.businessId ?? '').split('_')[0]) ?? null;
      const sec = Math.floor(t / 1000);
      const floating = ref ? split.share(ref.symbol, ref.side, sec) : 0;
      const venue = r.exchangeType || 'UNKNOWN';
      if (floating > 0) {
        const b = bucketOf(ref?.coin ?? UNPLACED, 'floating');
        b.funding.set(venue, (b.funding.get(venue) ?? 0) + usd * floating);
      }
      if (1 - floating > 1e-12) {
        const b = bucketOf(ref?.coin ?? UNPLACED, residualKind(split, ref?.coin ?? null));
        b.funding.set(venue, (b.funding.get(venue) ?? 0) + usd * (1 - floating));
      }
    }
    for (const p of borosPools) {
      // A Boros leg is the locked side of its spread by definition.
      bucketOf(p.base ?? UNPLACED, 'fixed').boros += p.usd;
    }
    if (fills) {
      // Only this window's fills: the caller reads one span for every window.
      const windowed = fills.filter((f) => f.sec > fromSec && f.sec <= toSec);
      const fillsTotal = windowed.reduce((a, f) => a + f.feeUsd, 0);
      // The book posts fees as a negative change; the fills carry a magnitude.
      if (Math.abs(fillsTotal + total(fees)) > 0.5) {
        notes.push(`成交流水手续费合计 ${fillsTotal.toFixed(2)} 与账本 ${total(fees).toFixed(2)} 不符 — 分币费用为近似值`);
      }
      for (const f of windowed) {
        const floating = f.atMs === undefined
          ? split.shareEither(f.symbol, Math.round(f.sec))
          : split.fillShare(f.symbol, f.atMs, f.qty ?? 0);
        const base = coinOfSymbol(f.symbol);
        if (floating > 0) bucketOf(base ?? UNPLACED, 'floating').fee += f.feeUsd * floating;
        if (1 - floating > 1e-12) bucketOf(base ?? UNPLACED, residualKind(split, base)).fee += f.feeUsd * (1 - floating);
      }
    }
    // Capital is a stock, so it is counted once per position at the window end,
    // never per settlement row.
    for (const ref of split.position.values()) {
      const margin = split.perpMargin.get(`${ref.symbol}|${ref.side}`) ?? 0;
      const floating = split.share(ref.symbol, ref.side, toSec);
      if (floating > 0) bucketOf(ref.coin ?? UNPLACED, 'floating').margin += margin * floating;
      if (1 - floating > 1e-12) bucketOf(ref.coin ?? UNPLACED, residualKind(split, ref.coin)).margin += margin * (1 - floating);
    }
    if (split.borosMargin) {
      for (const [coin, usd] of split.borosMargin) {
        if (split.fixedCoins.has(coin)) bucketOf(coin, 'fixed').margin += usd;
      }
    } else {
      // Perp margin alone would overstate a locked spread's return, so the
      // bucket reports no capital and no return, and the window counts as a gap.
      for (const coin of split.fixedCoins) {
        bucketOf(coin, 'fixed').marginKnown = false;
        structural.push(`${coin}: 未取到 Boros 保证金 — 固定利差的保证金与年化留空`);
      }
    }
    structural.push(...split.problems);
  }
  const kindOrder: Record<SpreadKind, number> = { fixed: 0, floating: 1, unknown: 2 };
  const byStrategy: StrategyBucketOut[] | null = split
    ? [...buckets.values()]
      .filter((b) => b.margin > 0 || b.boros !== 0 || b.fee !== 0
        || [...b.funding.values()].some((v) => Math.abs(v) > 1e-9))
      .sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.base.localeCompare(b.base))
      .map((b) => {
        const fundingUsd = [...b.funding.values()].reduce((a, v) => a + v, 0);
        const netExclFees = fundingUsd + b.boros;
        const netUsd = fills ? netExclFees - b.fee : null;
        const marginUsd = b.marginKnown && b.margin > 0 ? b.margin : null;
        const annualizedOnMargin = netUsd !== null && marginUsd !== null
          ? (netUsd * (365 * 24)) / hours / marginUsd
          : null;
        return {
          base: b.base,
          kind: b.kind,
          fundingByVenue: [...b.funding.entries()].map(([venue, usd]) => ({ venue, usd })),
          fundingUsd,
          borosUsd: b.boros,
          feeUsd: fills ? -b.fee : null,
          netExclFeesUsd: netExclFees,
          netUsd,
          marginUsd,
          annualizedOnMargin,
        };
      })
    : null;
  const strategyGap = (input.splitGap ?? null) ?? (structural[0] ?? null);

  return {
    hours,
    fromSec,
    toSec,
    funding: { byVenue: sums(funding), usd: fundingUsd },
    tradingFee: { byVenue: sums(fees), usd: total(fees) },
    interest: { byVenue: sums(interest), usd: total(interest) },
    boros: { pools: borosPools, usd: borosUsd, partial: ledgerPartial, firstEventSec: ledgerSpanSec },
    netExclFeesUsd: netExclFees,
    netInclFeesUsd: netInclFees,
    perDayUsd: perDay,
    annualizedOnEquity: validEquity === null ? null : (perDay * 365) / validEquity,
    excludedTransfers: transfers,
    unsupportedCoins: [...unsupported],
    byStrategy,
    strategyProblems: [...structural, ...notes],
    strategyGap,
  };
}

export function hasCoverageGap(
  report: ReturnType<typeof buildWindowReport>[],
  bookTruncated: boolean,
  fillsTruncated = false,
) {
  return report.some(
    (r) => r.boros.partial || r.unsupportedCoins.length > 0 || r.boros.pools.some((p) => p.unknownPrice)
      || r.strategyGap !== null,
  ) || bookTruncated || fillsTruncated;
}
