import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openBookSampleStore, type BookSampleStore } from '../../src/server/funding/book-samples/store';
import type { Level } from '../../src/core/funding/scenario';
import { entryMedianOf, readSpreadHistory } from '../../src/server/funding/book-samples/median';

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
  store.record(100, [{ venue: 'OKX', base: 'ETH', bids: levels(7, 10), asks: levels(2, 20) },
    { venue: 'HYPERLIQUID', base: 'ETH', bids: levels(1, 30), asks: levels(1, 31) }]);
  store.record(101, [{ venue: 'OKX', base: 'ETH', bids: levels(1, 40), asks: levels(1, 41) }]);
  store.close();
  store = openBookSampleStore(file);
  expect(store.read('OKX', 'ETH', 99)).toEqual([
    { minute: 100, bids: levels(5, 10), asks: levels(2, 20) },
    { minute: 101, bids: levels(1, 40), asks: levels(1, 41) },
  ]);
  expect(store.read('OKX', 'ETH', 100).map((s) => s.minute)).toEqual([101]);
  expect(store.read('OKX', 'BTC', 0)).toEqual([]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('replaces a minute written twice', () => {
  store.record(100, [{ venue: 'OKX', base: 'ETH', bids: levels(1, 10), asks: levels(1, 11) }]);
  store.record(100, [{ venue: 'OKX', base: 'ETH', bids: levels(1, 50), asks: levels(1, 51) }]);
  expect(store.read('OKX', 'ETH', 0)).toEqual([{ minute: 100, bids: levels(1, 50), asks: levels(1, 51) }]);
});

it('reports the oldest kept minute and drops minutes older than the cutoff', () => {
  expect(store.earliest('OKX', 'ETH')).toBeNull();
  for (const minute of [100, 101, 102]) store.record(minute, [{ venue: 'OKX', base: 'ETH', bids: levels(1, 1), asks: levels(1, 2) }]);
  store.record(100, [{ venue: 'OKX', base: 'BTC', bids: levels(1, 1), asks: levels(1, 2) }]);
  expect(store.earliest('OKX', 'ETH')).toBe(100);
  store.prune(102);
  expect(store.earliest('OKX', 'ETH')).toBe(102);
  expect(store.earliest('OKX', 'BTC')).toBeNull();
});

it('answers the week\'s median for a venue pair from what it kept', () => {
  const now = 200_000;
  const week = 7 * 24 * 60;
  const ask = (p: string): Level[] => [[p, '9']];
  for (let m = now - week + 1; m <= now; m++) {
    store.record(m, [{ venue: 'OKX', base: 'ETH', bids: ask('1'), asks: ask('100.5') },
      { venue: 'HYPERLIQUID', base: 'ETH', bids: ask('1'), asks: ask('100') }]);
  }
  const query = { base: 'ETH', makerVenue: 'OKX', hedgeVenue: 'HYPERLIQUID', nowMs: now * 60_000 + 59_999 };
  expect(entryMedianOf(readSpreadHistory(store, query), 'SELL', '1')).toEqual({ status: 'known', medianBp: '50', coverage: 1 });
  expect(entryMedianOf(readSpreadHistory(store, { ...query, hedgeVenue: 'BINANCE' }), 'SELL', '1'))
    .toMatchObject({ status: 'none', reason: 'short-history' });
});
