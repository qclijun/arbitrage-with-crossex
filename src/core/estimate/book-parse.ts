/**
 * Pure per-venue symbol mapping and public orderbook normalization.
 * Kept free of HTTP/proxy dependencies; re-exported through `./books`.
 */

export interface NormalizedBook {
  /** [price, baseQty], sorted best-first: bids desc, asks asc. */
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  ts: number;
  /** A side filled every requested level, so the venue holds more beyond it. */
  cut?: { bids: boolean; asks: boolean };
}

type Level = [number, number];

/** The venue's own instrument id for a CrossEx BASE/QUOTE; null = venue unsupported. */
export function nativeSymbol(exchange: string, base: string, quote: string): string | null {
  switch (exchange.toUpperCase()) {
    // Gate v4 futures only settle in USDT — always BASE_USDT regardless of the target quote.
    case 'GATE':
      return `${base}_USDT`;
    case 'BINANCE':
    case 'ASTER':
    case 'BYBIT':
      return `${base}${quote}`;
    case 'OKX':
      return `${base}-${quote}-SWAP`;
    case 'HYPERLIQUID':
    case 'LIGHTER':
      return base;
    // Kraken linear perps are PF_<BASE>USD regardless of the CrossEx quote label; BTC is XBT there.
    case 'KRAKEN':
      return `PF_${base === 'BTC' ? 'XBT' : base}USD`;
    // Deribit linear USDC perps only; inverse contracts (e.g. BTC-PERPETUAL) are never mapped.
    case 'DERIBIT':
      return base && quote === 'USDC' ? `${base}_USDC-PERPETUAL` : null;
    default:
      return null;
  }
}

/** Coerce raw rows into positive [price, qty] levels, scaling qty by `mult`; bad rows dropped. */
function toLevels(rows: unknown, pick: (row: unknown) => [unknown, unknown] | null, mult: number): Level[] {
  if (!Array.isArray(rows)) return [];
  const out: Level[] = [];
  for (const row of rows) {
    const picked = pick(row);
    if (!picked) continue;
    const price = Number(picked[0]);
    const qty = Number(picked[1]) * mult;
    if (Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty > 0) out.push([price, qty]);
  }
  return out;
}

/** Sort best-first and reject books with no usable levels on either side. */
function assemble(bids: Level[], asks: Level[]): NormalizedBook | null {
  if (!bids.length && !asks.length) return null;
  return {
    bids: [...bids].sort((a, b) => b[0] - a[0]),
    asks: [...asks].sort((a, b) => a[0] - b[0]),
    ts: Date.now(),
  };
}

const pickTuple = (row: unknown): [unknown, unknown] | null =>
  Array.isArray(row) && row.length >= 2 ? [row[0], row[1]] : null;

/** Gate futures order_book: {bids:[{p,s}],asks:[...]}; s = CONTRACT count, so qty
 * must be scaled by the contract's quanto_multiplier (base per contract). */
export function parseGateBook(json: unknown, multiplier: number): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { p?: unknown; s?: unknown } | null;
    return o && o.p != null && o.s != null ? [o.p, o.s] : null;
  };
  return assemble(toLevels(j?.bids, pick, multiplier), toLevels(j?.asks, pick, multiplier));
}

/** Binance fapi depth: {bids:[["px","qty"]],asks:[...]} — qty already in base. */
export function parseBinanceBook(json: unknown): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  return assemble(toLevels(j?.bids, pickTuple, 1), toLevels(j?.asks, pickTuple, 1));
}

/** Bybit v5 orderbook: {result:{b:[[px,qty]],a:[...]}} — qty in base. */
export function parseBybitBook(json: unknown): NormalizedBook | null {
  const r = (json as { result?: { a?: unknown; b?: unknown } } | null)?.result;
  return assemble(toLevels(r?.b, pickTuple, 1), toLevels(r?.a, pickTuple, 1));
}

/** OKX books: {data:[{bids:[[px,qty,_,_]],asks:[...]}]}; qty = CONTRACTS, scaled by
 * the instrument's ctVal (base per contract). */
export function parseOkxBook(json: unknown, ctVal: number): NormalizedBook | null {
  const d = (json as { data?: Array<{ bids?: unknown; asks?: unknown }> } | null)?.data?.[0];
  return assemble(toLevels(d?.bids, pickTuple, ctVal), toLevels(d?.asks, pickTuple, ctVal));
}

/** Hyperliquid l2Book: {levels:[[{px,sz,n}],[...]]} — levels[0]=bids, levels[1]=asks, sz in base. */
export function parseHlBook(json: unknown): NormalizedBook | null {
  const levels = (json as { levels?: unknown } | null)?.levels;
  if (!Array.isArray(levels) || levels.length < 2) return null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { px?: unknown; sz?: unknown } | null;
    return o && o.px != null && o.sz != null ? [o.px, o.sz] : null;
  };
  return assemble(toLevels(levels[0], pick, 1), toLevels(levels[1], pick, 1));
}

/** Kraken futures orderbook: {orderBook:{bids:[[px,qty]],asks:[...]}} — qty in base. */
export function parseKrakenBook(json: unknown): NormalizedBook | null {
  const ob = (json as { orderBook?: { bids?: unknown; asks?: unknown } } | null)?.orderBook;
  return assemble(toLevels(ob?.bids, pickTuple, 1), toLevels(ob?.asks, pickTuple, 1));
}

/** Deribit linear USDC perpetual order book: {result:{state,bids:[[px,amt]],asks:[...]}};
 * amount is already in base coins (multiples of contract_size, proven live 2026-11-20 on
 * BTC contract_size=0.0001 and DOGE contract_size=1), so sizeMult is 1. */
export function parseDeribitBook(json: unknown): NormalizedBook | null {
  const j = json as { error?: unknown; result?: { state?: unknown; bids?: unknown; asks?: unknown } } | null;
  if (j?.error != null) return null;
  if (j?.result?.state !== 'open') return null;
  return assemble(toLevels(j?.result?.bids, pickTuple, 1), toLevels(j?.result?.asks, pickTuple, 1));
}

export function parseLighterBook(json: unknown): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { price?: unknown; remaining_base_amount?: unknown } | null;
    return o && o.price != null && o.remaining_base_amount != null ? [o.price, o.remaining_base_amount] : null;
  };
  const merged = (levels: Level[]): Level[] => {
    const byPrice = new Map<number, number>();
    for (const [price, qty] of levels) byPrice.set(price, (byPrice.get(price) ?? 0) + qty);
    return [...byPrice];
  };
  return assemble(merged(toLevels(j?.bids, pick, 1)), merged(toLevels(j?.asks, pick, 1)));
}

export function lighterMarketId(json: unknown, base: string): string | null {
  return lighterMarketIds(json).get(base) ?? null;
}

/** Every active perp's market id by base. The first active perp row per base decides: one
 * without a numeric id leaves that base out (no market), never falling through to a later row. */
export function lighterMarketIds(json: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const books = (json as { order_books?: unknown } | null)?.order_books;
  if (!Array.isArray(books)) return out;
  const seen = new Set<string>();
  for (const b of books) {
    const o = b as { symbol?: unknown; market_type?: unknown; status?: unknown; market_id?: unknown };
    if (typeof o.symbol !== 'string' || o.market_type !== 'perp' || o.status !== 'active' || seen.has(o.symbol)) continue;
    seen.add(o.symbol);
    if (typeof o.market_id === 'number') out.set(o.symbol, String(o.market_id));
  }
  return out;
}

/** Best bid/ask/mid of a normalized book; null unless BOTH sides have a level
 * (a one-sided book has no mid to quote — callers that can work from a single
 * side, like the POC same-side reprice, read the level directly instead). */
export function touchOf(book: NormalizedBook | null): { bestBid: number; bestAsk: number; mid: number } | null {
  const bestBid = book?.bids?.[0]?.[0];
  const bestAsk = book?.asks?.[0]?.[0];
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk)) return null;
  return { bestBid: bestBid as number, bestAsk: bestAsk as number, mid: ((bestBid as number) + (bestAsk as number)) / 2 };
}
