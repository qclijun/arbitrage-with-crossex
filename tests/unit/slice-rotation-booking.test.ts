import { describe, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import { reconcileContract } from '../../src/engine/slice-reconcile';
import { deal, LONG_C, order, SHORT_C, twoLegSlice } from '../helpers/slice-fixture';

const NEW_SHORT_C = 'BYBIT_FUTURE_ETH_USDT';

const legsOf = (store: Store, id: string) =>
  Object.fromEntries(store.slices.get(id)!.legs.map((l) => [l.leg, l.qty]));

function openInto(store: Store, sliceId: string, dealId: string, qty: string): void {
  deal(store, dealId, { contract: LONG_C, side: 'BUY' }, { contract: SHORT_C, side: 'SELL' }, qty);
  store.slices.attach(dealId, sliceId, 'open');
  order(store, dealId, 'A', qty, qty);
  order(store, dealId, 'B', qty, qty);
  store.slices.bookFills(dealId, 20);
  store.updatePair(dealId, { mode: 'DONE' });
}

function createTargetSlice(store: Store, id: string, observed: Record<string, string> = {}): void {
  store.slices.create({
    id,
    kind: 'funding-two-leg',
    source: { rotateTo: id },
    legs: [
      { leg: 'long', contract: LONG_C, side: 'long' },
      { leg: 'short', contract: NEW_SHORT_C, side: 'short' },
    ],
    observed: { [LONG_C]: '1', [NEW_SHORT_C]: '0', ...observed },
    now: 50,
  });
}

describe('single-leg rotation booking & retained-leg migration', () => {
  it('migrates retained leg by min(oldFilled, newFilled) incrementally across ticks and keeps retained total conserved', () => {
    const store = new Store(':memory:');
    twoLegSlice(store, 'src');
    openInto(store, 'src', 'open-src', '1');
    createTargetSlice(store, 'dst');

    // Old short (SHORT_C) closes with reduceOnly=true as leg A; new short (NEW_SHORT_C) opens as leg B.
    deal(store, 'rot-1', { contract: SHORT_C, side: 'BUY', reduceOnly: true }, { contract: NEW_SHORT_C, side: 'SELL' }, '1');
    store.slices.attachRotation({ dealId: 'rot-1', fromSliceId: 'src', toSliceId: 'dst', toAction: 'open' });

    // In-flight: retained leg LONG_C and old leg SHORT_C both reserve targetQty = 1.
    expect(store.slices.reducible('src')).toEqual({
      long: { qty: '1', reserved: '1', reducible: '0' },
      short: { qty: '1', reserved: '1', reducible: '0' },
    });
    expect(store.slices.contractState(LONG_C).inFlight).toBe(true);
    expect(reconcileContract(store.slices.contractState(LONG_C), '1').status).toBe('in-flight');

    // Tick 1: old fills 0.4, new fills 0 -> paired = 0, retained stays on src
    const seqA = order(store, 'rot-1', 'A', '1', '0.4', 'OPEN');
    store.slices.bookFills('rot-1', 101);
    expect(legsOf(store, 'src')).toEqual({ long: '1', short: '0.6' });
    expect(legsOf(store, 'dst')).toEqual({ long: '0', short: '0' });

    // Tick 2: new fills 0.3 -> paired = 0.3, retained moves 0.3
    const seqB = order(store, 'rot-1', 'B', '0.4', '0.3', 'OPEN');
    store.slices.bookFills('rot-1', 102);
    expect(legsOf(store, 'src')).toEqual({ long: '0.7', short: '0.6' });
    expect(legsOf(store, 'dst')).toEqual({ long: '0.3', short: '0.3' });
    expect(store.slices.reducible('src')).toEqual({
      long: { qty: '0.7', reserved: '0.7', reducible: '0' },
      short: { qty: '0.6', reserved: '0.6', reducible: '0' },
    });

    // Tick 3: both finish to 1.0
    order(store, 'rot-1', 'A', '0.6', '0.6', 'CLOSED');
    order(store, 'rot-1', 'B', '0.7', '0.7', 'CLOSED');
    store.slices.bookFills('rot-1', 103);
    store.slices.bookFills('rot-1', 104); // idempotent replay
    store.updatePair('rot-1', { mode: 'DONE' });

    expect(legsOf(store, 'src')).toEqual({ long: '0', short: '0' });
    expect(legsOf(store, 'dst')).toEqual({ long: '1', short: '1' });

    // Retained leg movements have kind = 'rotate', contract_book is untouched and reconciled!
    const srcRotate = store.slices.movements('src').filter((m) => m.kind === 'rotate');
    const dstRotate = store.slices.movements('dst').filter((m) => m.kind === 'rotate');
    expect(srcRotate.map((m) => [m.contract, m.delta])).toEqual([
      [LONG_C, '-0.3'],
      [LONG_C, '-0.7'],
    ]);
    expect(dstRotate.map((m) => [m.contract, m.delta])).toEqual([
      [LONG_C, '0.3'],
      [LONG_C, '0.7'],
    ]);
    expect(reconcileContract(store.slices.contractState(LONG_C), '1')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(SHORT_C), '0')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(NEW_SHORT_C), '-1')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(seqA).toBe(1);
    expect(seqB).toBe(1);
  });

  it('keeps early-stop partial fill tail honestly on the over-filled changed leg without drifting retained attribution', () => {
    const store = new Store(':memory:');
    twoLegSlice(store, 'src');
    openInto(store, 'src', 'open-src', '1');
    createTargetSlice(store, 'dst');

    // New leg is Maker (leg A), old leg is Hedge (leg B)
    deal(store, 'rot-tail', { contract: NEW_SHORT_C, side: 'SELL' }, { contract: SHORT_C, side: 'BUY', reduceOnly: true }, '1');
    store.slices.attachRotation({ dealId: 'rot-tail', fromSliceId: 'src', toSliceId: 'dst', toAction: 'open' });
    order(store, 'rot-tail', 'A', '1', '0.6', 'CLOSED'); // new filled 0.6
    order(store, 'rot-tail', 'B', '0.6', '0.4', 'CLOSED'); // old hedged only 0.4 before stop
    store.updatePair('rot-tail', { mode: 'DONE' });
    store.slices.bookPending(200);

    expect(legsOf(store, 'src')).toEqual({ long: '0.6', short: '0.6' }); // 0.4 paired moved, 0.6 remains
    expect(legsOf(store, 'dst')).toEqual({ long: '0.4', short: '0.6' }); // tail 0.2 stays on new leg honestly
    // Total retained qty = 0.6 + 0.4 = 1.0, reconciled cleanly!
    expect(reconcileContract(store.slices.contractState(LONG_C), '1')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(SHORT_C), '-0.6')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(NEW_SHORT_C), '-0.6')).toMatchObject({ status: 'reconciled', unattributed: '0' });
  });

  it('supports adding rotated size into an existing reconciled target slice', () => {
    const store = new Store(':memory:');
    twoLegSlice(store, 'src');
    openInto(store, 'src', 'open-src', '1');
    store.slices.create({
      id: 'dst',
      kind: 'funding-two-leg',
      source: { existing: true },
      legs: [{ leg: 'long', contract: LONG_C, side: 'long' }, { leg: 'short', contract: NEW_SHORT_C, side: 'short' }],
      observed: { [LONG_C]: '1', [NEW_SHORT_C]: '0' },
      now: 30,
    });
    deal(store, 'open-dst', { contract: LONG_C, side: 'BUY' }, { contract: NEW_SHORT_C, side: 'SELL' }, '2');
    store.slices.attach('open-dst', 'dst', 'open');
    order(store, 'open-dst', 'A', '2', '2');
    order(store, 'open-dst', 'B', '2', '2');
    store.slices.bookFills('open-dst', 35);
    store.updatePair('open-dst', { mode: 'DONE' });

    // Now rotate 0.5 from src into existing dst (add)
    deal(store, 'rot-add', { contract: SHORT_C, side: 'BUY', reduceOnly: true }, { contract: NEW_SHORT_C, side: 'SELL' }, '0.5');
    store.slices.attachRotation({ dealId: 'rot-add', fromSliceId: 'src', toSliceId: 'dst', toAction: 'add' });
    order(store, 'rot-add', 'A', '0.5', '0.5');
    order(store, 'rot-add', 'B', '0.5', '0.5');
    store.slices.bookFills('rot-add', 120);
    store.updatePair('rot-add', { mode: 'DONE' });

    expect(legsOf(store, 'src')).toEqual({ long: '0.5', short: '0.5' });
    expect(legsOf(store, 'dst')).toEqual({ long: '2.5', short: '2.5' });
    expect(reconcileContract(store.slices.contractState(LONG_C), '3')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(SHORT_C), '-0.5')).toMatchObject({ status: 'reconciled', unattributed: '0' });
    expect(reconcileContract(store.slices.contractState(NEW_SHORT_C), '-2.5')).toMatchObject({ status: 'reconciled', unattributed: '0' });
  });

  it('refuses attachRotation when source or target slice already has an active deal', () => {
    const store = new Store(':memory:');
    twoLegSlice(store, 'src');
    openInto(store, 'src', 'open-src', '1');
    createTargetSlice(store, 'dst');
    deal(store, 'active-reduce', { contract: LONG_C, side: 'SELL', reduceOnly: true }, { contract: SHORT_C, side: 'BUY', reduceOnly: true }, '0.2');
    store.slices.attach('active-reduce', 'src', 'reduce');
    deal(store, 'rot-blocked', { contract: SHORT_C, side: 'BUY', reduceOnly: true }, { contract: NEW_SHORT_C, side: 'SELL' }, '0.5');
    expect(() => store.slices.attachRotation({ dealId: 'rot-blocked', fromSliceId: 'src', toSliceId: 'dst', toAction: 'open' })).toThrow(/active deal/);
  });
});
