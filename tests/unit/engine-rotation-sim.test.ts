import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import { tickPair } from '../../src/engine/loop';
import { TUNING, type PairRow } from '../../src/engine/types';
import { FakeVenue, VirtualClock, legSpec } from './engine-sim';

const OLD_C = 'OKX_FUTURE_ETH_USDT';
const NEW_C = 'BYBIT_FUTURE_ETH_USDT';
const RET_C = 'BINANCE_FUTURE_ETH_USDT';

const dirs: string[] = [];
function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rot-sim-'));
  dirs.push(dir);
  return path.join(dir, 'deals.sqlite');
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function seedSourceSlice(store: Store, qty: string): void {
  store.slices.create({
    id: 'src',
    kind: 'funding-two-leg',
    source: { test: true },
    legs: [
      { leg: 'long', contract: RET_C, side: 'long' },
      { leg: 'short', contract: OLD_C, side: 'short' },
    ],
    observed: { [RET_C]: '0', [OLD_C]: '0' },
    now: 1,
  });
  store.createPair({
    id: 'seed-open',
    mode: 'DONE',
    a: legSpec(RET_C, 'BUY'),
    b: legSpec(OLD_C, 'SELL'),
    targetQty: qty,
    limitPrice: '2500',
    pricePolicy: 'best',
    autoPricePolicy: 'best',
    deadlineAt: null,
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    repriceCount: 0,
    entryFloorRepriceCount: 0,
    lastMakerPlacementAt: 0,
    postOnlyRejects: 0,
    bookOutageStartedAt: 0,
    maxClip: null,
    clipBandBp: null,
    repegBehindBp: null,
    repegAutoBp: null,
    repegNotBefore: 0,
    haltKind: null,
    haltReason: null,
    reportJson: null,
    createdAt: 10,
  });
  store.slices.attach('seed-open', 'src', 'open');
  const oa = store.insertPendingOrder({ pairId: 'seed-open', leg: 'A', kind: 'maker', side: 'BUY', qty, price: '2500', tif: 'poc', now: 11 });
  const ob = store.insertPendingOrder({ pairId: 'seed-open', leg: 'B', kind: 'taker', side: 'SELL', qty, price: null, tif: 'ioc', now: 12 });
  store.updateOrder('seed-open', 'A', oa.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: '2500' });
  store.updateOrder('seed-open', 'B', ob.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: '2500' });
  store.slices.bookFills('seed-open', 15);
}

describe('single-leg rotation engine simulation', () => {
  it('sets leverage ONLY on new leg, protects entryFloorBp, and recovers across restart', async () => {
    const file = tempDb();
    const store1 = new Store(file);
    seedSourceSlice(store1, '1');
    store1.slices.create({
      id: 'dst',
      kind: 'funding-two-leg',
      source: { rotate: true },
      legs: [
        { leg: 'long', contract: RET_C, side: 'long' },
        { leg: 'short', contract: NEW_C, side: 'short' },
      ],
      observed: { [RET_C]: '1', [NEW_C]: '0' },
      now: 50,
    });

    const rotPair: PairRow = {
      id: 'rot-sim-1',
      mode: 'OPENING',
      // New short is Maker (leg A), old short reduceOnly is Hedge (leg B)
      a: legSpec(NEW_C, 'SELL'),
      b: legSpec(OLD_C, 'BUY', { reduceOnly: true }),
      targetQty: '1',
      limitPrice: null,
      pricePolicy: 'best',
      autoPricePolicy: 'best',
      deadlineAt: 1_000_000_300_000,
      entryFloorBp: '-2', // spread = (sell - buy)/buy >= -2 bp
      makerNotBefore: 0,
      hedgeNotBefore: 0,
      pocRejects: 0,
      hedgeRejectStreak: 0,
      repriceCount: 0,
      entryFloorRepriceCount: 0,
      lastMakerPlacementAt: 0,
      postOnlyRejects: 0,
      bookOutageStartedAt: 0,
      maxClip: null,
      clipBandBp: null,
      repegBehindBp: null,
      repegAutoBp: null,
      repegNotBefore: 0,
      haltKind: null,
      haltReason: null,
      reportJson: null,
      createdAt: 100,
      purpose: 'funding-two-leg',
      leverage: [{ leg: 'A', target: '7', state: 'pending', previous: null, detail: null }],
    };
    store1.createPair(rotPair);
    store1.slices.attachRotation({ dealId: 'rot-sim-1', fromSliceId: 'src', toSliceId: 'dst', toAction: 'open' });

    const venue = new FakeVenue();
    venue.leverage.set(NEW_C, '3');
    venue.leverage.set(OLD_C, '5');
    venue.leverage.set(RET_C, '5');
    venue.refPrices.set(NEW_C, '2500');
    venue.refPrices.set(OLD_C, '2500');
    // Unfavorable spread first: new ask = 2498, old ask = 2501 => spread = (2498 - 2501)/2501 = -11.99 bp < -2 bp
    venue.books.set(NEW_C, { bid: '2497', ask: '2498' });
    venue.books.set(OLD_C, { bid: '2500', ask: '2501' });

    const clock = new VirtualClock();
    const deps = { store: store1, venue, clock };

    // Tick 1: sets leverage ONLY on NEW_C (7x) and leaves OLD_C (5x) & RET_C (5x) untouched
    await tickPair(deps, 'rot-sim-1');
    expect(venue.leverageCalls).toEqual([{ contract: NEW_C, leverage: '7' }]);
    expect(venue.leverage.get(OLD_C)).toBe('5');
    expect(venue.leverage.get(RET_C)).toBe('5');

    // Tick 2: entry floor blocks maker placement while spread is -12 bp (< -2 bp)
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-sim-1');
    expect(venue.createCalls).toHaveLength(0);

    // Spread recovers: new ask = 2502, old ask = 2500 => +8 bp >= -2 bp
    venue.books.set(NEW_C, { bid: '2501', ask: '2502' });
    venue.books.set(OLD_C, { bid: '2499', ask: '2500' });
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-sim-1');
    expect(venue.createCalls).toHaveLength(1);
    const makerCid = venue.createCalls[0]!;
    venue.fill(makerCid, '0.4');

    // Tick 4: observes 0.4 maker fill and hedges 0.4 reduceOnly on OLD_C; simulate crash/restart after!
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-sim-1');
    expect(store1.slices.get('dst')!.legs.find((l) => l.leg === 'long')!.qty).toBe('0.4');
    expect(store1.slices.get('dst')!.legs.find((l) => l.leg === 'short')!.qty).toBe('0.4');
    store1.close();

    // Restart from SQLite file!
    const store2 = new Store(file);
    try {
      const deps2 = { store: store2, venue, clock };
      venue.fill(makerCid, '0.6');
      clock.advance(TUNING.TICK_MS);
      await tickPair(deps2, 'rot-sim-1'); // hedges remaining 0.6 on OLD_C
      clock.advance(TUNING.TICK_MS);
      await tickPair(deps2, 'rot-sim-1'); // finishes DONE
      expect(store2.getPair('rot-sim-1')!.mode).toBe('DONE');
      expect(store2.slices.get('src')!.legs.map((l) => [l.leg, l.qty])).toEqual([['long', '0'], ['short', '0']]);
      expect(store2.slices.get('dst')!.legs.map((l) => [l.leg, l.qty])).toEqual([['long', '1'], ['short', '1']]);
      // Retained leg order count is strictly 0!
      expect([...venue.orders.values()].filter((o) => o.contract === RET_C)).toHaveLength(0);
    } finally {
      store2.close();
    }
  });

  it('supports both-taker mode (mode=CONVERTING) with old leg as lead A and sets leverage ONLY on new leg B', async () => {
    const store = new Store(':memory:');
    seedSourceSlice(store, '1');
    store.slices.create({
      id: 'dst',
      kind: 'funding-two-leg',
      source: { rotate: true },
      legs: [{ leg: 'long', contract: RET_C, side: 'long' }, { leg: 'short', contract: NEW_C, side: 'short' }],
      observed: { [RET_C]: '1', [NEW_C]: '0' },
      now: 50,
    });
    store.createPair({
      id: 'rot-taker',
      mode: 'CONVERTING',
      a: legSpec(OLD_C, 'BUY', { reduceOnly: true }),
      b: legSpec(NEW_C, 'SELL'),
      targetQty: '1',
      limitPrice: null,
      pricePolicy: 'best',
      autoPricePolicy: 'best',
      deadlineAt: null,
      makerNotBefore: 0,
      hedgeNotBefore: 0,
      pocRejects: 0,
      hedgeRejectStreak: 0,
      repriceCount: 0,
      entryFloorRepriceCount: 0,
      lastMakerPlacementAt: 0,
      postOnlyRejects: 0,
      bookOutageStartedAt: 0,
      maxClip: null,
      clipBandBp: null,
      repegBehindBp: null,
      repegAutoBp: null,
      repegNotBefore: 0,
      haltKind: null,
      haltReason: null,
      reportJson: null,
      createdAt: 100,
      purpose: 'funding-two-leg',
      leverage: [{ leg: 'B', target: '6', state: 'pending', previous: null, detail: null }],
    });
    store.slices.attachRotation({ dealId: 'rot-taker', fromSliceId: 'src', toSliceId: 'dst', toAction: 'open' });

    const venue = new FakeVenue();
    venue.leverage.set(NEW_C, '2');
    venue.leverage.set(OLD_C, '5');
    venue.refPrices.set(OLD_C, '2500');
    venue.refPrices.set(NEW_C, '2500');
    const clock = new VirtualClock();
    const deps = { store, venue, clock };

    await tickPair(deps, 'rot-taker'); // set leverage on B (NEW_C)
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-taker'); // IOC clip on A (OLD_C reduceOnly)
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-taker'); // IOC hedge on B (NEW_C)
    clock.advance(TUNING.TICK_MS);
    await tickPair(deps, 'rot-taker'); // finish DONE

    expect(venue.leverageCalls).toEqual([{ contract: NEW_C, leverage: '6' }]);
    expect(venue.orders.get(venue.createCalls[0]!)!.reduceOnly).toBe(true);
    expect(venue.orders.get(venue.createCalls[1]!)!.reduceOnly).toBe(false);
    expect(store.getPair('rot-taker')!.mode).toBe('DONE');
    expect(store.slices.get('dst')!.legs.map((l) => [l.leg, l.qty])).toEqual([['long', '1'], ['short', '1']]);
  });
});
