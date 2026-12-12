import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openBookSampleStore, type BookSampleStore } from '../../src/server/funding/book-samples/store';
import type { Level } from '../../src/core/funding/scenario';
import { entryMedianOf, readSpreadHistory, WINDOW_MINUTES } from '../../src/server/funding/book-samples/median';

let dir: string;
let file: string;
let store: BookSampleStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-samples-'));
  file = path.join(dir, 'book-samples.sqlite');
  store = openBookSampleStore(file);
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const levels = (n: number, from: number): Level[] => Array.from({ length: n }, (_, i) => [String(from + i), '1.5']);

it('keeps the top five levels of each venue and coin per minute, across a reopen', () => {
  store.record(100, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: levels(7, 10), asks: levels(2, 20) },
    { venue: 'HYPERLIQUID', base: 'ETH', quote: 'USDC', bids: levels(1, 30), asks: levels(1, 31) }]);
  store.record(101, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: levels(1, 40), asks: levels(1, 41) }]);
  store.close();
  store = openBookSampleStore(file);
  expect(store.read('OKX', 'ETH', 'USDT', 99)).toEqual([
    { minute: 100, bids: levels(5, 10), asks: levels(2, 20) },
    { minute: 101, bids: levels(1, 40), asks: levels(1, 41) },
  ]);
  expect(store.read('OKX', 'ETH', 'USDT', 100).map((s) => s.minute)).toEqual([101]);
  expect(store.read('OKX', 'BTC', 'USDT', 0)).toEqual([]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('replaces a minute written twice', () => {
  store.record(100, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: levels(1, 10), asks: levels(1, 11) }]);
  store.record(100, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: levels(1, 50), asks: levels(1, 51) }]);
  expect(store.read('OKX', 'ETH', 'USDT', 0)).toEqual([{ minute: 100, bids: levels(1, 50), asks: levels(1, 51) }]);
});

it('drops minutes older than the cutoff', () => {
  for (const minute of [100, 101, 102]) store.record(minute, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: levels(1, 1), asks: levels(1, 2) }]);
  store.record(100, [{ venue: 'OKX', base: 'BTC', quote: 'USDT', bids: levels(1, 1), asks: levels(1, 2) }]);
  store.prune(102);
  expect(store.read('OKX', 'ETH', 'USDT', 0).map((s) => s.minute)).toEqual([102]);
  expect(store.read('OKX', 'BTC', 'USDT', 0)).toEqual([]);
});

it('answers the window\'s median for a venue pair from the week it kept', () => {
  const now = 200_000;
  const week = 7 * 24 * 60;
  const ask = (p: string): Level[] => [[p, '9']];
  for (let m = now - week + 1; m <= now; m++) {
    store.record(m, [{ venue: 'OKX', base: 'ETH', quote: 'USDT', bids: ask('1'), asks: ask('100.5') },
      { venue: 'HYPERLIQUID', base: 'ETH', quote: 'USDC', bids: ask('1'), asks: ask('100') }]);
  }
  const query = { base: 'ETH', makerVenue: 'OKX', makerQuote: 'USDT', hedgeVenue: 'HYPERLIQUID', hedgeQuote: 'USDC', nowMs: now * 60_000 + 59_999 };
  expect(entryMedianOf(readSpreadHistory(store, query), 'SELL', '1')).toEqual({ status: 'known', medianBp: '50', minutes: WINDOW_MINUTES });
  expect(entryMedianOf(readSpreadHistory(store, { ...query, hedgeVenue: 'BINANCE', hedgeQuote: 'USDT' }), 'SELL', '1'))
    .toEqual({ status: 'none', reason: 'few-samples', minutes: 0 });
});

it('keeps a venue\'s USDT and USDC contracts apart in the same minute', () => {
  store.record(100, [{ venue: 'BINANCE', base: 'BTC', quote: 'USDT', bids: levels(1, 10), asks: levels(1, 11) },
    { venue: 'BINANCE', base: 'BTC', quote: 'USDC', bids: levels(1, 20), asks: levels(1, 21) }]);
  expect(store.read('BINANCE', 'BTC', 'USDT', 0)).toEqual([{ minute: 100, bids: levels(1, 10), asks: levels(1, 11) }]);
  expect(store.read('BINANCE', 'BTC', 'USDC', 0)).toEqual([{ minute: 100, bids: levels(1, 20), asks: levels(1, 21) }]);
});

it('keeps a file\'s pre-quote history under each venue\'s primary quote', () => {
  store.close();
  fs.rmSync(file);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE samples (venue TEXT NOT NULL, base TEXT NOT NULL, minute INTEGER NOT NULL, bids TEXT NOT NULL,
    asks TEXT NOT NULL, PRIMARY KEY (venue, base, minute)) WITHOUT ROWID; CREATE INDEX samples_minute ON samples (minute);`);
  const old = db.prepare('INSERT INTO samples VALUES (?, ?, ?, ?, ?)');
  for (const venue of ['BINANCE', 'HYPERLIQUID', 'KRAKEN']) old.run(venue, 'BTC', 100, JSON.stringify(levels(1, 1)), JSON.stringify(levels(1, 2)));
  db.close();
  store = openBookSampleStore(file);
  const kept = [{ minute: 100, bids: levels(1, 1), asks: levels(1, 2) }];
  expect(store.read('BINANCE', 'BTC', 'USDT', 0)).toEqual(kept);
  expect(store.read('BINANCE', 'BTC', 'USDC', 0)).toEqual([]);
  expect(store.read('HYPERLIQUID', 'BTC', 'USDC', 0)).toEqual(kept);
  expect(store.read('KRAKEN', 'BTC', 'USD', 0)).toEqual(kept);
  store.record(100, [{ venue: 'BINANCE', base: 'BTC', quote: 'USDC', bids: levels(1, 5), asks: levels(1, 6) }]);
  expect(store.read('BINANCE', 'BTC', 'USDC', 0)).toHaveLength(1);
  store.close();
  store = openBookSampleStore(file);
  expect(store.read('BINANCE', 'BTC', 'USDT', 0)).toEqual(kept);
});
