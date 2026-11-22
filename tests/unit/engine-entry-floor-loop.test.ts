import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fxStr } from '../../src/engine/fx';
import { readEntrySpreadSnapshot } from '../../src/engine/entry-spread-observation';
import { mkWorld, A_CONTRACT, B_CONTRACT } from './engine-sim';

function readObservationRows(dir: string): Array<Record<string, unknown>> {
  return fs.readdirSync(path.join(dir, 'details')).flatMap(file =>
    fs.readFileSync(path.join(dir, 'details', file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

describe('entry floor engine lifecycle', () => {
  it.each([undefined, false])('hedges a partial fill without waiting for stalled entry depth with optimization %s', async (skipUnrelatedMakerWait) => {
    const w = mkWorld();
    let release!: (quote: string | null) => void;
    let pending: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      w.deps.skipUnrelatedMakerWait = skipUnrelatedMakerWait;
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
      const stalled = new Promise<string | null>(resolve => { release = resolve; });
      const quote = vi.spyOn(w.venue, 'takerQuote').mockReturnValue(stalled);
      pending = w.step();
      const completed = await Promise.race([
        pending.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 100); }),
      ]);
      expect(completed).toBe(true);
      expect(quote).not.toHaveBeenCalled();
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
    } finally {
      if (timer) clearTimeout(timer);
      release?.(null);
      await pending;
      w.store.close();
    }
  });
  it('writes the floor check\'s hedge quote and both compared spreads on the decision observation', async () => {
    const { EngineObservation } = await import('../../src/engine/observation');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-floor-observations-'));
    const observation = new EngineObservation(dir, () => {});
    const w = mkWorld({ pricePolicy: 'best' });
    try {
      w.deps.observation = observation;
      w.store.updatePair(w.pairId, { entryFloorBp: '-100' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step(); // BUY Maker placed at the best bid, 2499.9 in A's step.
      // Best bid moves one tick: the intent price moves with it while the
      // resting quote stays — one tick is under REPRICE_LAG_TICKS.
      w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.01' });
      await w.step();
      await observation.flush();
      const decisions = readObservationRows(dir).filter(row => row.stage === 'decision');
      const placed = decisions.find(row => row.action === 'place');
      // BUY 2499.9 vs hedge bid 2501: no resting order existed, so the two match.
      expect(placed).toMatchObject({ entryQuoteB: '2501', entrySpreadBp: '4.398240703718512595' });
      expect(placed).not.toHaveProperty('restingSpreadBp');
      expect(decisions.find(row => row.action === 'idle')).toMatchObject({
        entryQuoteB: '2501', entrySpreadBp: '3.998400639744102359', restingSpreadBp: '4.398240703718512595', // intent 2500, resting 2499.9
      });
    } finally {
      await observation.close();
      w.store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('persists the floor and pauses before sending a maker', async () => {
    const w = mkWorld();
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      expect(w.store.getPair(w.pairId)?.entryFloorBp).toBe('0');
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)?.qty.toString()).toBeDefined();
    } finally { w.store.close(); }
  });
  it('hedges partial fills regardless of floor and quotes/replaces only the unfilled remainder', async () => {
    const w = mkWorld();
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      w.venue.fill(maker.clientText, '0.05');
      w.venue.books.set(B_CONTRACT, { bid: '2499', ask: '2500' });
      await w.step();
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
      expect(w.venue.takerQuoteCalls.at(-1)?.qty).toBe('0.102');
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
      w.clock.advance(60_000);
      await w.step();
      expect(fxStr(w.venue.liveOrder(A_CONTRACT)!.qty)).toBe('0.102');
    } finally { w.store.close(); }
  });
  it('charges a protective cancel to its own budget and never to best-quote chasing', async () => {
    const w = mkWorld({ pricePolicy: 'best' });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
      w.venue.books.delete(B_CONTRACT);
      await w.step();
      expect(w.store.getPair(w.pairId)).toMatchObject({ entryFloorRepriceCount: 1, repriceCount: 0 });
      await w.step(); // confirming the same cancel cannot charge it again
      expect(w.store.getPair(w.pairId)).toMatchObject({ entryFloorRepriceCount: 1, repriceCount: 0 });
    } finally { w.store.close(); }
  });

  it('keeps the hedge book failure beside an UNKNOWN spread', async () => {
    const w = mkWorld();
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      w.venue.books.delete(B_CONTRACT);
      Object.assign(w.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
      await w.step();
      expect(readEntrySpreadSnapshot(w.store, w.store.getPair(w.pairId)!)).toMatchObject({
        spreadBp: null,
        pauseReason: null,
        quoteFailure: { category: 'http', stage: 'book', httpStatus: 429 },
      });
    } finally { w.store.close(); }
  });

  it('keeps the maker wall-clock deadline running while paused', async () => {
    const w = mkWorld({ deadlineInMs: 1000 });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      await w.step(2);
      expect(w.store.getPair(w.pairId)?.mode).toBe('CONVERTING');
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
    } finally { w.store.close(); }
  });
  it('makes no quantity-depth requests for legacy unprotected pairs', async () => {
    const w = mkWorld();
    try {
      await w.step(2);
      expect(w.venue.takerQuoteCalls).toEqual([]);
    } finally { w.store.close(); }
  });
  it('requests depth for the lot-rounded maker size rather than the raw target residual', async () => {
    const w = mkWorld({ a: { lot: '0.1' } });
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      await w.step();
      expect(w.venue.takerQuoteCalls[0].qty).toBe('0.1');
      expect(fxStr(w.venue.liveOrder(A_CONTRACT)!.qty)).toBe('0.1');
    } finally { w.store.close(); }
  });
});
