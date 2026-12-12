/**
 * Public websocket book feeds, one per venue. Only snapshot channels are used,
 * so every push is a whole top-of-book and no delta needs syncing; each push is
 * parsed by the same normalizer as that venue's REST book. OKX, Binance and
 * Bybit are polled over REST instead (`REST_POLL_VENUES`): their sockets push
 * about every 100 ms while the sampler keeps one book a minute.
 */
import { parseGateBook, parseHlBook, type NormalizedBook } from '../../../core/estimate/books';

export interface BookFeed {
  venue: string;
  /** The quote of the one contract per coin this feed books. */
  quote: string;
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

/** Hyperliquid l2Book: up to 20 levels, sizes already in coins. */
export function hyperliquidFeed(): BookFeed {
  return {
    venue: 'HYPERLIQUID',
    quote: 'USDC',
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

/** Gate USDT futures.order_book at 5 levels: whole snapshots, sizes in contracts scaled by quanto_multiplier. */
export function gateFeed(sizeOf: SizeOf): BookFeed {
  const quanto = contractSizes('GATE', sizeOf);
  return {
    venue: 'GATE',
    quote: 'USDT',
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
