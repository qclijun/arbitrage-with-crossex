/**
 * Per-venue PUBLIC orderbook fetch + normalization. CrossEx has no market-data
 * endpoints, so pre-trade fill estimation reads each venue's own public book.
 * Everything here degrades to `null` (never throws) — a missing book just moves
 * `estimateFill` down its fallback chain.
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { gateProxy } from '../clients';

export interface NormalizedBook {
  /** [price, baseQty], sorted best-first: bids desc, asks asc. */
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  ts: number;
}

type Level = [number, number];

const TIMEOUT_MS = 2500;

let proxyPool: { url: string; agent: HttpsProxyAgent<string> } | undefined;

/** Keep public market-data tunnels alive without changing signed Gate clients.
 * Axios's implicit proxy agent uses v5, which closes every completed socket. */
export function bookRequestOptions(): AxiosRequestConfig {
  const proxy = gateProxy();
  if (!proxy) {
    proxyPool?.agent.destroy();
    proxyPool = undefined;
    return { timeout: TIMEOUT_MS };
  }
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  const url = `${proxy.protocol}://${host}:${proxy.port}`;
  if (proxyPool?.url !== url) {
    proxyPool?.agent.destroy();
    proxyPool = { url, agent: new HttpsProxyAgent(url, {
      // Retain the whole bounded pool: scans request ETH/BTC/HYPE concurrently.
      // Keeping only two idle sockets made the third symbol reconnect every scan.
      keepAlive: true, maxSockets: 8, maxFreeSockets: 8, scheduling: 'lifo', timeout: 30_000,
    }) };
  }
  // The explicit agent owns CONNECT; disable Axios's second proxy layer.
  return { timeout: TIMEOUT_MS, proxy: false, httpsAgent: proxyPool.agent };
}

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

interface BookSource {
  method: 'GET' | 'POST';
  url: (base: string, quote: string, marketId: string | null) => string;
  body?: (base: string, quote: string) => unknown;
  /** sizeMult scales venue sizes to base qty (1 where sizes are already base). */
  parse: (json: unknown, sizeMult: number) => NormalizedBook | null;
  /** Instrument-metadata lookup yielding sizeMult (contract → base); memoized per symbol. */
  meta?: {
    url: (base: string, quote: string) => string;
    extract: (json: unknown) => number | null;
  };
  market?: {
    url: string;
    extract: (json: unknown, base: string) => string | null;
  };
}

/** Table-driven venue config — the venue set is open-ended; unknown venues just miss here. */
const BOOK_SOURCES: Record<string, BookSource> = {
  GATE: {
    method: 'GET',
    url: (base, quote) =>
      `https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${nativeSymbol('GATE', base, quote)}&limit=50`,
    parse: parseGateBook,
    meta: {
      url: (base, quote) => `https://api.gateio.ws/api/v4/futures/usdt/contracts/${nativeSymbol('GATE', base, quote)}`,
      extract: (json) => {
        const m = Number((json as { quanto_multiplier?: string } | null)?.quanto_multiplier);
        return Number.isFinite(m) && m > 0 ? m : null;
      },
    },
  },
  BINANCE: {
    method: 'GET',
    url: (base, quote) => `https://fapi.binance.com/fapi/v1/depth?symbol=${nativeSymbol('BINANCE', base, quote)}&limit=100`,
    parse: parseBinanceBook,
  },
  // Aster's futures API is Binance-shaped: same depth JSON, sizes already in base.
  ASTER: {
    method: 'GET',
    url: (base, quote) => `https://fapi.asterdex.com/fapi/v1/depth?symbol=${nativeSymbol('ASTER', base, quote)}&limit=100`,
    parse: parseBinanceBook,
  },
  BYBIT: {
    method: 'GET',
    url: (base, quote) =>
      `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${nativeSymbol('BYBIT', base, quote)}&limit=100`,
    parse: parseBybitBook,
  },
  OKX: {
    method: 'GET',
    url: (base, quote) => `https://www.okx.com/api/v5/market/books?instId=${nativeSymbol('OKX', base, quote)}&sz=100`,
    parse: parseOkxBook,
    meta: {
      url: (base, quote) =>
        `https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${nativeSymbol('OKX', base, quote)}`,
      extract: (json) => {
        const m = Number((json as { data?: Array<{ ctVal?: string }> } | null)?.data?.[0]?.ctVal);
        return Number.isFinite(m) && m > 0 ? m : null;
      },
    },
  },
  HYPERLIQUID: {
    method: 'POST',
    url: () => 'https://api.hyperliquid.xyz/info',
    body: (base) => ({ type: 'l2Book', coin: base }),
    parse: parseHlBook,
  },
  KRAKEN: {
    method: 'GET',
    url: (base, quote) => `https://futures.kraken.com/derivatives/api/v3/orderbook?symbol=${nativeSymbol('KRAKEN', base, quote)}`,
    parse: parseKrakenBook,
  },
  LIGHTER: {
    method: 'GET',
    url: (_base, _quote, marketId) =>
      `https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=${marketId}&limit=250`,
    parse: parseLighterBook,
    market: {
      url: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks',
      extract: lighterMarketId,
    },
  },
};

export const BOOK_VENUES: ReadonlySet<string> = new Set(Object.keys(BOOK_SOURCES));

/** Contract-size multipliers (gate quanto_multiplier, okx ctVal) — instrument specs
 * are effectively immutable, so a process-lifetime memo avoids a second call per fetch. */
const sizeMultCache = new Map<string, number>();
const marketIdCache = new Map<string, string>();

export interface VenueBookFailure {
  category: 'timeout' | 'http' | 'network' | 'tls' | 'invalid-response' | 'unsupported' | 'unexpected';
  stage: 'setup' | 'metadata' | 'discovery' | 'book';
  httpStatus: number | null;
  errorCode: string | null;
  elapsedMs: number;
}

export interface VenueBookResult {
  book: NormalizedBook | null;
  failure: VenueBookFailure | null;
}

// Never expose upstream messages, response bodies, request headers or proxy URLs.
const SAFE_ERROR_CODES = new Set([
  'ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
  'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_CANCELED',
]);

/** Base per contract for a venue that sizes its book in contracts, 1 where sizes are already base;
 * null = unreadable. Shares the fetch path's memo, so a cached size costs no request. */
export async function venueSizeMultiplier(exchange: string, base: string, quote: string): Promise<number | null> {
  const src = BOOK_SOURCES[exchange.toUpperCase()];
  if (!src?.meta) return src ? 1 : null;
  const key = `${exchange.toUpperCase()}:${nativeSymbol(exchange, base, quote)}`;
  const cached = sizeMultCache.get(key);
  if (cached != null) return cached;
  try {
    const m = src.meta.extract((await axios.get(src.meta.url(base, quote), { ...bookRequestOptions(), signal: AbortSignal.timeout(TIMEOUT_MS) })).data);
    if (m != null) sizeMultCache.set(key, m);
    return m;
  } catch {
    return null;
  }
}

/** The boot warm-up while in flight: a cold LIGHTER discovery waits for it (within its own budget)
 * instead of downloading the same large list alongside it. */
let lighterWarming: Promise<void> | null = null;

/** LIGHTER's market list is large: through a cold proxy tunnel it alone can outlast the 2.5 s book
 * budget, so a process's first LIGHTER book came back UNKNOWN. Boot reads it once, off the request
 * path and with a longer budget, filling every base's market id and warming the tunnel. */
export function warmLighterMarkets(timeoutMs = 15_000): Promise<number> {
  const warm = (async () => {
    const { data } = await axios.get(BOOK_SOURCES.LIGHTER.market!.url,
      { ...bookRequestOptions(), timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
    const ids = lighterMarketIds(data);
    for (const [base, id] of ids) marketIdCache.set(`LIGHTER:${base}`, id);
    return ids.size;
  })();
  // Clear only our own marker: a later warm-up may have replaced it.
  const marker: Promise<void> = warm.then(() => undefined, () => undefined).finally(() => {
    if (lighterWarming === marker) lighterWarming = null;
  });
  lighterWarming = marker;
  return warm;
}

/** Preserve the trading callers' book-or-null contract; do not retry failed reads. */
export async function fetchVenueBook(exchange: string, base: string, quote: string): Promise<NormalizedBook | null> {
  return (await fetchVenueBookWithDiagnostics(exchange, base, quote)).book;
}

/** Same transport and normalization as fetchVenueBook, with safe failure evidence. */
export async function fetchVenueBookWithDiagnostics(exchange: string, base: string, quote: string): Promise<VenueBookResult> {
  const started = performance.now();
  let stage: VenueBookFailure['stage'] = 'setup';
  let httpStatus: number | null = null;
  const fail = (category: VenueBookFailure['category'], errorCode: string | null = null): VenueBookResult => ({
    book: null, failure: { category, stage, httpStatus, errorCode, elapsedMs: Math.round(performance.now() - started) },
  });
  const src = BOOK_SOURCES[exchange.toUpperCase()];
  if (!src) return fail('unsupported');
  // One budget from invocation, including pool queueing, CONNECT/TLS and metadata.
  // Axios's timeout alone starts too late to bound those waits — the proxy pool
  // queues above its maxSockets, and a scan reads several symbols at once.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), TIMEOUT_MS);
  deadline.unref();
  try {
    // Metadata and books share the same per-origin connection pool.
    const requestOptions = { ...bookRequestOptions(), signal: controller.signal };
    let sizeMult = 1;
    if (src.meta) {
      const key = `${exchange.toUpperCase()}:${nativeSymbol(exchange, base, quote)}`;
      const cached = sizeMultCache.get(key);
      if (cached != null) {
        sizeMult = cached;
      } else {
        stage = 'metadata';
        const { data, status } = await axios.get(src.meta.url(base, quote), requestOptions);
        httpStatus = status;
        const m = src.meta.extract(data);
        // Without the multiplier the sizes would be off by orders of magnitude — bail.
        if (m == null) return fail('invalid-response');
        sizeMultCache.set(key, m);
        sizeMult = m;
      }
    }
    let marketId: string | null = null;
    if (src.market) {
      const key = `${exchange.toUpperCase()}:${base}`;
      marketId = marketIdCache.get(key) ?? null;
      if (marketId === null && lighterWarming && exchange.toUpperCase() === 'LIGHTER') {
        stage = 'discovery';
        const aborted = new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
        await Promise.race([lighterWarming, aborted]);
        if (controller.signal.aborted) return fail('timeout', 'ERR_CANCELED');
        marketId = marketIdCache.get(key) ?? null;
      }
      if (marketId === null) {
        stage = 'discovery';
        const { data, status } = await axios.get(src.market.url, requestOptions);
        httpStatus = status;
        marketId = src.market.extract(data, base);
        if (marketId === null) return fail('invalid-response');
        marketIdCache.set(key, marketId);
      }
    }
    const url = src.url(base, quote, marketId);
    stage = 'book';
    httpStatus = null;
    const { data, status } =
      src.method === 'POST'
        ? await axios.post(url, src.body?.(base, quote), requestOptions)
        : await axios.get(url, requestOptions);
    httpStatus = status;
    const book = src.parse(data, sizeMult);
    return book ? { book, failure: null } : fail('invalid-response');
  } catch (error) {
    if (!axios.isAxiosError(error)) return fail('unexpected');
    const status = error.response?.status;
    httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    const code = error.code && SAFE_ERROR_CODES.has(error.code) ? error.code : null;
    // Our own total deadline surfaces as ERR_CANCELED, not axios's ECONNABORTED —
    // report it as the timeout it is, so operators do not chase a network fault.
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED') return fail('timeout', code);
    if (httpStatus !== null) return fail('http', code);
    if (code && /CERT|SIGNATURE/.test(code)) return fail('tls', code);
    return fail('network', code);
  } finally {
    clearTimeout(deadline);
  }
}
