import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBookSampler, RETAIN_MINUTES } from '../../src/server/funding/book-samples/sampler';
import type { BookFeed } from '../../src/server/funding/book-samples/feeds';
import type { SampleRow } from '../../src/server/funding/book-samples/store';

class FakeSocket extends EventEmitter {
  sent: string[] = [];
  terminated = false;
  constructor(readonly url: string) { super(); }
  send(frame: string) { this.sent.push(frame); }
  terminate() { this.terminated = true; this.emit('close'); }
  push(frame: unknown) { this.emit('message', Buffer.from(typeof frame === 'string' ? frame : JSON.stringify(frame))); }
}

// Pushes are {coin, bid, ask}; anything else (a pong) is not a book.
const feed = (venue: string): BookFeed => ({
  venue, quote: venue === 'HYPERLIQUID' ? 'USDC' : 'USDT', url: `wss://${venue}`, ping: 'ping', prepare: vi.fn(async () => {}),
  subscribe: (bases) => bases.map((b) => `sub:${b}`),
  parse: (frame) => {
    if (frame === 'resync') return 'resync';
    const m = frame.startsWith('{') ? JSON.parse(frame) as { coin: string; bid: number; ask: number } : null;
    return m ? { base: m.coin, book: { bids: [[m.bid, 2]], asks: [[m.ask, 3]], ts: 0 } } : null;
  },
});

const MINUTE = 60_000;
let sockets: FakeSocket[];
let records: Array<{ minute: number; rows: SampleRow[] }>;
let prunes: number[];
let failRecord: boolean;
let sampler: ReturnType<typeof createBookSampler>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000 * MINUTE + 30_000);
  sockets = [];
  records = [];
  prunes = [];
  failRecord = false;
  sampler = createBookSampler({
    feeds: [feed('OKX'), feed('HYPERLIQUID')], bases: ['ETH', 'BTC'],
    store: {
      record: (minute, rows) => { if (failRecord) throw new Error('disk full'); records.push({ minute, rows }); },
      prune: (before) => { prunes.push(before); },
    },
    connect: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
    log: () => {},
  });
  sampler.start();
});
afterEach(() => {
  sampler.stop();
  vi.useRealTimers();
});

const okx = () => sockets.filter((s) => s.url === 'wss://OKX').at(-1)!;

describe('book sampler', () => {
  it('subscribes on open and records the latest book of each live socket at the minute', () => {
    for (const s of sockets) s.emit('open');
    expect(okx().sent).toEqual(['sub:ETH', 'sub:BTC']);
    okx().push({ coin: 'ETH', bid: 1, ask: 2 });
    okx().push({ coin: 'ETH', bid: 10, ask: 11 });
    sockets[1]!.push({ coin: 'BTC', bid: 5, ask: 6 });
    vi.advanceTimersByTime(30_000);
    expect(records).toEqual([{ minute: 1_001, rows: [
      { venue: 'OKX', base: 'ETH', quote: 'USDT', bids: [['10', '2']], asks: [['11', '3']] },
      { venue: 'HYPERLIQUID', base: 'BTC', quote: 'USDC', bids: [['5', '2']], asks: [['6', '3']] },
    ] }]);
    expect(prunes).toEqual([1_001 - RETAIN_MINUTES]);
    vi.advanceTimersByTime(MINUTE);
    expect(records.map((r) => r.minute)).toEqual([1_001, 1_002]);
  });

  it('forgets a closed socket\'s books and reconnects with growing backoff, reset by a push', () => {
    okx().emit('open');
    okx().push({ coin: 'ETH', bid: 1, ask: 2 });
    okx().emit('close');
    vi.advanceTimersByTime(30_000);
    expect(records.at(-1)!.rows).toEqual([]);
    const count = () => sockets.filter((s) => s.url === 'wss://OKX').length;
    expect(count()).toBe(2); // first retry after 1 s
    okx().emit('close');
    vi.advanceTimersByTime(1_000);
    expect(count()).toBe(2);
    vi.advanceTimersByTime(1_000);
    expect(count()).toBe(3); // then 2 s
    okx().emit('open');
    okx().push('pong');
    okx().emit('close');
    vi.advanceTimersByTime(1_000);
    expect(count()).toBe(4);
  });

  it('pings every 20 s and drops a socket silent for over 60 s', () => {
    okx().emit('open');
    const first = okx();
    vi.advanceTimersByTime(20_000);
    expect(first.sent.filter((f) => f === 'ping')).toHaveLength(1);
    first.push('pong');
    vi.advanceTimersByTime(60_000);
    expect(first.terminated).toBe(false);
    vi.advanceTimersByTime(20_000);
    expect(first.terminated).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(okx()).not.toBe(first);
  });

  it('stops writing a coin whose pushes stopped two minutes ago on a live socket', () => {
    okx().emit('open');
    okx().push({ coin: 'ETH', bid: 1, ask: 2 });
    okx().push({ coin: 'BTC', bid: 3, ask: 4 });
    vi.advanceTimersByTime(30_000);
    for (let i = 0; i < 2; i++) {
      okx().push({ coin: 'BTC', bid: 3, ask: 4 });
      vi.advanceTimersByTime(MINUTE);
    }
    // ETH last pushed at 1000:30; its 1003 sample would be 2.5 minutes old.
    expect(records.map((r) => r.rows.map((row) => row.base))).toEqual([['ETH', 'BTC'], ['ETH', 'BTC'], ['BTC']]);
  });

  it('drops and reconnects a socket whose feed lost its place', () => {
    okx().emit('open');
    const first = okx();
    first.push({ coin: 'ETH', bid: 1, ask: 2 });
    first.push('resync');
    expect(first.terminated).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(okx()).not.toBe(first);
    vi.advanceTimersByTime(30_000);
    expect(records.at(-1)!.rows).toEqual([]);
  });

  it('keeps sampling after the store fails a write', () => {
    failRecord = true;
    okx().emit('open');
    okx().push({ coin: 'ETH', bid: 1, ask: 2 });
    expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
    failRecord = false;
    vi.advanceTimersByTime(MINUTE);
    expect(records).toHaveLength(1);
  });

  it('stops for good', () => {
    sampler.stop();
    expect(sockets.every((s) => s.terminated)).toBe(true);
    const before = sockets.length;
    vi.advanceTimersByTime(5 * MINUTE);
    expect(sockets).toHaveLength(before);
    expect(records).toEqual([]);
  });
});

it('retries a connect that throws', () => {
  vi.useFakeTimers();
  let calls = 0;
  const s = createBookSampler({
    feeds: [feed('OKX')], bases: ['ETH'], store: { record: () => {}, prune: () => {} }, log: () => {},
    connect: (url) => { calls++; if (calls === 1) throw new Error('bad proxy'); return new FakeSocket(url); },
  });
  s.start();
  vi.advanceTimersByTime(1_000);
  expect(calls).toBe(2);
  s.stop();
  vi.useRealTimers();
});

describe('book sampler REST polls', () => {
  it('reads each polled venue coin by coin at the minute and records what answered under that minute, never after stop', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000 * MINUTE + 30_000);
    const rows: Array<{ minute: number; rows: SampleRow[] }> = [];
    const reads: string[] = [];
    let release: () => void = () => {};
    const s = createBookSampler({
      feeds: [], bases: ['ETH', 'BTC'], log: () => {}, connect: () => { throw new Error('no sockets'); },
      store: { record: (minute, r) => { rows.push({ minute, rows: r }); }, prune: () => {} },
      polls: [{ venue: 'KRAKEN', quote: 'USD', read: async (base) => {
        reads.push(base);
        if (base === 'BTC') throw new Error('timeout');
        await new Promise<void>((resolve) => { release = resolve; });
        return { bids: [[10, 1]], asks: [[11, 2]], ts: 0 };
      } }],
    });
    s.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toEqual(['ETH']); // one coin at a time
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['ETH', 'BTC']);
    expect(rows.filter((r) => r.rows.length)).toEqual([{ minute: 1_001, rows: [{ venue: 'KRAKEN', base: 'ETH', quote: 'USD', bids: [['10', '1']], asks: [['11', '2']] }] }]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    s.stop();
    s.start(); // a late read from before the stop still must not write
    release();
    await vi.advanceTimersByTimeAsync(0);
    s.stop();
    expect(rows.filter((r) => r.rows.length).map((r) => r.minute)).toEqual([1_001]);
    vi.useRealTimers();
  });
});
