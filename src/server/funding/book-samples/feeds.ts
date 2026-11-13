/**
 * Public websocket book feeds, one per venue. Only snapshot channels are used,
 * so every push is a whole top-of-book and no delta needs syncing, except on
 * Bybit, which has none and keeps a local 50-level book; each push is parsed
 * by the same normalizer as that venue's REST book.
 */
import { parseBinanceBook, parseBybitBook, parseGateBook, parseHlBook, parseOkxBook, type NormalizedBook } from '../../../core/estimate/books';

export interface BookFeed {
  venue: string;
  url: string;
  /** Frames to send once the socket opens. */
  subscribe(bases: readonly string[]): string[];
  /** Keepalive frame; each venue drops a quiet socket (OKX 30 s, Hyperliquid 60 s). */
  ping: string;
  /** Reads what parsing needs per coin; safe to repeat, retries what is missing. */
  prepare(bases: readonly string[]): Promise<void>;
  /** A book push; null for acks, pongs and anything unreadable; 'resync' when a
   * locally kept book has lost its place and only a fresh socket can restore it. */
  parse(frame: string): { base: string; book: NormalizedBook } | 'resync' | null;
}

const json = (frame: string): unknown => {
  try {
    return JSON.parse(frame);
  } catch {
    return null;
  }
};

type SizeOf = (venue: string, base: string, quote: string) => Promise<number | null>;

/** Per-coin contract sizes for a venue whose book counts contracts; a coin without one is not parsed. */
function contractSizes(venue: string, sizeOf: SizeOf) {
  const sizes = new Map<string, number>();
  return {
    get: (base: string) => sizes.get(base),
    async prepare(bases: readonly string[]) {
      await Promise.all(bases.filter((b) => !sizes.has(b)).map(async (b) => {
        const m = await sizeOf(venue, b, 'USDT');
        if (m != null) sizes.set(b, m);
      }));
    },
  };
}

/** OKX books5: 5 levels, sizes in contracts scaled by the instrument's ctVal. */
export function okxFeed(sizeOf: SizeOf): BookFeed {
  const ctVal = contractSizes('OKX', sizeOf);
  const instId = (base: string) => `${base}-USDT-SWAP`;
  return {
    venue: 'OKX',
    // Port 8443 is being retired (notice 64010).
    url: 'wss://ws.okx.com/ws/v5/public',
    subscribe: (bases) => [JSON.stringify({ op: 'subscribe', args: bases.map((b) => ({ channel: 'books5', instId: instId(b) })) })],
    ping: 'ping',
    prepare: ctVal.prepare,
    parse(frame) {
      const msg = json(frame) as { arg?: { channel?: string; instId?: string }; data?: unknown[] } | null;
      if (msg?.arg?.channel !== 'books5' || !Array.isArray(msg.data)) return null;
      const base = msg.arg.instId?.split('-')[0];
      const m = base === undefined ? undefined : ctVal.get(base);
      const book = m === undefined ? null : parseOkxBook(msg, m);
      return book && base ? { base, book } : null;
    },
  };
}

/** Hyperliquid l2Book: up to 20 levels, sizes already in coins. */
export function hyperliquidFeed(): BookFeed {
  return {
    venue: 'HYPERLIQUID',
    url: 'wss://api.hyperliquid.xyz/ws',
    subscribe: (bases) => bases.map((coin) => JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin } })),
    ping: JSON.stringify({ method: 'ping' }),
    prepare: async () => {},
    parse(frame) {
      const msg = json(frame) as { channel?: string; data?: { coin?: unknown } } | null;
      if (msg?.channel !== 'l2Book' || typeof msg.data?.coin !== 'string') return null;
      const book = parseHlBook(msg.data);
      return book ? { base: msg.data.coin, book } : null;
    },
  };
}

/** Binance USD-M depth5@100ms on one combined stream: 5 levels, sizes in coins. */
export function binanceFeed(): BookFeed {
  return {
    venue: 'BINANCE',
    url: 'wss://fstream.binance.com/stream',
    subscribe: (bases) => [JSON.stringify({ method: 'SUBSCRIBE', params: bases.map((b) => `${b.toLowerCase()}usdt@depth5@100ms`), id: 1 })],
    // The stream takes no ping frame of ours; a listing request is answered and harmless.
    ping: JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: 2 }),
    prepare: async () => {},
    parse(frame) {
      const msg = json(frame) as { data?: { e?: string; s?: string; b?: unknown; a?: unknown } } | null;
      const d = msg?.data;
      if (d?.e !== 'depthUpdate' || !d.s?.endsWith('USDT')) return null;
      const book = parseBinanceBook({ bids: d.b, asks: d.a });
      return book ? { base: d.s.slice(0, -4), book } : null;
    },
  };
}

/** Gate USDT futures.order_book at 5 levels: whole snapshots, sizes in contracts scaled by quanto_multiplier. */
export function gateFeed(sizeOf: SizeOf): BookFeed {
  const quanto = contractSizes('GATE', sizeOf);
  return {
    venue: 'GATE',
    url: 'wss://fx-ws.gateio.ws/v4/ws/usdt',
    subscribe: (bases) => bases.map((b) => JSON.stringify({
      time: Math.floor(Date.now() / 1000), channel: 'futures.order_book', event: 'subscribe', payload: [`${b}_USDT`, '5', '0'] })),
    ping: JSON.stringify({ channel: 'futures.ping' }),
    prepare: quanto.prepare,
    parse(frame) {
      const msg = json(frame) as { channel?: string; event?: string; result?: { contract?: string } } | null;
      if (msg?.channel !== 'futures.order_book' || msg.event !== 'all' || !msg.result?.contract?.endsWith('_USDT')) return null;
      const base = msg.result.contract.slice(0, -5);
      const m = quanto.get(base);
      const book = m === undefined ? null : parseGateBook(msg.result, m);
      return book ? { base, book } : null;
    },
  };
}

/** Bybit linear orderbook.50: a snapshot, then deltas (size 0 deletes) kept locally per coin.
 * Each delta's update id `u` is the previous one plus 1 (seen live 2026-11-13); a skip means a lost
 * delta, so the book is dropped and the socket resynced, since only a new subscription re-sends a snapshot. */
export function bybitFeed(): BookFeed {
  const books = new Map<string, { b: Map<string, string>; a: Map<string, string>; u: number }>();
  const apply = (side: Map<string, string>, rows: unknown) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string') continue;
      if (Number(row[1]) === 0) side.delete(row[0]);
      else side.set(row[0], row[1]);
    }
  };
  return {
    venue: 'BYBIT',
    url: 'wss://stream.bybit.com/v5/public/linear',
    subscribe(bases) {
      books.clear();
      return [JSON.stringify({ op: 'subscribe', args: bases.map((b) => `orderbook.50.${b}USDT`) })];
    },
    ping: JSON.stringify({ op: 'ping' }),
    prepare: async () => {},
    parse(frame) {
      const msg = json(frame) as { topic?: string; type?: string; data?: { s?: string; b?: unknown; a?: unknown; u?: number } } | null;
      const d = msg?.data;
      if (!msg?.topic?.startsWith('orderbook.50.') || !d?.s?.endsWith('USDT')) return null;
      const base = d.s.slice(0, -4);
      // u = 1 is a snapshot sent after Bybit restarts its service, whatever the type says.
      if (typeof d.u !== 'number' || (msg.type !== 'snapshot' && msg.type !== 'delta')) return null;
      if (msg.type === 'snapshot' || d.u === 1) books.set(base, { b: new Map(), a: new Map(), u: d.u - 1 });
      const book = books.get(base);
      if (!book) return null;
      if (d.u !== book.u + 1) {
        books.delete(base);
        return 'resync';
      }
      book.u = d.u;
      apply(book.b, d.b);
      apply(book.a, d.a);
      const parsed = parseBybitBook({ result: { b: [...book.b], a: [...book.a] } });
      return parsed ? { base, book: parsed } : null;
    },
  };
}
