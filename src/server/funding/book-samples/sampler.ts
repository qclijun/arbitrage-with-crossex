/**
 * Keeps one public websocket per venue and, at each minute boundary, writes the
 * latest book each live socket has pushed. A closed socket's books are dropped
 * at once, and a coin silent past STALE_MS is skipped, so a minute is never
 * filled from a stale connection or a dead subscription; the missing
 * minutes just lower the median's coverage. Nothing here may throw into, or
 * wait on, the server: every failure is logged and retried.
 */
import { bookEvidence } from '../../../core/funding/cost-evidence';
import type { NormalizedBook } from '../../../core/estimate/books';
import type { BookFeed } from './feeds';
import type { BookSampleStore, SampleRow } from './store';

export const RETAIN_MINUTES = 14 * 24 * 60;
const MINUTE_MS = 60_000;
const PING_MS = 20_000;
const SILENT_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
// Snapshot channels push only on change, so a quiet book stays current for a while;
// past this a coin's subscription is presumed dead even though its socket lives.
const STALE_MS = 120_000;

export interface SocketLike {
  on(event: 'open' | 'close', fn: () => void): unknown;
  on(event: 'message', fn: (data: unknown) => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
  send(frame: string): void;
  terminate(): void;
}

export interface SamplerDeps {
  feeds: BookFeed[];
  bases: readonly string[];
  store: Pick<BookSampleStore, 'record' | 'prune'>;
  connect(url: string): SocketLike;
  log(message: string): void;
}

interface Link { feed: BookFeed; socket: SocketLike | null; open: boolean; books: Map<string, { book: NormalizedBook; at: number }>; lastAt: number; attempt: number }

export function createBookSampler(deps: SamplerDeps): { start(): void; stop(): void } {
  const links = deps.feeds.map((feed): Link => ({ feed, socket: null, open: false, books: new Map(), lastAt: 0, attempt: 0 }));
  const timers = new Set<NodeJS.Timeout>();
  let running = false;
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    t.unref();
    timers.add(t);
  };
  const guard = (what: string, fn: () => void) => {
    try { fn(); } catch (err) { deps.log(`book sampler ${what}: ${(err as Error).message}`); }
  };
  const prepare = (link: Link) => void link.feed.prepare(deps.bases).catch((err: Error) => deps.log(`book sampler ${link.feed.venue} prepare: ${err.message}`));

  function connect(link: Link): void {
    if (!running) return;
    const closed = () => {
      if (link.socket !== socket) return;
      link.socket = null;
      link.open = false;
      link.books.clear();
      if (!running) return;
      later(() => connect(link), Math.min(1_000 * 2 ** link.attempt, MAX_BACKOFF_MS));
      link.attempt++;
    };
    let socket: SocketLike | null = null;
    try {
      socket = deps.connect(link.feed.url);
    } catch (err) {
      deps.log(`book sampler ${link.feed.venue} connect: ${(err as Error).message}`);
    }
    link.socket = socket;
    if (!socket) return closed();
    socket.on('open', () => {
      link.open = true;
      link.lastAt = Date.now();
      guard(`${link.feed.venue} subscribe`, () => { for (const f of link.feed.subscribe(deps.bases)) socket!.send(f); });
    });
    socket.on('message', (data) => {
      if (link.socket !== socket) return;
      link.lastAt = Date.now();
      link.attempt = 0;
      const push = link.feed.parse(String(data));
      if (push === 'resync') {
        deps.log(`book sampler ${link.feed.venue}: book lost its place, reconnecting`);
        guard(`${link.feed.venue} terminate`, () => socket!.terminate());
      } else if (push) link.books.set(push.base, { book: push.book, at: link.lastAt });
    });
    socket.on('error', (err) => deps.log(`book sampler ${link.feed.venue}: ${err.message}`));
    socket.on('close', closed);
  }

  function keepalive(): void {
    if (!running) return;
    for (const link of links) {
      if (!link.socket || !link.open) continue;
      if (Date.now() - link.lastAt > SILENT_MS) guard(`${link.feed.venue} terminate`, () => link.socket!.terminate());
      else guard(`${link.feed.venue} ping`, () => link.socket!.send(link.feed.ping));
    }
    later(keepalive, PING_MS);
  }

  function sample(): void {
    if (!running) return;
    // Rounded: a timer firing a hair before the boundary still names its own minute.
    const minute = Math.round(Date.now() / MINUTE_MS);
    const rows: SampleRow[] = [];
    for (const link of links) {
      prepare(link);
      if (!link.open) continue;
      for (const [base, { book, at }] of link.books) {
        if (Date.now() - at > STALE_MS) continue;
        const ev = bookEvidence({ book, failure: null }, link.feed.venue, 0);
        if (ev.status === 'known') rows.push({ venue: link.feed.venue, base, bids: ev.bids, asks: ev.asks });
      }
    }
    guard('record', () => deps.store.record(minute, rows));
    guard('prune', () => deps.store.prune(minute - RETAIN_MINUTES));
    later(sample, MINUTE_MS - (Date.now() % MINUTE_MS));
  }

  return {
    start() {
      if (running) return;
      running = true;
      for (const link of links) {
        prepare(link);
        connect(link);
      }
      later(keepalive, PING_MS);
      later(sample, MINUTE_MS - (Date.now() % MINUTE_MS));
    },
    stop() {
      running = false;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const link of links) guard(`${link.feed.venue} terminate`, () => link.socket?.terminate());
    },
  };
}
