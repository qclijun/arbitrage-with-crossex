import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fxStr } from '../../src/engine/fx';
import { tickPair } from '../../src/engine/loop';
import { EngineObservation } from '../../src/engine/observation';
import { mkWorld, A_CONTRACT, B_CONTRACT } from './engine-sim';

function settled<T>(p: Promise<T>, ms = 100): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); })])
    .finally(() => clearTimeout(timer));
}

function world() {
  const w = mkWorld();
  w.deps.backgroundEntryQuote = true;
  w.store.updatePair(w.pairId, { entryFloorBp: '0' });
  w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
  let release!: (quote: string | null) => void;
  const stall = () => vi.spyOn(w.venue, 'takerQuote').mockReturnValue(new Promise(resolve => { release = resolve; }));
  return { w, stall, release: (q: string | null) => release(q) };
}

describe('background entry quote', () => {
  it('decides from a valid cached hedge quote without waiting for a 300 ms book read', async () => {
    const { w, stall, release } = world();
    let tick: Promise<unknown> | undefined;
    try {
      await tickPair(w.deps, w.pairId); // first read is synchronous; maker placed
      expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
      w.clock.advance(600);
      const quote = stall();
      tick = tickPair(w.deps, w.pairId);
      expect(await settled(tick)).toBe(true);
      expect(quote).toHaveBeenCalledTimes(1); // the refresh started in the background
      expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
    } finally {
      release(null);
      await tick;
      w.store.close();
    }
  });

  it('falls back to a synchronous read once the cached quote is 1 s old, and a missing book still cancels', async () => {
    const { w, stall, release } = world();
    try {
      await tickPair(w.deps, w.pairId);
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      w.clock.advance(1000);
      const quote = stall();
      const tick = tickPair(w.deps, w.pairId);
      expect(await settled(tick)).toBe(false);
      release(null);
      expect(await tick).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText } });
      expect(quote).toHaveBeenCalledTimes(1);
    } finally { w.store.close(); }
  });

  it('keeps a fresh last-good quote through a failed refresh, but fails closed once it is stale', async () => {
    const { w, stall, release } = world();
    try {
      await tickPair(w.deps, w.pairId);
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      w.clock.advance(600);
      const quote = stall();
      await tickPair(w.deps, w.pairId); // starts a background refresh
      release(null);
      await Promise.resolve();
      await Promise.resolve();
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'maker resting' });
      expect(w.venue.liveOrder(A_CONTRACT)?.clientText).toBe(maker.clientText);
      expect(quote).toHaveBeenCalledTimes(1); // failure disarms the 500 ms background chain
      w.clock.advance(400);
      const readsBeforeRetry = quote.mock.calls.length;
      const retry = stall();
      const tick = tickPair(w.deps, w.pairId);
      expect(await settled(tick)).toBe(false);
      release(null);
      expect(await tick).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText } });
      expect(retry).toHaveBeenCalledTimes(readsBeforeRetry + 1);
    } finally { w.store.close(); }
  });

  it('clears an already-pending timer when a tick-triggered refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { w, stall, release } = world();
    try {
      await tickPair(w.deps, w.pairId); // leaves a 500 ms refresh timer pending
      w.clock.advance(1000); // expire the quote without advancing that timer
      const quote = stall();
      const tick = tickPair(w.deps, w.pairId); // overlaps the old timer with a synchronous read
      release(null);
      await tick;
      expect(quote).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(quote).toHaveBeenCalledTimes(1); // the failed read disarmed the old timer too
    } finally {
      vi.useRealTimers();
      w.store.close();
    }
  });

  it('stops refreshing once the deal leaves OPENING', async () => {
    const { w, stall, release } = world();
    try {
      await tickPair(w.deps, w.pairId);
      w.clock.advance(600);
      const quote = stall();
      await tickPair(w.deps, w.pairId); // refresh in flight
      w.store.updatePair(w.pairId, { mode: 'STOPPING' });
      release('2502');
      for (let i = 0; i < 3; i++) { await tickPair(w.deps, w.pairId); w.clock.advance(600); }
      expect(quote).toHaveBeenCalledTimes(1);
    } finally { w.store.close(); }
  });

  it('records the age of the quote the floor decided from', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-quote-age-'));
    const observation = new EngineObservation(dir, () => {});
    const { w } = world();
    try {
      w.deps.observation = observation;
      await tickPair(w.deps, w.pairId);
      w.clock.advance(400);
      await tickPair(w.deps, w.pairId);
      await observation.flush();
      const rows = fs.readdirSync(path.join(dir, 'details')).flatMap(f =>
        fs.readFileSync(path.join(dir, 'details', f), 'utf8').trim().split('\n').map(l => JSON.parse(l)));
      expect(rows.filter(r => r.stage === 'decision').map(r => r.entryQuoteAgeMs)).toEqual([0, 400]);
    } finally {
      await observation.close();
      w.store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hedges a fill before any entry quote and only the filled part', async () => {
    const { w, stall, release } = world();
    try {
      await tickPair(w.deps, w.pairId);
      w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
      w.clock.advance(1000);
      const quote = stall();
      expect(await settled(tickPair(w.deps, w.pairId))).toBe(true);
      expect(quote).not.toHaveBeenCalled();
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
    } finally {
      release(null);
      w.store.close();
    }
  });

  it('keeps the maker deadline running while paused', async () => {
    const w = mkWorld({ deadlineInMs: 1000 });
    try {
      w.deps.backgroundEntryQuote = true;
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      await w.step(2);
      expect(w.store.getPair(w.pairId)?.mode).toBe('CONVERTING');
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
    } finally { w.store.close(); }
  });

  it('re-reads on a 500 ms timer only while ticks keep reading the quote', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { w } = world();
    try {
      await tickPair(w.deps, w.pairId);
      const calls = w.venue.takerQuoteCalls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(w.venue.takerQuoteCalls.length).toBe(calls + 1); // the first tick read the quote
      await vi.advanceTimersByTimeAsync(2000);
      expect(w.venue.takerQuoteCalls.length).toBe(calls + 1); // no tick read the refreshed one
    } finally {
      vi.useRealTimers();
      w.store.close();
    }
  });
});
