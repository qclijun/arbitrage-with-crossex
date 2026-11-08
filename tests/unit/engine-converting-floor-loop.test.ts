import { describe, expect, it } from 'vitest';
import { commands, tickPair } from '../../src/engine/loop';
import { depthQuote } from '../../src/engine/depth-quote';
import { fxStr } from '../../src/engine/fx';
import { mkWorld, A_CONTRACT, B_CONTRACT } from './engine-sim';

describe('CONVERTING entry floor lifecycle', () => {
  it.each(['timeout', 'convert-now', 'post-only-budget'] as const)('%s waits without timeout and resumes through the same conversion guard', async (entry) => {
    const w = mkWorld({ deadlineInMs: entry === 'timeout' ? 0 : null, pricePolicy: entry === 'post-only-budget' ? 'best' : 'fixed' });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0', ...(entry === 'post-only-budget' ? { postOnlyRejects: 20 } : {}) });
      if (entry === 'convert-now') commands.convertNow(w.store, w.pairId);
      else expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'setMode', mode: 'CONVERTING' });
      const paused = { type: 'idle', reason: '入场价差超出下限，暂停转 taker' };
      expect(await tickPair(w.deps, w.pairId)).toEqual(paused);
      w.clock.advance(86_400_000);
      expect(await tickPair(w.deps, w.pairId)).toEqual(paused);
      expect(w.store.getPair(w.pairId)?.mode).toBe('CONVERTING');
      expect(w.venue.createCalls).toEqual([]);
      expect(w.store.listAlerts()).toEqual([]);
      w.venue.books.set(A_CONTRACT, { bid: '2499', ask: '2500' });
      w.venue.books.set(B_CONTRACT, { bid: '2500', ask: '2501' });
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', qty: '0.152' });
    } finally { w.store.close(); }
  });

  it.each([A_CONTRACT, B_CONTRACT])('fails closed for an unavailable %s depth quote', async (missing) => {
    const w = mkWorld({ mode: 'CONVERTING' });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '-100' });
      w.venue.books.delete(missing);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: '入场价差超出下限，暂停转 taker' });
      expect(w.venue.createCalls).toEqual([]);
    } finally { w.store.close(); }
  });

  it.each([A_CONTRACT, B_CONTRACT])('does not extrapolate an insufficient %s book for the clip', async (shallow) => {
    const w = mkWorld({ mode: 'CONVERTING', maxClip: '0.1' });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.takerQuote = async (contract, side, qty) => depthQuote({
        bids: [[contract === A_CONTRACT ? 2499 : 2501, contract === shallow && side === 'SELL' ? 0.05 : 1]],
        asks: [[contract === A_CONTRACT ? 2500 : 2502, contract === shallow && side === 'BUY' ? 0.05 : 1]],
        ts: 0,
      }, side, qty);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: '入场价差超出下限，暂停转 taker' });
      expect(w.venue.createCalls).toEqual([]);
    } finally { w.store.close(); }
  });

  it('keeps legacy conversion free of entry-depth reads', async () => {
    const w = mkWorld({ mode: 'CONVERTING' });
    try {
      w.venue.takerQuote = async () => { throw new Error('unprotected conversion does not read depth'); };
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', qty: '0.152' });
    } finally { w.store.close(); }
  });

  it.each(['1000', 'unavailable'])('does not request a zero or unsafe clip (%s min-notional)', async (constraint) => {
    const w = mkWorld({ mode: 'CONVERTING', maxClip: '0.1', a: { minNotional: constraint === '1000' ? '1000' : '200' } });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      if (constraint === 'unavailable') w.venue.refPrices.delete(A_CONTRACT);
      await w.step();
      expect(w.venue.takerQuoteCalls).toEqual([]);
      expect(w.venue.createCalls).toEqual([]);
    } finally { w.store.close(); }
  });
  it('hedges an A fill before any entry-depth read even if quotes are unavailable', async () => {
    const w = mkWorld();
    try {
      await w.step();
      w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      commands.convertNow(w.store, w.pairId);
      w.venue.takerQuote = async () => { throw new Error('entry depth must not delay the hedge'); };
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum)))
        .toEqual(['0.05']);
    } finally { w.store.close(); }
  });
  it('quotes both books at the exact capped, lot-rounded and notional-checked clip quantity', async () => {
    const w = mkWorld({ mode: 'CONVERTING', maxClip: '0.149', a: { lot: '0.1', minNotional: '200' } });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(A_CONTRACT, { bid: '2499', ask: '2500' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      expect(w.venue.takerQuoteCalls).toEqual([
        { contract: A_CONTRACT, side: 'BUY', qty: '0.1' },
        { contract: B_CONTRACT, side: 'SELL', qty: '0.1' },
      ]);
      expect([...w.venue.orders.values()].map(o => fxStr(o.qty))).toEqual(['0.1']);
    } finally { w.store.close(); }
  });
});
