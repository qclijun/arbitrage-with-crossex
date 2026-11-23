/**
 * Per-venue PUBLIC orderbook fetch + normalization. CrossEx has no market-data
 * endpoints, so pre-trade fill estimation reads each venue's own public book.
 * Everything here degrades to `null` (never throws) — a missing book just moves
 * `estimateFill` down its fallback chain.
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { gateProxy } from '../clients';
import {
  lighterMarketId,
  lighterMarketIds,
  nativeSymbol,
  parseBinanceBook,
  parseBybitBook,
  parseDeribitBook,
  parseGateBook,
  parseHlBook,
  parseKrakenBook,
  parseLighterBook,
  parseOkxBook,
  touchOf,
  type NormalizedBook,
} from './book-parse';

export {
  lighterMarketId,
  lighterMarketIds,
  nativeSymbol,
  parseBinanceBook,
  parseBybitBook,
  parseDeribitBook,
  parseGateBook,
  parseHlBook,
  parseKrakenBook,
  parseLighterBook,
  parseOkxBook,
  touchOf,
};
export type { NormalizedBook };

const TIMEOUT_MS = 2500;

const proxyPools = new Map<string, HttpsProxyAgent<string>>();

/** Venues whose public books skip GATE_PROXY, e.g. when the proxy's shared exit IP
 * exhausts that venue's per-IP public rate limit (Deribit 10028 / HTTP 429). */
function bookDirect(exchange: string): boolean {
  return (process.env.BOOK_DIRECT_VENUES ?? '').toUpperCase().split(',').map((v) => v.trim()).includes(exchange.toUpperCase());
}

/** Keep public market-data tunnels alive without changing signed Gate clients.
 * Axios's implicit proxy agent uses v5, which closes every completed socket. */
function proxyRequestOptions(proxy: ReturnType<typeof gateProxy>): AxiosRequestConfig {
  if (!proxy) return { timeout: TIMEOUT_MS };
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  const url = `${proxy.protocol}://${host}:${proxy.port}`;
  let agent = proxyPools.get(url);
  if (!agent) {
    agent = new HttpsProxyAgent(url, {
      // Retain the whole bounded pool: scans request ETH/BTC/HYPE concurrently.
      // Keeping only two idle sockets made the third symbol reconnect every scan.
      keepAlive: true, maxSockets: 8, maxFreeSockets: 8, scheduling: 'lifo', timeout: 30_000,
    });
    proxyPools.set(url, agent);
  }
  // The explicit agent owns CONNECT; disable Axios's second proxy layer.
  return { timeout: TIMEOUT_MS, proxy: false, httpsAgent: agent };
}

/** Live previews and execution keep the original GATE_PROXY route. */
export function bookRequestOptions(): AxiosRequestConfig {
  return proxyRequestOptions(gateProxy());
}

/** Background public reads may use an explicit DIRECT listener, per destination host. */
export function backgroundBookRequestOptions(url: string): AxiosRequestConfig {
  const hosts = (process.env.PUBLIC_MARKET_DATA_DIRECT_HOSTS ?? '').toLowerCase().split(',').map((host) => host.trim());
  if (!hosts.includes(new URL(url).hostname.toLowerCase())) return bookRequestOptions();
  return proxyRequestOptions(gateProxy(process.env.PUBLIC_MARKET_DATA_PROXY));
}

interface BookSource {
  method: 'GET' | 'POST';
  url: (base: string, quote: string, marketId: string | null) => string;
  /** Background minute samples keep the top 5 levels only; trading reads use `url`. */
  sampleUrl?: (base: string, quote: string) => string;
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
    sampleUrl: (base, quote) => `https://fapi.binance.com/fapi/v1/depth?symbol=${nativeSymbol('BINANCE', base, quote)}&limit=5`,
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
    sampleUrl: (base, quote) =>
      `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${nativeSymbol('BYBIT', base, quote)}&limit=5`,
    parse: parseBybitBook,
  },
  OKX: {
    method: 'GET',
    url: (base, quote) => `https://www.okx.com/api/v5/market/books?instId=${nativeSymbol('OKX', base, quote)}&sz=100`,
    sampleUrl: (base, quote) => `https://www.okx.com/api/v5/market/books?instId=${nativeSymbol('OKX', base, quote)}&sz=5`,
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
  DERIBIT: {
    method: 'GET',
    url: (base, quote) => {
      const symbol = nativeSymbol('DERIBIT', base, quote);
      if (!symbol) throw new Error(`Deribit has no USDC perpetual for ${base}/${quote}`);
      return `https://www.deribit.com/api/v2/public/get_order_book?instrument_name=${encodeURIComponent(symbol)}&depth=100`;
    },
    parse: parseDeribitBook,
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
export async function venueSizeMultiplier(exchange: string, base: string, quote: string, background = false): Promise<number | null> {
  const src = BOOK_SOURCES[exchange.toUpperCase()];
  const symbol = src ? nativeSymbol(exchange, base, quote) : null;
  if (!src || !symbol) return null;
  if (!src.meta) return 1;
  const key = `${exchange.toUpperCase()}:${symbol}`;
  const cached = sizeMultCache.get(key);
  if (cached != null) return cached;
  try {
    const url = src.meta.url(base, quote);
    const options = background ? backgroundBookRequestOptions(url) : bookRequestOptions();
    const m = src.meta.extract((await axios.get(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) })).data);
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
      { ...backgroundBookRequestOptions(BOOK_SOURCES.LIGHTER.market!.url), timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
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

/** Max age of a book that display/preview reads may reuse instead of a new venue call. */
export const RECENT_BOOK_MAX_AGE_MS = 2_000;
const recentBooks = new Map<string, { book: NormalizedBook; at: number }>();
const booksInFlight = new Map<string, Promise<VenueBookResult>>();
const bookKey = (exchange: string, base: string, quote: string) => `${exchange.toUpperCase()}:${base}:${quote}`;

/** Same transport and normalization as fetchVenueBook, with safe failure evidence.
 * Always reads the venue; a success becomes the recent book that fetchRecentVenueBook shares. */
export async function fetchVenueBookWithDiagnostics(exchange: string, base: string, quote: string, background = false): Promise<VenueBookResult> {
  const key = bookKey(exchange, base, quote);
  const read = readVenueBook(exchange, base, quote, background);
  booksInFlight.set(key, read);
  try {
    const result = await read;
    if (result.book) recentBooks.set(key, { book: result.book, at: Date.now() });
    return result;
  } finally {
    if (booksInFlight.get(key) === read) booksInFlight.delete(key);
  }
}

/** For UI display and previews only: reuse a book read within RECENT_BOOK_MAX_AGE_MS
 * (usually the engine's own tick read) or join a read already in flight, so polling
 * pages do not add venue calls against per-IP public limits (Deribit 429). Trading
 * paths keep calling fetchVenueBook / fetchVenueBookWithDiagnostics for a fresh read. */
export async function fetchRecentVenueBook(exchange: string, base: string, quote: string): Promise<NormalizedBook | null> {
  const key = bookKey(exchange, base, quote);
  const recent = recentBooks.get(key);
  if (recent && Date.now() - recent.at < RECENT_BOOK_MAX_AGE_MS) return recent.book;
  return (await (booksInFlight.get(key) ?? fetchVenueBookWithDiagnostics(exchange, base, quote))).book;
}

async function readVenueBook(exchange: string, base: string, quote: string, background: boolean): Promise<VenueBookResult> {
  const started = performance.now();
  let stage: VenueBookFailure['stage'] = 'setup';
  let httpStatus: number | null = null;
  const fail = (category: VenueBookFailure['category'], errorCode: string | null = null): VenueBookResult => ({
    book: null, failure: { category, stage, httpStatus, errorCode, elapsedMs: Math.round(performance.now() - started) },
  });
  const src = BOOK_SOURCES[exchange.toUpperCase()];
  if (!src || !nativeSymbol(exchange, base, quote)) return fail('unsupported');
  // One budget from invocation, including pool queueing, CONNECT/TLS and metadata.
  // Axios's timeout alone starts too late to bound those waits — the proxy pool
  // queues above its maxSockets, and a scan reads several symbols at once.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), TIMEOUT_MS);
  deadline.unref();
  try {
    // Metadata and books share the same per-origin connection pool.
    const requestOptions = (url: string) => ({
      ...(background ? backgroundBookRequestOptions(url) : bookDirect(exchange) ? { timeout: TIMEOUT_MS } : bookRequestOptions()),
      signal: controller.signal,
    });
    let sizeMult = 1;
    if (src.meta) {
      const key = `${exchange.toUpperCase()}:${nativeSymbol(exchange, base, quote)}`;
      const cached = sizeMultCache.get(key);
      if (cached != null) {
        sizeMult = cached;
      } else {
        stage = 'metadata';
        const { data, status } = await axios.get(src.meta.url(base, quote), requestOptions(src.meta.url(base, quote)));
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
        const { data, status } = await axios.get(src.market.url, requestOptions(src.market.url));
        httpStatus = status;
        marketId = src.market.extract(data, base);
        if (marketId === null) return fail('invalid-response');
        marketIdCache.set(key, marketId);
      }
    }
    const url = background && src.sampleUrl ? src.sampleUrl(base, quote) : src.url(base, quote, marketId);
    stage = 'book';
    httpStatus = null;
    const { data, status } =
      src.method === 'POST'
        ? await axios.post(url, src.body?.(base, quote), requestOptions(url))
        : await axios.get(url, requestOptions(url));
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
