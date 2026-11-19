/**
 * Deribit minute book sampling & 7-day entry spread median tests (ticket 02):
 * - REST polling via restBookPolls() into book-samples.sqlite covering FUNDING_ASSETS
 * - Safe failure skipping without affecting other coins or polled venues
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import axios, { AxiosError } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FUNDING_ASSETS } from '../../src/core/coins';
import type { Level } from '../../src/core/funding/scenario';
import { restBookPolls, SAMPLED_BOOK_QUOTE } from '../../src/server/funding/book-samples';
import { MIN_MINUTES } from '../../src/server/funding/book-samples/median';
import { createBookSampler } from '../../src/server/funding/book-samples/sampler';
import { openBookSampleStore, type BookSampleStore } from '../../src/server/funding/book-samples/store';
import { fundingWorld, LEGS, type FundingWorld } from '../helpers/funding-intent-fixture';

const MINUTE = 60_000;
const originalAdapter = axios.defaults.adapter;
const ADDED_LEGS = [
  'DERIBIT_FUTURE_BTC_USDC',
  'DERIBIT_FUTURE_BTC_USDT',
  'BINANCE_FUTURE_BTC_USDT',
];

const tempDirs: string[] = [];
const sampleStores: BookSampleStore[] = [];
let sampler: ReturnType<typeof createBookSampler> | undefined;
let w: FundingWorld | undefined;

afterEach(async () => {
  await w?.app.close();
  w = undefined;
  for (const sym of ADDED_LEGS) delete LEGS[sym];
  sampler?.stop();
  sampler = undefined;
  while (sampleStores.length) {
    try { sampleStores.pop()!.close(); } catch { /* already closed */ }
  }
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  axios.defaults.adapter = originalAdapter;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeTempStore(): BookSampleStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deribit-book-samples-'));
  tempDirs.push(dir);
  const store = openBookSampleStore(path.join(dir, 'book-samples.sqlite'));
  sampleStores.push(store);
  return store;
}

describe('Deribit minute book sampler', () => {
  it('registers DERIBIT as USDC and polls all FUNDING_ASSETS sequentially once per minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000 * MINUTE + 30_000);
    vi.stubEnv('GATE_PROXY', '');

    expect(SAMPLED_BOOK_QUOTE.DERIBIT).toBe('USDC');
    const polls = restBookPolls();
    expect(polls.map((p) => p.venue)).toEqual(expect.arrayContaining(['KRAKEN', 'LIGHTER', 'DERIBIT']));

    const store = makeTempStore();
    const urls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;

      const url = new URL(config.url!);
      const inst = url.searchParams.get('instrument_name') ?? '';
      const bids = inst.startsWith('BTC_')
        ? [[62965.6, 2.1588], [62965.5, 0.1501]]
        : inst.startsWith('DOGE_')
          ? [[0.05884, 6171], [0.05883, 50000]]
          : [[100, 10], [99, 20]];
      const asks = inst.startsWith('BTC_')
        ? [[62965.7, 3.6246], [62966.0, 0.1501]]
        : inst.startsWith('DOGE_')
          ? [[0.05889, 280183], [0.0589, 100000]]
          : [[101, 10], [102, 20]];
      return {
        data: { jsonrpc: '2.0', result: { state: 'open', instrument_name: inst, bids, asks } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    const deribitPoll = polls.filter((p) => p.venue === 'DERIBIT');
    sampler = createBookSampler({
      feeds: [],
      bases: FUNDING_ASSETS,
      store,
      polls: deribitPoll,
      connect: () => { throw new Error('no sockets'); },
      log: () => {},
    });

    sampler.start();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(maxInFlight).toBe(1);
    expect(urls).toEqual(
      FUNDING_ASSETS.map(
        (coin) => `https://www.deribit.com/api/v2/public/get_order_book?instrument_name=${coin}_USDC-PERPETUAL&depth=100`,
      ),
    );
    for (const coin of FUNDING_ASSETS) {
      expect(store.read('DERIBIT', coin, 0)).toHaveLength(1);
    }
    expect(store.read('DERIBIT', 'BTC', 0)[0]).toEqual({
      minute: 1_001,
      bids: [['62965.6', '2.1588'], ['62965.5', '0.1501']],
      asks: [['62965.7', '3.6246'], ['62966', '0.1501']],
    });
    expect(store.read('DERIBIT', 'DOGE', 0)[0]).toEqual({
      minute: 1_001,
      bids: [['0.05884', '6171'], ['0.05883', '50000']],
      asks: [['0.05889', '280183'], ['0.0589', '100000']],
    });
  });

  it('skips a failing Deribit read without affecting other coins or polled venues', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000 * MINUTE + 30_000);
    vi.stubEnv('GATE_PROXY', '');

    const store = makeTempStore();
    const logs: string[] = [];
    let round = 0;

    axios.defaults.adapter = async (config) => {
      const url = config.url!;
      if (url.includes('www.deribit.com')) {
        if (round === 1 && url.includes('BTC_USDC-PERPETUAL')) {
          throw new AxiosError('private-deribit-secret', 'ERR_BAD_RESPONSE', config, {}, {
            data: 'private-deribit-secret', status: 503, statusText: 'Unavailable', headers: {}, config,
          });
        }
        if (round >= 2) {
          throw new AxiosError('private-deribit-secret', 'ERR_BAD_RESPONSE', config, {}, {
            data: 'private-deribit-secret', status: 503, statusText: 'Unavailable', headers: {}, config,
          });
        }
        return {
          data: { jsonrpc: '2.0', result: { state: 'open', bids: [[0.05884, 6171]], asks: [[0.05889, 280183]] } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      if (url.includes('futures.kraken.com')) {
        return {
          data: { result: 'success', orderBook: { bids: [[100, 1]], asks: [[101, 1]] } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      if (url.endsWith('/orderBooks')) {
        return {
          data: {
            code: 200,
            order_books: [
              { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active' },
              { symbol: 'DOGE', market_id: 2, market_type: 'perp', status: 'active' },
            ],
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      if (url.includes('/orderBookOrders')) {
        return {
          data: { bids: [{ price: '100', remaining_base_amount: '1' }], asks: [{ price: '101', remaining_base_amount: '1' }] },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      throw new Error(`unexpected URL ${url}`);
    };

    sampler = createBookSampler({
      feeds: [],
      bases: ['BTC', 'DOGE'],
      store,
      polls: restBookPolls(),
      connect: () => { throw new Error('no sockets'); },
      log: (msg) => logs.push(msg),
    });

    sampler.start();

    round = 1;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.read('DERIBIT', 'BTC', 0)).toEqual([]);
    expect(store.read('DERIBIT', 'DOGE', 0).map((s) => s.minute)).toEqual([1_001]);
    expect(store.read('KRAKEN', 'BTC', 0).map((s) => s.minute)).toEqual([1_001]);
    expect(store.read('KRAKEN', 'DOGE', 0).map((s) => s.minute)).toEqual([1_001]);
    expect(store.read('LIGHTER', 'BTC', 0).map((s) => s.minute)).toEqual([1_001]);
    expect(store.read('LIGHTER', 'DOGE', 0).map((s) => s.minute)).toEqual([1_001]);

    round = 2;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(store.read('DERIBIT', 'BTC', 0)).toEqual([]);
    expect(store.read('DERIBIT', 'DOGE', 0).map((s) => s.minute)).toEqual([1_001]);
    expect(store.read('KRAKEN', 'BTC', 0).map((s) => s.minute)).toEqual([1_001, 1_002]);
    expect(store.read('LIGHTER', 'DOGE', 0).map((s) => s.minute)).toEqual([1_001, 1_002]);

    expect(logs.some((m) => m.includes('DERIBIT') && m.includes('http at book (HTTP 503)'))).toBe(true);
    expect(logs.join('\n')).not.toContain('private-deribit-secret');
  });
});

function setupBtcPreviewWorld(store: BookSampleStore, books: Record<string, { bids: [number, number][]; asks: [number, number][] }>): FundingWorld {
  const world = fundingWorld({ bookSamples: store });
  w = world;
  const spec = { state: 'live', businessType: 'FUTURE', lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1', maxMarketSize: '100', maxLimitSize: '100' };
  LEGS.DERIBIT_FUTURE_BTC_USDC = { venue: 'DERIBIT', contractId: 'BTC_USDC-PERPETUAL' };
  LEGS.DERIBIT_FUTURE_BTC_USDT = { venue: 'DERIBIT', contractId: 'BTC_USDT-PERPETUAL' };
  LEGS.BINANCE_FUTURE_BTC_USDT = { venue: 'BINANCE', contractId: 'BTCUSDT' };
  world.state.rules.push(
    { symbol: 'DERIBIT_FUTURE_BTC_USDC', ...spec, minNotional: null as never },
    { symbol: 'DERIBIT_FUTURE_BTC_USDT', ...spec, minNotional: null as never },
    { symbol: 'BINANCE_FUTURE_BTC_USDT', ...spec, minNotional: '5' },
  );
  for (const sym of ADDED_LEGS) {
    world.state.leverageMax.set(sym, 20);
    world.state.leverage[sym] = '5';
  }
  world.state.fees.push({ exchangeType: 'DERIBIT', futureMakerFee: '0.0002', futureTakerFee: '0.0005' });
  for (const [sym, book] of Object.entries(books)) {
    world.state.books[sym] = { book: { ...book, ts: 0 }, failure: null };
  }
  return world;
}

function seedMinutes(
  store: BookSampleStore,
  nowMinute: number,
  minutes: number,
  deribitBook: { bids: Level[]; asks: Level[] },
  binanceBook: { bids: Level[]; asks: Level[] },
): void {
  for (let i = 0; i < minutes; i++) {
    store.record(nowMinute - i, [
      { venue: 'DERIBIT', base: 'BTC', ...deribitBook },
      { venue: 'BINANCE', base: 'BTC', ...binanceBook },
    ]);
  }
}

describe('Deribit preview 7-day median & entry floor', () => {
  const deribitLeg = { venue: 'DERIBIT', contractId: 'BTC_USDC-PERPETUAL', symbol: 'DERIBIT_FUTURE_BTC_USDC' };
  const binanceLeg = { venue: 'BINANCE', contractId: 'BTCUSDT', symbol: 'BINANCE_FUTURE_BTC_USDT' };

  it('returns few-samples below MIN_MINUTES and uses preview - 2bp', async () => {
    const store = makeTempStore();
    const world = setupBtcPreviewWorld(store, {
      DERIBIT_FUTURE_BTC_USDC: { bids: [[62475, 1]], asks: [[62485, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62500, 1]], asks: [[62510, 1]] },
    });
    const nowMinute = Math.floor(world.clock.now() / MINUTE);
    seedMinutes(store, nowMinute, MIN_MINUTES - 1, { bids: [['62437.5', '1']], asks: [['62447.5', '1']] }, { bids: [['62500', '1']], asks: [['62510', '1']] });

    const { status, body } = await world.preview({
      underlying: 'BTC',
      short: binanceLeg,
      long: deribitLeg,
      quantity: '0.01',
      makerLeg: 'long',
      leverage: { short: '5', long: '5' },
    });
    expect(status).toBe(200);
    expect(body.data.blockers).toEqual([]);
    expect(body.data.content.entrySpreadBp).toBe('4');
    expect(body.data.content.entryMedian).toEqual({ status: 'none', reason: 'few-samples', minutes: MIN_MINUTES - 1 });
    expect(body.data.content.entryFloorBp).toBe('2');
  });

  it('returns known 7-day median and max(preview, median) - 2bp floor for Deribit maker & hedge', async () => {
    // 1) Deribit as BUY maker (stored median 10bp > preview 4bp => floor 8bp)
    const store1 = makeTempStore();
    const world1 = setupBtcPreviewWorld(store1, {
      DERIBIT_FUTURE_BTC_USDC: { bids: [[62475, 1]], asks: [[62485, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62500, 1]], asks: [[62510, 1]] },
    });
    seedMinutes(store1, Math.floor(world1.clock.now() / MINUTE), MIN_MINUTES, { bids: [['62437.5', '1']], asks: [['62447.5', '1']] }, { bids: [['62500', '1']], asks: [['62510', '1']] });
    const res1 = await world1.preview({
      underlying: 'BTC',
      short: binanceLeg,
      long: deribitLeg,
      quantity: '0.01',
      makerLeg: 'long',
      leverage: { short: '5', long: '5' },
    });
    expect(res1.body.data.content.entrySpreadBp).toBe('4');
    expect(res1.body.data.content.entryMedian).toEqual({ status: 'known', medianBp: '10', minutes: MIN_MINUTES });
    expect(res1.body.data.content.entryFloorBp).toBe('8');
    await world1.app.close();
    store1.close();

    // 2) Deribit as SELL maker (stored median 10bp > preview 4bp => floor 8bp)
    const store2 = makeTempStore();
    const world2 = setupBtcPreviewWorld(store2, {
      DERIBIT_FUTURE_BTC_USDC: { bids: [[62515, 1]], asks: [[62525, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62490, 1]], asks: [[62500, 1]] },
    });
    seedMinutes(store2, Math.floor(world2.clock.now() / MINUTE), MIN_MINUTES, { bids: [['62552.5', '1']], asks: [['62562.5', '1']] }, { bids: [['62490', '1']], asks: [['62500', '1']] });
    const res2 = await world2.preview({
      underlying: 'BTC',
      short: deribitLeg,
      long: binanceLeg,
      quantity: '0.01',
      makerLeg: 'short',
      leverage: { short: '5', long: '5' },
    });
    expect(res2.body.data.content.entrySpreadBp).toBe('4');
    expect(res2.body.data.content.entryMedian).toEqual({ status: 'known', medianBp: '10', minutes: MIN_MINUTES });
    expect(res2.body.data.content.entryFloorBp).toBe('8');
    await world2.app.close();
    store2.close();

    // 3) Deribit as hedge leg (Binance BUY maker, stored median 10bp > preview 4bp => floor 8bp)
    const store3 = makeTempStore();
    const world3 = setupBtcPreviewWorld(store3, {
      DERIBIT_FUTURE_BTC_USDC: { bids: [[62500, 1]], asks: [[62510, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62475, 1]], asks: [[62485, 1]] },
    });
    seedMinutes(store3, Math.floor(world3.clock.now() / MINUTE), MIN_MINUTES, { bids: [['62500', '1']], asks: [['62510', '1']] }, { bids: [['62437.5', '1']], asks: [['62447.5', '1']] });
    const res3 = await world3.preview({
      underlying: 'BTC',
      short: deribitLeg,
      long: binanceLeg,
      quantity: '0.01',
      makerLeg: 'long',
      leverage: { short: '5', long: '5' },
    });
    expect(res3.body.data.content.entrySpreadBp).toBe('4');
    expect(res3.body.data.content.entryMedian).toEqual({ status: 'known', medianBp: '10', minutes: MIN_MINUTES });
    expect(res3.body.data.content.entryFloorBp).toBe('8');
  });

  it('keeps preview - 2bp when the preview spread beats the 7-day median', async () => {
    const store = makeTempStore();
    const world = setupBtcPreviewWorld(store, {
      DERIBIT_FUTURE_BTC_USDC: { bids: [[62475, 1]], asks: [[62485, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62500, 1]], asks: [[62510, 1]] },
    });
    seedMinutes(store, Math.floor(world.clock.now() / MINUTE), MIN_MINUTES, { bids: [['62493.75', '1']], asks: [['62503.75', '1']] }, { bids: [['62500', '1']], asks: [['62510', '1']] });
    const { body } = await world.preview({
      underlying: 'BTC',
      short: binanceLeg,
      long: deribitLeg,
      quantity: '0.01',
      makerLeg: 'long',
      leverage: { short: '5', long: '5' },
    });
    expect(body.data.content.entrySpreadBp).toBe('4');
    expect(body.data.content.entryMedian).toEqual({ status: 'known', medianBp: '1', minutes: MIN_MINUTES });
    expect(body.data.content.entryFloorBp).toBe('2');
  });

  it('does not borrow USDC Deribit samples for a non-USDC Deribit symbol', async () => {
    const store = makeTempStore();
    const world = setupBtcPreviewWorld(store, {
      DERIBIT_FUTURE_BTC_USDT: { bids: [[62475, 1]], asks: [[62485, 1]] },
      BINANCE_FUTURE_BTC_USDT: { bids: [[62500, 1]], asks: [[62510, 1]] },
    });
    seedMinutes(store, Math.floor(world.clock.now() / MINUTE), MIN_MINUTES, { bids: [['62437.5', '1']], asks: [['62447.5', '1']] }, { bids: [['62500', '1']], asks: [['62510', '1']] });
    const { body } = await world.preview({
      underlying: 'BTC',
      short: binanceLeg,
      long: { venue: 'DERIBIT', contractId: 'BTC_USDT-PERPETUAL', symbol: 'DERIBIT_FUTURE_BTC_USDT' },
      quantity: '0.01',
      makerLeg: 'long',
      leverage: { short: '5', long: '5' },
    });
    expect(body.data.content.entryMedian).toEqual({ status: 'none', reason: 'unavailable' });
    expect(body.data.content.entryFloorBp).toBe('2');
  });
});
