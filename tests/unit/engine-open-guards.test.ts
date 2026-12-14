import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEDGE_BOOK_RETRY_REASON, WAITING_HEDGE_BOOK_REASON } from '../../src/engine/decide-context';
import { commands, tickPair } from '../../src/engine/loop';
import { startLoopScheduler } from '../../src/engine/loop-schedule';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

const worlds: World[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const w of worlds.splice(0)) w.store.close();
});

function world(policy: 'best' | 'touch' | 'fixed' = 'best') {
  const w = mkWorld({ pricePolicy: policy, a: { tick: '0.1' }, deadlineInMs: null });
  worlds.push(w);
  const tick = (elapsed = 0) => {
    w.clock.advance(elapsed);
    return tickPair(w.deps, w.pairId);
  };
  return { ...w, tick };
}

async function restingMaker() {
  const w = world();
  w.store.updatePair(w.pairId, { entryFloorBp: '0' });
  w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
  w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
  await w.step();
  expect(await w.tick()).toMatchObject({ reason: 'maker resting' });
  w.clock.advance(TUNING.RESTING_HEDGE_BOOK_CHECK_MS);
  const id = w.venue.liveOrder(A_CONTRACT)!.clientText;
  return { ...w, id };
}

describe('resting hedge depth across partial fills', () => {
  it.each([false, true])('preserves the 429 count through a hedge (optimized=%s)', async optimized => {
    const w = await restingMaker();
    w.deps.skipUnrelatedMakerWait = optimized;
    w.venue.books.delete(B_CONTRACT);
    Object.assign(w.venue, { entryQuoteFailure: () => ({
      category: 'http', stage: 'book', httpStatus: 429, errorCode: 'ERR_BAD_REQUEST', elapsedMs: 10,
    }) });
    expect(await w.tick()).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    expect(await w.tick(500)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    w.venue.fill(w.id, '0.05');
    expect(await w.tick()).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    expect(await w.tick(500)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(w.venue.takerQuoteCalls.at(-1)?.qty).toBe('0.102');
  });

  it.each([false, true])('caps the first pending read at 5s (partial fill=%s)', async partial => {
    const w = await restingMaker();
    let release!: (quote: string | null) => void;
    vi.spyOn(w.venue, 'takerQuote').mockReturnValue(new Promise(resolve => { release = resolve; }));
    try {
      expect(await w.tick()).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
      if (partial) {
        w.venue.fill(w.id, '0.05');
        expect(await w.tick(2000)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
      }
      expect(await w.tick(partial ? 2999 : 4999)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
      expect(await w.tick(1)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    } finally {
      release(null);
    }
  });
});

it('re-cancels immediately when a Stop raced a PENDING create and cancel returned not found', async () => {
  const w = world('fixed');
  w.venue.nextCreate = ['unknown-delivered'];
  await w.step();
  const maker = w.venue.liveOrder(A_CONTRACT)!;
  expect(w.store.listOrders(w.pairId)[0].state).toBe('PENDING');
  w.venue.orders.delete(maker.clientText);
  commands.stop(w.store, w.pairId);
  expect(await w.tick()).toMatchObject({ type: 'cancel' });
  w.venue.orders.set(maker.clientText, maker);
  expect(await w.tick(150)).toMatchObject({ type: 'cancel' });
  expect(maker.rawStatus).toBe('CANCELLED');
});

it('does not treat a gateway NEW as a confirmed resting order for cancel deduplication', async () => {
  const w = world('fixed');
  w.venue.nextCreate = ['accept-new'];
  await w.step();
  const maker = w.venue.liveOrder(A_CONTRACT)!;
  commands.stop(w.store, w.pairId);
  vi.spyOn(w.venue, 'cancel').mockResolvedValueOnce({ kind: 'ok' });
  expect(await w.tick()).toMatchObject({ type: 'cancel', order: { venueAck: 1 } });
  w.venue.setRawStatus(maker.clientText, 'OPEN');
  expect(await w.tick(150)).toMatchObject({ type: 'cancel', order: { venueAck: 2 } });
  expect(maker.rawStatus).toBe('CANCELLED');
});

it('does not read touch during backoff with default switches', async () => {
  const w = world('touch');
  const touch = vi.spyOn(w.venue, 'touch');
  w.store.updatePair(w.pairId, { makerNotBefore: w.clock.now() + 1000 });
  expect(await w.tick(999)).toMatchObject({ reason: 'maker backoff' });
  expect(touch).not.toHaveBeenCalled();
  await w.tick(1);
  expect(touch).toHaveBeenCalledTimes(1);
});

it.each([200, 400])('counts %dms spent on a later pair toward the retry deadline', async slowMs => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const w = world();
  const start = Date.now();
  const times: number[] = [];
  const abort = new AbortController();
  w.store.updatePair(w.pairId, { makerNotBefore: start + 300 });
  const pair = w.store.getPair(w.pairId)!;
  vi.spyOn(w.store, 'listPairs').mockReturnValue([pair, { ...pair, id: 'slow' }]);
  startLoopScheduler({ ...w.deps, clock: { now: () => Date.now() } }, async (_, id) => {
    if (id === pair.id) {
      times.push(Date.now() - start);
      return { type: 'idle', reason: 'maker backoff' };
    }
    await new Promise(resolve => setTimeout(resolve, slowMs));
    return { type: 'idle', reason: 'done' };
  }, { signal: abort.signal });
  try {
    const due = Math.max(300, slowMs);
    // A stale backoff result on the retry must not re-arm the already spent deadline.
    await vi.advanceTimersByTimeAsync(due + slowMs + 2);
    expect(times).toHaveLength(2);
    expect(times[1]).toBeGreaterThanOrEqual(due);
    expect(times[1]).toBeLessThanOrEqual(due + 1);
  } finally {
    abort.abort();
  }
});
