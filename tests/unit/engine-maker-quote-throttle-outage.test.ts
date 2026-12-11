import { afterEach, describe, expect, it, vi } from 'vitest';
import { fxStr } from '../../src/engine/fx';
import { tickPair } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.store.close();
});

describe('throttled resting maker book outage escalation and recovery', () => {
  it('escalates immediately to 1s cadence inside <60s when a throttled check fails and returns to 5s on recovery', async () => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');
    await w.step(); // t=0 place; clock -> t=1_000
    await tickPair(w.deps, w.pairId); // t=1_000 baseline

    w.venue.bookReadsFail = true;
    w.clock.advance(TUNING.RESTING_BOOK_CHECK_MS); // t=6_000 (inside <60s)
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'book unavailable — quoting paused (0s)' });
    const callsOnOutage = bestSpy.mock.calls.length;
    for (let s = 1; s <= 3; s++) {
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: `book unavailable — quoting paused (${s}s)` });
      expect(bestSpy).toHaveBeenCalledTimes(callsOnOutage + s);
    }

    w.venue.bookReadsFail = false;
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(0);
    const recoveredCalls = bestSpy.mock.calls.length;
    for (let s = 1; s <= 4; s++) {
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
      expect(bestSpy).toHaveBeenCalledTimes(recoveredCalls);
    }
  });

  it('throttles exhausted-quota best resting checks past 60s and handles outage escalation, recovery, and 30s cancel', async () => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    await w.step(); // t=0 place; clock -> t=1_000
    w.store.updatePair(w.pairId, { repriceCount: TUNING.MAX_REPRICE_CYCLES });
    w.venue.books.set(A_CONTRACT, { bid: '2500.5', ask: '2500.7' });
    w.clock.advance(TUNING.REPRICE_MIN_INTERVAL_MS); // t=61_000 (past 60s, quota exhausted)

    const bestSpy = vi.spyOn(w.venue, 'bestQuote');
    let restingReads = 0;
    for (let i = 0; i < 60; i++) {
      const before = bestSpy.mock.calls.length;
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
      restingReads += bestSpy.mock.calls.length - before;
      w.clock.advance(1_000);
    }
    // 61s..120s -> 12 checks at t=61s, 66s, ..., 116s (last healthy check at 116s, loop now at 121s).
    expect(restingReads).toBe(12);
    expect(w.store.getPair(w.pairId)?.repriceCount).toBe(TUNING.MAX_REPRICE_CYCLES);

    // Failure hits on scheduled 5s check (t=121s) -> immediately escalates to 1s cadence.
    w.venue.bookReadsFail = true;
    const outageStart = w.clock.now();
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'book unavailable — quoting paused (0s)' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(outageStart);
    const escalationsBefore = bestSpy.mock.calls.length;
    for (let s = 1; s <= 3; s++) {
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: `book unavailable — quoting paused (${s}s)` });
      expect(bestSpy).toHaveBeenCalledTimes(escalationsBefore + s);
    }

    // Recovery before 30s clears outage and returns immediately to 5s cadence.
    w.venue.bookReadsFail = false;
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(0);
    const recoveredCalls = bestSpy.mock.calls.length;
    for (let s = 1; s <= 4; s++) {
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
      expect(bestSpy).toHaveBeenCalledTimes(recoveredCalls);
    }
    w.clock.advance(1_000);
    await tickPair(w.deps, w.pairId);
    expect(bestSpy).toHaveBeenCalledTimes(recoveredCalls + 1);

    // Outage reaching 30s cancels without quota, and cancelsFail retry preserves bookOutageStartedAt with 0 bestQuote calls.
    w.venue.bookReadsFail = true;
    w.clock.advance(TUNING.RESTING_BOOK_CHECK_MS);
    const outage2 = w.clock.now();
    await tickPair(w.deps, w.pairId);
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(outage2);

    w.venue.cancelsFail = true;
    w.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    const callsAtCancel = bestSpy.mock.calls.length;
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    expect(bestSpy).toHaveBeenCalledTimes(callsAtCancel);
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(outage2);
    expect(w.store.getPair(w.pairId)?.repriceCount).toBe(TUNING.MAX_REPRICE_CYCLES);
  });

  it('keeps hanging throttled health check single-flight while continuing order polls/hedging and cancels at 30s', async () => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    await w.step(); // t=0 place; clock -> t=1_000
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    await tickPair(w.deps, w.pairId); // t=1_000 baseline healthy check

    const hanging = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValue(hanging.promise);
    try {
      w.clock.advance(TUNING.RESTING_BOOK_CHECK_MS); // t=6_000 -> starts throttled health check
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'waiting for maker book' });
      expect(bestSpy).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 3; i++) {
        w.clock.advance(1_000);
        expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'waiting for maker book' });
        expect(bestSpy).toHaveBeenCalledTimes(1); // never starts duplicate read while hanging
      }

      // Partial fill hedges immediately without duplicate bestQuote or waiting on stalled book.
      w.venue.fill(maker.clientText, '0.05');
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
      expect(bestSpy).toHaveBeenCalledTimes(1);

      // Crossing 30s from hanging health check start triggers cancel cleanly.
      w.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({
        type: 'cancel',
        order: { clientId: maker.clientText },
      });
    } finally {
      hanging.resolve(null);
    }
  });
});
