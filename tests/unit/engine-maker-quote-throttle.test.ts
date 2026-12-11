import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideBeforeMakerPrices, project } from '../../src/engine/decide';
import { readEntrySpreadSnapshot } from '../../src/engine/entry-spread-observation';
import { fxStr } from '../../src/engine/fx';
import { tickPair } from '../../src/engine/loop';
import { EngineObservation } from '../../src/engine/observation';
import { TUNING } from '../../src/engine/types';
import { ctx as baseCtx, order, pairRow } from './engine-decide-fixtures';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function readObservationRows(dir: string): Array<Record<string, unknown>> {
  return fs.readdirSync(path.join(dir, 'details')).flatMap(file =>
    fs.readFileSync(path.join(dir, 'details', file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

const worlds: World[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.store.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('touch+repeg maker-leg book read skipping', () => {
  it('skips bestQuote during REPEG_MIN_GAP_MS and repegNotBefore cooldowns, then resumes at eligibility or when no maker rests', async () => {
    const w = mkWorld({ pricePolicy: 'touch', limitPrice: '2500', deadlineInMs: null });
    worlds.push(w);
    w.store.updatePair(w.pairId, { repegBehindBp: 5 });
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');

    // Initial placement requires bestQuote.
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2500');
    const callsAfterPlace = bestSpy.mock.calls.length;
    expect(callsAfterPlace).toBe(1);

    // Market moves behind by >5 bp, but inside REPEG_MIN_GAP_MS (5s): zero bestQuote reads, no pending.
    // w.step() already advanced clock by 1s; step t=2s, 3s, 4s (< 5s).
    w.venue.books.set(A_CONTRACT, { bid: '2502', ask: '2502.2' });
    for (let s = 2; s < TUNING.REPEG_MIN_GAP_MS / 1_000; s++) {
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
      expect(bestSpy).toHaveBeenCalledTimes(callsAfterPlace);
    }

    // At REPEG_MIN_GAP_MS (t=5s), bestQuote resumes immediately and triggers re-peg cancel.
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    expect(bestSpy).toHaveBeenCalledTimes(callsAfterPlace + 1);
    expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();

    // While no maker rests (next placement needed), bestQuote runs immediately.
    await w.step();
    expect(bestSpy).toHaveBeenCalledTimes(callsAfterPlace + 2);
    expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2502');

    // Order-allowance refusal pauses re-peg until repegNotBefore (60s): skip bestQuote while resting in that cooldown.
    const maker2 = w.venue.liveOrder(A_CONTRACT)!;
    const pausedUntil = w.clock.now() + TUNING.REPEG_REFUSED_WAIT_MS;
    w.store.updatePair(w.pairId, { repegNotBefore: pausedUntil });
    w.clock.advance(TUNING.REPEG_MIN_GAP_MS);
    const callsBeforeRefusalCooldown = bestSpy.mock.calls.length;
    w.venue.books.set(A_CONTRACT, { bid: '2504', ask: '2504.2' });
    for (let t = 0; t < 3; t++) {
      w.clock.advance(10_000);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
      expect(bestSpy).toHaveBeenCalledTimes(callsBeforeRefusalCooldown);
    }

    // Advance to repegNotBefore -> resumes bestQuote immediately and cancels for re-peg.
    w.clock.advance(pausedUntil - w.clock.now());
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({
      type: 'cancel',
      order: { clientId: maker2.clientText },
    });
    expect(bestSpy).toHaveBeenCalledTimes(callsBeforeRefusalCooldown + 1);

    // Confirm immediate resume if a maker stops resting mid-cooldown (no open maker order).
    const wNoMaker = mkWorld({ pricePolicy: 'touch', limitPrice: '2500', deadlineInMs: null });
    worlds.push(wNoMaker);
    wNoMaker.store.updatePair(wNoMaker.pairId, { repegBehindBp: 5 });
    wNoMaker.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    const spy2 = vi.spyOn(wNoMaker.venue, 'bestQuote');
    await wNoMaker.step();
    const o1 = wNoMaker.venue.liveOrder(A_CONTRACT)!;
    // Skip while resting inside cooldown.
    wNoMaker.clock.advance(1_000);
    expect(await tickPair(wNoMaker.deps, wNoMaker.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(spy2).toHaveBeenCalledTimes(1);

    // Resting maker ends while STILL inside REPEG_MIN_GAP_MS -> resumes bestQuote immediately to re-place.
    wNoMaker.venue.orders.get(o1.clientText)!.rawStatus = 'CANCELLED';
    wNoMaker.store.updateOrder(wNoMaker.pairId, 'A', 1, {
      state: 'CLOSED',
      closeReason: 'poc-reject',
      cancelRequested: 1,
    });
    wNoMaker.venue.books.set(A_CONTRACT, { bid: '2501', ask: '2501.2' });
    wNoMaker.clock.advance(1_000);
    expect(await tickPair(wNoMaker.deps, wNoMaker.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2501' });
    expect(spy2).toHaveBeenCalledTimes(2);
  });
});

describe('cancelRequested skips bestQuote and retries idempotently', () => {
  it.each([false, true])(
    'skips bestQuote while retrying cancelRequested=1 under cancelsFail (skipUnrelatedMakerWait=%s) for touch+repeg and best, then resumes to place',
    async (skipUnrelatedMakerWait) => {
      for (const policy of ['touch', 'best'] as const) {
        const pair = pairRow({
          pricePolicy: policy,
          repegBehindBp: policy === 'touch' ? 5 : null,
          limitPrice: '2500',
        });
        const pendingCancel = order({ state: 'OPEN', price: '2500', cancelRequested: 1 });
        expect(
          decideBeforeMakerPrices(pair, project(pair, [pendingCancel]), 120_000, {
            ...baseCtx,
            bestA: null,
          }),
        ).toMatchObject({ type: 'cancel', order: pendingCancel });

        const w = mkWorld({ pricePolicy: policy, limitPrice: '2500', deadlineInMs: null });
        worlds.push(w);
        w.deps.skipUnrelatedMakerWait = skipUnrelatedMakerWait;
        if (policy === 'touch') w.store.updatePair(w.pairId, { repegBehindBp: 5 });
        w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
        await w.step();

        w.clock.advance(
          policy === 'touch' ? TUNING.REPEG_MIN_GAP_MS : TUNING.REPRICE_MIN_INTERVAL_MS,
        );
        w.venue.books.set(A_CONTRACT, { bid: '2502', ask: '2502.2' });
        w.venue.cancelsFail = true;
        // Initiates cancel on this tick -> sets cancelRequested = 1, venue leaves order OPEN.
        expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });

        const bestSpy = vi.spyOn(w.venue, 'bestQuote');
        for (let i = 0; i < 3; i++) {
          w.clock.advance(1_000);
          expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
          expect(bestSpy).not.toHaveBeenCalled();
        }

        // Cancel confirms -> order closes with zero bestQuote calls during cancel retry.
        w.venue.cancelsFail = false;
        w.clock.advance(1_000);
        expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
        expect(bestSpy).not.toHaveBeenCalled();

        // Next tick sees no resting maker -> immediately resumes bestQuote and places replacement.
        expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2502' });
        expect(bestSpy).toHaveBeenCalledTimes(1);
      }
    },
  );
});

describe('best resting maker-leg health-check throttling inside REPRICE_MIN_INTERVAL_MS', () => {
  it('throttles resting bestQuote checks to RESTING_BOOK_CHECK_MS with clean observations, then resumes immediately at 60s or when maker stops resting', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maker-quote-throttle-'));
    tempDirs.push(dir);
    const observation = new EngineObservation(dir, () => {});
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.deps.observation = observation;
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');

    try {
      await w.step(); // t=0 places at 2500 (1 call); advances to t=1_000
      expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2500');
      expect(bestSpy).toHaveBeenCalledTimes(1);

      // Market shifts 3 ticks away mid-window while inside 60s REPRICE_MIN_INTERVAL_MS.
      w.venue.books.set(A_CONTRACT, { bid: '2500.3', ask: '2500.5' });
      let restingReads = 0;
      for (let t = 1_000; t < TUNING.REPRICE_MIN_INTERVAL_MS; t += 1_000) {
        const before = bestSpy.mock.calls.length;
        const action = await tickPair(w.deps, w.pairId);
        expect(action).toEqual({ type: 'idle', reason: 'maker resting' });
        restingReads += bestSpy.mock.calls.length - before;
        w.clock.advance(1_000);
      }
      // 1s..59s = 59 resting ticks at 5s cadence -> 12 checks (t=1s, 6s, ..., 56s), far below 59.
      expect(restingReads).toBe(12);

      // At t=60_000 (only 4s after t=56s healthy check), auto-reprice window opens -> resumes immediately.
      const beforeAt60 = bestSpy.mock.calls.length;
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel', reprice: 'best-quote' });
      expect(bestSpy).toHaveBeenCalledTimes(beforeAt60 + 1);
      expect(w.store.getPair(w.pairId)?.repriceCount).toBe(1);

      await observation.flush();
      const decisions = readObservationRows(dir).filter(r => r.stage === 'decision');
      expect(decisions.some(r => r.reasonCode === 'maker-book-pending')).toBe(false);
      expect(decisions.some(r => r.operation === 'maker-price-unavailable')).toBe(false);
      expect(decisions.filter(r => r.operation === 'decide').length).toBe(decisions.length);
    } finally {
      await observation.close();
    }

    // Stops resting mid-window (t=2_000, right after t=1_000 healthy check) -> resumes immediately to place.
    const wStopped = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wStopped);
    wStopped.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    const spy2 = vi.spyOn(wStopped.venue, 'bestQuote');
    await wStopped.step(); // t=0 place; clock -> t=1_000
    const maker = wStopped.venue.liveOrder(A_CONTRACT)!;
    expect(await tickPair(wStopped.deps, wStopped.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(spy2).toHaveBeenCalledTimes(2); // baseline healthy check at t=1_000

    wStopped.venue.orders.get(maker.clientText)!.rawStatus = 'CANCELLED';
    wStopped.store.updateOrder(wStopped.pairId, 'A', 1, {
      state: 'CLOSED',
      closeReason: 'poc-reject',
      cancelRequested: 1,
    });
    wStopped.venue.books.set(A_CONTRACT, { bid: '2500.4', ask: '2500.6' });
    wStopped.clock.advance(1_000); // t=2_000 (inside 5s health-check window)
    expect(await tickPair(wStopped.deps, wStopped.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.4' });
    expect(spy2).toHaveBeenCalledTimes(3);
  });

  it('preserves entrySpreadSnapshot on healthy throttled ticks, records B failures, and cancels immediately on floor breach', async () => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');

    await w.step(); // places maker at 2500; t=1_000
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' }); // t=1_000 baseline health check
    const baselineSnap = readEntrySpreadSnapshot(w.store, w.store.getPair(w.pairId)!);
    expect(baselineSnap?.spreadBp).not.toBeNull();
    const callsAtBaseline = bestSpy.mock.calls.length;

    // Throttled tick at t=2_000: skipped bestQuote preserves prior valid EntrySpreadSnapshot.
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(bestSpy).toHaveBeenCalledTimes(callsAtBaseline);
    expect(readEntrySpreadSnapshot(w.store, w.store.getPair(w.pairId)!)?.spreadBp).toBe(baselineSnap?.spreadBp);

    // Adverse B move on a throttled tick still cancels resting maker immediately without calling bestQuote.
    w.venue.books.set(B_CONTRACT, { bid: '2499', ask: '2500' });
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(bestSpy).toHaveBeenCalledTimes(callsAtBaseline);

    // Hedge book failure on a throttled tick still records quoteFailure cleanly.
    const wFailB = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wFailB);
    wFailB.store.updatePair(wFailB.pairId, { entryFloorBp: '0' });
    wFailB.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    wFailB.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    await wFailB.step();
    await tickPair(wFailB.deps, wFailB.pairId); // t=1_000 baseline
    wFailB.venue.books.delete(B_CONTRACT);
    Object.assign(wFailB.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
    wFailB.clock.advance(1_000);
    expect(await tickPair(wFailB.deps, wFailB.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(readEntrySpreadSnapshot(wFailB.store, wFailB.store.getPair(wFailB.pairId)!)).toMatchObject({
      spreadBp: null,
      quoteFailure: { category: 'http', stage: 'book', httpStatus: 429 },
    });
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
