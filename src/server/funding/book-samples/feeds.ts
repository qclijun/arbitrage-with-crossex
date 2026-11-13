/**
 * Public websocket book feeds, one per venue. Only snapshot channels are used,
 * so every push is a whole top-of-book and no delta needs syncing; each push
 * is parsed by the same normalizer as that venue's REST book.
 */
import { parseHlBook, parseOkxBook, type NormalizedBook } from '../../../core/estimate/books';

export interface BookFeed {
  venue: string;
  url: string;
  /** Frames to send once the socket opens. */
  subscribe(bases: readonly string[]): string[];
  /** Keepalive frame; each venue drops a quiet socket (OKX 30 s, Hyperliquid 60 s). */
  ping: string;
  /** Reads what parsing needs per coin; safe to repeat, retries what is missing. */
  prepare(bases: readonly string[]): Promise<void>;
  /** A book push, or null for acks, pongs and anything unreadable. */
  parse(frame: string): { base: string; book: NormalizedBook } | null;
}

const json = (frame: string): unknown => {
  try {
    return JSON.parse(frame);
  } catch {
    return null;
  }
};

type SizeOf = (venue: string, base: string, quote: string) => Promise<number | null>;

/** OKX books5: 5 levels, sizes in contracts scaled by the instrument's ctVal. */
export function okxFeed(sizeOf: SizeOf): BookFeed {
  const ctVal = new Map<string, number>();
  const instId = (base: string) => `${base}-USDT-SWAP`;
  return {
    venue: 'OKX',
    // Port 8443 is being retired (notice 64010).
    url: 'wss://ws.okx.com/ws/v5/public',
    subscribe: (bases) => [JSON.stringify({ op: 'subscribe', args: bases.map((b) => ({ channel: 'books5', instId: instId(b) })) })],
    ping: 'ping',
    async prepare(bases) {
      await Promise.all(bases.filter((b) => !ctVal.has(b)).map(async (b) => {
        const m = await sizeOf('OKX', b, 'USDT');
        if (m != null) ctVal.set(b, m);
      }));
    },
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
