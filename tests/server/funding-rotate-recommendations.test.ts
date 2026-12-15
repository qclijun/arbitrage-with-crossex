import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { openBookSampleStore } from '../../src/server/funding/book-samples/store';
import { Store } from '../../src/engine/db';
import { deal, order } from '../helpers/slice-fixture';
import { FakeVenue, VirtualClock } from '../unit/engine-sim';
import { HOST, makeTestApp } from './helpers/gate-nock';

const SHORT_OLD = 'OKX_FUTURE_ETH_USDT';
const LONG_RET = 'BINANCE_FUTURE_ETH_USDT';
const SHORT_GOOD = 'BYBIT_FUTURE_ETH_USDT';
const SHORT_NO_HIST = 'GATE_FUTURE_ETH_USDT';
const LONG_KRAKEN = 'KRAKEN_FUTURE_ETH_USD';

const dirs: string[] = [];
function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rot-rec-'));
  dirs.push(d);
  return d;
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('GET /api/funding/rotate/recommendations', () => {
  it('filters strictly to shared-retained-leg candidates, makes ZERO live book calls, excludes disabled new venues, attaches risk tags, and sorts UNKNOWN last', async () => {
    const dir = tempDir();
    const bookSamples = openBookSampleStore(path.join(dir, 'book-samples.sqlite'));
    const clock = new VirtualClock();
    const nowMinute = Math.floor(clock.now() / 60_000);
    // Populate 15 matched minutes at 10-min intervals in 7d window + 24h window for OKX, BINANCE, BYBIT
    for (let i = 1; i <= 15; i++) {
      const m = nowMinute - i * 10;
      for (const [venue, quote, bid, ask] of [
        ['OKX', 'USDT', '2499', '2501'],
        ['BINANCE', 'USDT', '2499.5', '2500.5'],
        ['BYBIT', 'USDT', '2502', '2504'],
        ['GATE', 'USDT', '2500', '2502'],
      ] as const) {
        bookSamples.record(m, [{ venue, base: 'ETH', quote, bids: [[bid, '10']], asks: [[ask, '10']] }]);
      }
    }

    const store = new Store(':memory:', { programVersion: '9.9.9' });
    const venue = new FakeVenue();
    store.admission.enable(clock.now());
    store.slices.create({
      id: 'slice-src',
      kind: 'funding-two-leg',
      source: { test: true },
      legs: [{ leg: 'short', contract: SHORT_OLD, side: 'short' }, { leg: 'long', contract: LONG_RET, side: 'long' }],
      observed: { [SHORT_OLD]: '0', [LONG_RET]: '0' },
      now: 1,
    });
    deal(store, 'seed', { contract: LONG_RET, side: 'BUY' }, { contract: SHORT_OLD, side: 'SELL' }, '1', { mode: 'DONE', createdAt: 10 });
    store.slices.attach('seed', 'slice-src', 'open');
    order(store, 'seed', 'A', '1', '1');
    order(store, 'seed', 'B', '1', '1');
    store.slices.bookFills('seed', 15);

    let liveBookCalls = 0;
    const reads = {
      rules: async () => [SHORT_OLD, LONG_RET, SHORT_GOOD, SHORT_NO_HIST, LONG_KRAKEN].map((symbol) => ({
        symbol, state: 'live', businessType: 'FUTURE', lotSize: '0.1', minSize: '0.1', minNotional: '5', tickSize: '0.01', maxMarketSize: '100', maxLimitSize: '100',
      })) as never,
      leverageMax: async () => new Map([[SHORT_GOOD, 20], [SHORT_NO_HIST, 20]]),
      leverage: async () => ({}),
      fees: async () => [
        { exchangeType: 'OKX', futureMakerFee: '0.0002', futureTakerFee: '0.0005' },
        { exchangeType: 'BINANCE', futureMakerFee: '0.0001', futureTakerFee: '0.00045' },
        { exchangeType: 'BYBIT', futureMakerFee: '0.0002', futureTakerFee: '0.00055' },
        { exchangeType: 'GATE', futureMakerFee: '0.0002', futureTakerFee: '0.00055' },
      ],
      book: async () => {
        liveBookCalls += 1;
        throw new Error('live book MUST NOT be called by recommendations');
      },
      account: async () => ({
        marginBalance: '3000',
        initialMargin: '1000',
        availableMargin: '2000',
        assets: [
          // High-rate (>10%), thin equity (<500) bucket + USDT liability
          { coin: 'USDT', exchangeType: 'CROSSEX', equity: '200', liability: '50', borrowingInitialMargin: '0', borrowingMaintenanceMargin: '0' },
        ],
      }) as never,
      positions: async () => [
        { symbol: SHORT_OLD, positionSide: 'SHORT', positionQty: '-1', initialMargin: '500', positionValue: '2500', leverage: '5' },
        { symbol: LONG_RET, positionSide: 'LONG', positionQty: '1', initialMargin: '500', positionValue: '2500', leverage: '5' },
      ],
      openOrders: async () => [],
      historyOrders: async () => [],
      interestRates: async () => [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.00002' }], // ~17.52% APR!
    };

    const legOfMap: Record<string, { venue: string; contractId: string }> = {
      [SHORT_OLD]: { venue: 'OKX', contractId: 'ETH-USDT-SWAP' },
      [LONG_RET]: { venue: 'BINANCE', contractId: 'ETHUSDT' },
      [SHORT_GOOD]: { venue: 'BYBIT', contractId: 'ETHUSDT' },
      [SHORT_NO_HIST]: { venue: 'GATE', contractId: 'ETH_USDT' },
    };

    const market = {
      view: () => ({
        contracts: {
          state: 'ready' as const,
          at: clock.now(),
          lastAttempt: { at: clock.now(), ok: true },
          listings: [
            { venue: 'OKX', contractId: 'ETH-USDT-SWAP', symbol: SHORT_OLD, underlying: { id: 'ETH', evidence: 'ok' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'ok' } },
            { venue: 'BINANCE', contractId: 'ETHUSDT', symbol: LONG_RET, underlying: { id: 'ETH', evidence: 'ok' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'ok' } },
            { venue: 'BYBIT', contractId: 'ETHUSDT', symbol: SHORT_GOOD, underlying: { id: 'ETH', evidence: 'ok' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'ok' } },
            { venue: 'GATE', contractId: 'ETH_USDT', symbol: SHORT_NO_HIST, underlying: { id: 'ETH', evidence: 'ok' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'ok' } },
            { venue: 'KRAKEN', contractId: 'PF_ETHUSD', symbol: LONG_KRAKEN, underlying: { id: 'ETH', evidence: 'ok' }, rateBasis: { id: 'linear-index-notional-fraction', evidence: 'ok' } },
            // Unrelated coin BTC should be ignored
            { venue: 'BYBIT', contractId: 'BTCUSDT', symbol: 'BYBIT_FUTURE_BTC_USDT', underlying: { id: 'BTC', evidence: 'ok' }, rateBasis: { id: 'linear-mark-notional-fraction', evidence: 'ok' } },
          ],
        },
        current: new Map([
          ['BYBIT\u0000ETHUSDT', { rate: '0.0003', intervalHours: 8, at: clock.now() }],
          ['BINANCE\u0000ETHUSDT', { rate: '0.00005', intervalHours: 8, at: clock.now() }],
        ]),
        feeds: [],
      }),
    };

    const history = {
      snapshot: () => null,
      view: () => ({ state: 'cold' as const, snapshotId: null, cutoff: null, cutoffBehind: null, publishedAt: null, restored: null, refreshing: false, lastRound: null, persistence: { restore: null, lastSave: null } }),
      evaluate: (pair: { short: { venue: string }; long: { venue: string }; days: number }) => {
        // GATE missing 30d/7d APR!
        if (pair.short.venue === 'GATE' || pair.long.venue === 'GATE') return null;
        return {
          historyEligible: true,
          short: { restored: undefined },
          long: { restored: undefined },
          netAnnualized: pair.short.venue === 'BYBIT' ? '30' : pair.short.venue === 'OKX' ? '4' : '-10',
        } as never;
      },
    };

    app = makeTestApp({
      engine: { store, venue, clock },
      funding: { history: { recheck: () => ({ admitted: false, reason: 'history-cold-start' }) }, legOf: (s) => legOfMap[s] ?? null, reads, bookSamples },
      opportunities: { history, market },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/funding/rotate/recommendations?sliceId=slice-src',
      headers: HOST,
    });
    expect(res.statusCode).toBe(200);
    expect(liveBookCalls).toBe(0);
    const { data } = res.json();
    expect(data.fullRotateNoticeKey).toBe('rotate.fullRotateHint');
    expect(data.rows.every((r: any) => r.newLeg.venue !== 'KRAKEN')).toBe(true);
    expect(data.rows.every((r: any) => r.underlying === 'ETH')).toBe(true);

    // Every candidate shares either retainedSide='long' (LONG_RET) or retainedSide='short' (SHORT_OLD)
    const bybitKeepLong = data.rows.find((r: any) => r.newLeg.symbol === SHORT_GOOD && r.retainedSide === 'long');
    expect(bybitKeepLong).toBeDefined();
    expect(bybitKeepLong.category).toBe('PASS');
    expect(bybitKeepLong.riskTags).toContain('high-borrow-thin-bucket');
    expect(Number(bybitKeepLong.dailyDeltaUsd)).toBeGreaterThan(0);

    // GATE missing APR is marked UNKNOWN and ranked strictly after actionable rows!
    const gateIdx = data.rows.findIndex((r: any) => r.newLeg.symbol === SHORT_NO_HIST && r.retainedSide === 'long');
    const bybitIdx = data.rows.findIndex((r: any) => r.newLeg.symbol === SHORT_GOOD && r.retainedSide === 'long');
    expect(data.rows[gateIdx].category).toBe('UNKNOWN');
    expect(data.rows[gateIdx].riskTags).toContain('apr-unknown');
    expect(bybitIdx).toBeLessThan(gateIdx);

    bookSamples.close();
  });
});
