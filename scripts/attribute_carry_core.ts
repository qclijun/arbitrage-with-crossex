export const PAGE_LIMIT = 100;
export const MAX_PAGES = 200;

const STABLE = new Set(['USDT', 'USDC']);
const TOKEN_SYMBOL: Record<string, { base: 'ETH' | 'BTC' | null; label: string }> = {
  '2': { base: 'ETH', label: 'ETH cross' },
  '1': { base: 'BTC', label: 'BTC cross' },
};

export interface AccountRow {
  statementType: string;
  exchangeType: string;
  coin: string;
  change: string;
  createTime: string;
}

export interface LedgerRow {
  id: string;
  marketAcc: string;
  timeSec: number;
  settlementToken: string;
}

interface AccountBookClient {
  listCrossexAccountBook(request: { limit: number; page: number; from: number; to: number }): Promise<{ body?: unknown }>;
}

/** Every statement in (from, to], paging until the feed is exhausted. */
export async function fetchAccountBook(c: AccountBookClient, fromMs: number, toMs: number) {
  const rows: AccountRow[] = [];
  let page = 1;
  let truncated = false;
  for (; page <= MAX_PAGES; page += 1) {
    const res = await c.listCrossexAccountBook({ limit: PAGE_LIMIT, page, from: fromMs, to: toMs });
    const batch = (res.body ?? []) as AccountRow[];
    if (batch.length === 0) break;
    for (const r of batch) {
      const t = Number(r.createTime);
      if (!Number.isFinite(t)) continue;
      if (t > fromMs && t <= toMs) rows.push(r);
    }
    if (batch.length < PAGE_LIMIT) break;
    if (page === MAX_PAGES) truncated = true;
  }
  return { rows, truncated };
}

export function buildWindowReport(input: {
  hours: number;
  nowSec: number;
  bookRows: AccountRow[];
  ledger: LedgerRow[];
  prices: { ETH: number; BTC: number };
  equityUsd?: number | null;
}) {
  const { hours, nowSec, bookRows, ledger, prices, equityUsd } = input;
  const fromSec = nowSec - hours * 3600;
  const fromMs = fromSec * 1000;
  const funding = new Map<string, number>();
  const fees = new Map<string, number>();
  const interest = new Map<string, number>();
  const unsupported = new Set<string>();
  let transfers = 0;
  for (const r of bookRows) {
    const t = Number(r.createTime);
    if (!(t > fromMs && t <= nowSec * 1000)) continue;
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
    if (sec <= fromSec || sec > nowSec) continue;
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

  return {
    hours,
    fromSec,
    toSec: nowSec,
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
  };
}

export function hasCoverageGap(report: ReturnType<typeof buildWindowReport>[], bookTruncated: boolean) {
  return report.some(
    (r) => r.boros.partial || r.unsupportedCoins.length > 0 || r.boros.pools.some((p) => p.unknownPrice),
  ) || bookTruncated;
}
