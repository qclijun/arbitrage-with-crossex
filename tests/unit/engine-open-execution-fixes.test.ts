import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEDGE_BOOK_RETRY_REASON, WAITING_CANCEL_SETTLE_REASON } from '../../src/engine/decide-context';
import { fxStr } from '../../src/engine/fx';
import { startLoop, tickPair } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

const worlds: World[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const w of worlds.splice(0)) w.store.close();
});

function restingFloorWorld(policy: 'best' | 'fixed' = 'best'): World {
  const w = mkWorld({ pricePolicy: policy, a: { tick: '0.1' }, deadlineInMs: null });
  worlds.push(w);
  w.deps.skipUnrelatedMakerWait = true;
  w.store.updatePair(w.pairId, { entryFloorBp: '0' });
  w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
  w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
  return w;
}

describe('fix 1: opening hedge book throttling and transient outage grace', () => {
  it('throttles resting hedge reads to RESTING_HEDGE_BOOK_CHECK_MS and bypasses immediately on partial fills', async () => {
    const w = restingFloorWorld();
    await w.step(); // t=0 places maker; clock -> t=1_000
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    const takerSpy = vi.spyOn(w.venue, 'takerQuote');

    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' }); // t=1_000 baseline
    expect(takerSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 2; i++) {
      w.clock.advance(1_000); // t=2_000, t=3_000 (< 2_500ms)
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    }
    expect(takerSpy).toHaveBeenCalledTimes(1);

    w.clock.advance(500); // t=3_500 (>= 2_500ms)
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(takerSpy).toHaveBeenCalledTimes(2);

    // Partial fill shrinks remaining qty -> immediately re-checks depth inside the throttle window.
    w.venue.fill(maker.clientText, '0.05');
    w.clock.advance(500); // t=4_000
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    w.clock.advance(200); // t=4_200
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(takerSpy).toHaveBeenCalledTimes(3);
    expect(takerSpy.mock.calls.at(-1)?.[2]).toBe('0.102');
  });

  it('grants transient grace on 1-2 429s/5xx/timeouts, keeps hedging fills, and recovers with 0 false cancels', async () => {
    const w = restingFloorWorld();
    await w.step(); // t=0 place; t=1_000
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    await tickPair(w.deps, w.pairId); // t=1_000 baseline

    w.venue.books.delete(B_CONTRACT);
    Object.assign(w.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
    w.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS); // t=3_500 -> fail #1
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });

    w.clock.advance(200); // t=3_700 in 500ms retry backoff -> still retries without canceling
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });

    w.clock.advance(300); // t=4_000 -> fail #2 (503)
    Object.assign(w.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 503 }) });
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });

    // Fill during transient grace still hedges immediately.
    w.venue.fill(maker.clientText, '0.05');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);

    // Recovery before 3rd fail / 5s cap leaves maker intact and entryFloorRepriceCount=0.
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    w.clock.advance(TUNING.HEDGE_BOOK_RETRY_BACKOFF_MS);
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(w.venue.liveOrder(A_CONTRACT)?.clientText).toBe(maker.clientText);
    expect(w.store.getPair(w.pairId)?.entryFloorRepriceCount).toBe(0);
  });

  it('cancels on 3rd transient failure or 5s hard cap (including hanging async read)', async () => {
    const wCount = restingFloorWorld();
    await wCount.step();
    await tickPair(wCount.deps, wCount.pairId);
    wCount.venue.books.delete(B_CONTRACT);
    Object.assign(wCount.venue, { entryQuoteFailure: () => ({ category: 'timeout', stage: 'book', httpStatus: null }) });
    wCount.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
    expect(await tickPair(wCount.deps, wCount.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });
    wCount.clock.advance(TUNING.HEDGE_BOOK_RETRY_BACKOFF_MS);
    expect(await tickPair(wCount.deps, wCount.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });
    wCount.clock.advance(TUNING.HEDGE_BOOK_RETRY_BACKOFF_MS);
    expect(await tickPair(wCount.deps, wCount.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(wCount.store.getPair(wCount.pairId)?.entryFloorRepriceCount).toBe(1);

    // Hanging in-flight retry must still honor HEDGE_BOOK_OUTAGE_CANCEL_MS.
    const wCap = restingFloorWorld();
    await wCap.step();
    await tickPair(wCap.deps, wCap.pairId);
    wCap.venue.books.delete(B_CONTRACT);
    Object.assign(wCap.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
    wCap.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
    expect(await tickPair(wCap.deps, wCap.pairId)).toEqual({ type: 'idle', reason: HEDGE_BOOK_RETRY_REASON });

    let release!: (q: string | null) => void;
    vi.spyOn(wCap.venue, 'takerQuote').mockReturnValue(new Promise(resolve => { release = resolve; }));
    wCap.clock.advance(TUNING.HEDGE_BOOK_RETRY_BACKOFF_MS);
    expect(await tickPair(wCap.deps, wCap.pairId)).toEqual({ type: 'idle', reason: 'waiting for hedge book' });
    wCap.clock.advance(TUNING.HEDGE_BOOK_OUTAGE_CANCEL_MS);
    try {
      expect(await tickPair(wCap.deps, wCap.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    } finally {
      release(null);
    }
  });

  it('fails closed immediately on shallow/crossed book (failure=null), 400, floor breach, non-resting, and CONVERTING', async () => {
    const wNull = restingFloorWorld();
    await wNull.step();
    await tickPair(wNull.deps, wNull.pairId);
    wNull.venue.books.delete(B_CONTRACT); // failure === null
    wNull.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
    expect(await tickPair(wNull.deps, wNull.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });

    const w400 = restingFloorWorld();
    await w400.step();
    await tickPair(w400.deps, w400.pairId);
    w400.venue.books.delete(B_CONTRACT);
    Object.assign(w400.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 400 }) });
    w400.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
    expect(await tickPair(w400.deps, w400.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });

    const wFloor = restingFloorWorld();
    await wFloor.step();
    await tickPair(wFloor.deps, wFloor.pairId);
    wFloor.venue.books.set(B_CONTRACT, { bid: '2499', ask: '2500' });
    wFloor.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
    expect(await tickPair(wFloor.deps, wFloor.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });

    // Unplaced (!resting) and CONVERTING still fail closed on 429 with zero grace.
    const wFresh = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wFresh);
    wFresh.store.updatePair(wFresh.pairId, { entryFloorBp: '0' });
    wFresh.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    wFresh.venue.books.delete(B_CONTRACT);
    Object.assign(wFresh.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
    expect(await tickPair(wFresh.deps, wFresh.pairId)).toEqual({ type: 'idle', reason: '入场价差超出下限，暂停挂单' });

    const wConv = mkWorld({ mode: 'CONVERTING', pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wConv);
    wConv.store.updatePair(wConv.pairId, { entryFloorBp: '0' });
    wConv.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    wConv.venue.books.delete(B_CONTRACT);
    Object.assign(wConv.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
    expect(await tickPair(wConv.deps, wConv.pairId)).toEqual({ type: 'idle', reason: '入场价差超出下限，暂停转 taker' });
  });
});

describe('fix 2: cancelRequested settle wait deduplicates 422 cancel retries', () => {
  it('waits after cancel ok while order briefly stays OPEN, hedges fills, resumes on CLOSED, and retries after window or unknown', async () => {
    const w = restingFloorWorld();
    await w.step(); // t=0 place; t=1_000
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    const cancelSpy = vi.spyOn(w.venue, 'cancel').mockImplementation(async () => ({ kind: 'ok' }));
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');
    const takerSpy = vi.spyOn(w.venue, 'takerQuote');

    w.venue.books.set(B_CONTRACT, { bid: '2499', ask: '2500' });
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    bestSpy.mockClear();
    takerSpy.mockClear();
    for (let i = 0; i < 4; i++) {
      w.clock.advance(150);
      expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: WAITING_CANCEL_SETTLE_REASON });
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(bestSpy).not.toHaveBeenCalled();
    expect(takerSpy).not.toHaveBeenCalled();

    // Fill landing while cancel is settling is still hedged immediately.
    w.venue.fill(maker.clientText, '0.05');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });

    // Past CANCEL_SETTLE_WAIT_MS while still OPEN -> retries cancel once.
    w.clock.advance(TUNING.CANCEL_SETTLE_WAIT_MS);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    expect(cancelSpy).toHaveBeenCalledTimes(2);

    // Unknown cancel outcome never enters settle wait -> retries next tick immediately.
    cancelSpy.mockResolvedValueOnce({ kind: 'unknown', message: 'timeout' });
    w.clock.advance(TUNING.CANCEL_SETTLE_WAIT_MS);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    w.clock.advance(150);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel' });
    expect(cancelSpy).toHaveBeenCalledTimes(4);

    // Once venue reports CLOSED, resumes immediately to place.
    w.venue.orders.get(maker.clientText)!.rawStatus = 'CANCELLED';
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    w.clock.advance(TUNING.ENTRY_FLOOR_RECOVERY_MS);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A' });
  });
});

describe('fix 3: maker-backoff skips book reads and steps backoff for best policy', () => {
  it.each([true, false])('skips bestQuote and takerQuote during maker-backoff (skipUnrelatedMakerWait=%s) unless budget is spent', async (skip) => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(w);
    w.deps.skipUnrelatedMakerWait = skip;
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    w.venue.nextCreate = ['insta-cancel-bare'];

    await tickPair(w.deps, w.pairId); // t=0 reject -> makerNotBefore = 300
    const bestSpy = vi.spyOn(w.venue, 'bestQuote');
    const takerSpy = vi.spyOn(w.venue, 'takerQuote');
    w.clock.advance(100);
    expect(await tickPair(w.deps, w.pairId)).toEqual({ type: 'idle', reason: 'maker backoff' });
    expect(bestSpy).not.toHaveBeenCalled();
    expect(takerSpy).not.toHaveBeenCalled();

    // Exhausted postOnlyRejects converts immediately instead of waiting out makerNotBefore.
    w.store.updatePair(w.pairId, { postOnlyRejects: TUNING.MAX_POST_ONLY_REJECTS });
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'setMode', mode: 'CONVERTING' });

    // Exhausted pocRejects on a fixed deal stops immediately instead of waiting out makerNotBefore.
    const wFixed = mkWorld({ pricePolicy: 'fixed', limitPrice: '2500', deadlineInMs: null });
    worlds.push(wFixed);
    wFixed.venue.nextCreate = ['reject:POC_FILL_IMMEDIATELY'];
    await tickPair(wFixed.deps, wFixed.pairId);
    wFixed.store.updatePair(wFixed.pairId, { pocRejects: TUNING.MAX_POC_REJECTS });
    wFixed.clock.advance(100);
    expect(await tickPair(wFixed.deps, wFixed.pairId)).toMatchObject({ type: 'setMode', mode: 'STOPPING' });
  });

  it('uses 300 -> 800 -> 2000ms backoff for best rejects while keeping 2000ms for fixed, and wakes on 300ms', async () => {
    const wBest = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wBest);
    wBest.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    wBest.venue.nextCreate = ['insta-cancel-bare', 'insta-cancel-bare', 'insta-cancel-bare'];
    await tickPair(wBest.deps, wBest.pairId);
    expect(wBest.store.getPair(wBest.pairId)!.makerNotBefore - wBest.clock.now()).toBe(300);
    wBest.clock.advance(300);
    await tickPair(wBest.deps, wBest.pairId);
    expect(wBest.store.getPair(wBest.pairId)!.makerNotBefore - wBest.clock.now()).toBe(800);
    wBest.clock.advance(800);
    await tickPair(wBest.deps, wBest.pairId);
    expect(wBest.store.getPair(wBest.pairId)!.makerNotBefore - wBest.clock.now()).toBe(TUNING.POC_BACKOFF_MS);

    const wFixed = mkWorld({ pricePolicy: 'fixed', limitPrice: '2500', deadlineInMs: null });
    worlds.push(wFixed);
    wFixed.venue.nextCreate = ['reject:POC_FILL_IMMEDIATELY'];
    await tickPair(wFixed.deps, wFixed.pairId);
    expect(wFixed.store.getPair(wFixed.pairId)!.makerNotBefore - wFixed.clock.now()).toBe(TUNING.POC_BACKOFF_MS);

    // startLoop wakes right when the 300ms backoff expires (without sleeping 1000ms).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wLoop = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    worlds.push(wLoop);
    wLoop.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    wLoop.venue.nextCreate = ['insta-cancel-bare', 'ok'];
    const abort = new AbortController();
    startLoop({ ...wLoop.deps, clock: { now: () => Date.now() }, skipUnrelatedMakerWait: true }, { signal: abort.signal });
    await vi.advanceTimersByTimeAsync(200);
    expect(wLoop.venue.createCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200); // total 400ms (< 1000ms TICK_MS)
    expect(wLoop.venue.createCalls).toHaveLength(2);
    abort.abort();
  });
});
