import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEDGE_BOOK_RETRY_REASON, WAITING_HEDGE_BOOK_REASON } from '../../src/engine/decide-context';
import { commands, tickPair } from '../../src/engine/loop';
import { startLoopScheduler } from '../../src/engine/loop-schedule';
import { TUNING, type PairRow } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

const worlds: World[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const w of worlds.splice(0)) w.store.close();
});

function world(policy: PairRow['pricePolicy'] = 'best') {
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

function simulateHedgeBook429(w: World) {
  w.venue.books.delete(B_CONTRACT);
  Object.assign(w.venue, { entryQuoteFailure: () => ({
    category: 'http', stage: 'book', httpStatus: 429, errorCode: 'ERR_BAD_REQUEST', elapsedMs: 100,
  }) });
}

describe('resting hedge depth across partial fills', () => {
  it.each([
    [2, 1000], // third failure, beyond the price TTL
    [0, 5000], // first failure, beyond the outage limit
  ])('cancels after %i prior 429s and a %ims stall on immediate receipt', async (prior, stall) => {
    const w = await restingMaker();
    simulateHedgeBook429(w);
    for (let i = 0; i < prior; i++) {
      expect(await w.tick(500)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    }
    vi.spyOn(w.venue, 'takerQuote').mockImplementationOnce(async () => {
      // Publish in a microtask, then advance time before the poller resumes.
      setImmediate(() => w.clock.advance(stall));
      return null;
    });
    expect(await w.tick(500)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
  });

  it.each([false, true])('preserves the 429 count through a hedge (optimized=%s)', async optimized => {
    const w = await restingMaker();
    w.deps.skipUnrelatedMakerWait = optimized;
    simulateHedgeBook429(w);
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

it.each([
  { slowMs: 200, initial: 'backoff' },
  { slowMs: 400, initial: 'backoff' },
  { slowMs: 200, initial: 'reject:POC_FILL_IMMEDIATELY' },
  { slowMs: 400, initial: 'reject:POC_FILL_IMMEDIATELY' },
  { slowMs: 400, initial: 'insta-cancel-bare' },
] as const)('honors the deadline after $initial and a later $slowMs ms deal', async ({ slowMs, initial }) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const w = world();
  const start = Date.now();
  const times: number[] = [];
  const abort = new AbortController();
  if (initial === 'backoff') {
    w.store.updatePair(w.pairId, { makerNotBefore: start + 300 });
  } else {
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2500.2' });
    w.venue.nextCreate = [initial];
  }
  const pair = w.store.getPair(w.pairId)!;
  vi.spyOn(w.store, 'listPairs').mockReturnValue([pair, { ...pair, id: 'slow' }]);
  startLoopScheduler({ ...w.deps, clock: { now: () => Date.now() } }, async (deps, id) => {
    if (id === pair.id) {
      times.push(Date.now() - start);
      if (initial === 'backoff') return { type: 'idle', reason: 'maker backoff' };
      return tickPair(deps, id);
    }
    await new Promise(resolve => setTimeout(resolve, slowMs));
    return { type: 'idle', reason: 'done' };
  }, { signal: abort.signal });
  try {
    const due = Math.max(300, slowMs);
    // A stale backoff result on the retry must not re-arm the already spent deadline.
    await vi.advanceTimersByTimeAsync(due + slowMs + 2);
    expect(w.store.getPair(w.pairId)?.makerNotBefore).toBe(start + 300);
    if (initial !== 'backoff') expect(w.venue.createCalls).toHaveLength(2);
    expect(times).toHaveLength(2);
    expect(times[1]).toBeGreaterThanOrEqual(due);
    expect(times[1]).toBeLessThanOrEqual(due + 1);
  } finally {
    abort.abort();
  }
});

describe('published resting depth before the next order observation', () => {
  function delayedDepth(w: World) {
    let release!: (price: string | null) => void;
    const read = new Promise<string | null>(resolve => { release = resolve; });
    const spy = vi.spyOn(w.venue, 'takerQuote').mockReturnValueOnce(read);
    return async (elapsed: number, price: string | null) => {
      w.clock.advance(elapsed);
      release(price);
      await new Promise<void>(resolve => setImmediate(resolve));
      return spy;
    };
  }

  it.each([2, 3])('counts published 429 #%i even when a partial fill needs the tick', async n => {
    const w = await restingMaker();
    simulateHedgeBook429(w);
    for (let i = 1; i < n; i++) {
      expect(await w.tick(500)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    }
    const publish = delayedDepth(w);
    expect(await w.tick(500)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    const reads = await publish(100, null);
    w.venue.fill(w.id, '0.05');
    expect(await w.tick(1)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    if (n === 2) {
      expect(await w.tick(498)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
      expect(reads).toHaveBeenCalledTimes(1);
    }
    expect(await w.tick(1)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(reads).toHaveBeenCalledTimes(n === 2 ? 2 : 1);
    if (n === 2) expect(reads.mock.calls[1][2]).toBe('0.102');
  });

  it('keeps the original outage deadline when a fill invalidates a published price', async () => {
    const w = await restingMaker();
    const publish = delayedDepth(w);
    expect(await w.tick()).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    const reads = await publish(4200, '2501');
    w.venue.fill(w.id, '0.05');
    expect(await w.tick(100)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    expect(await w.tick(700)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('accepts a timely recovery observed after the deadline (partial=%s)', async partial => {
    const w = await restingMaker();
    simulateHedgeBook429(w);
    const fail = delayedDepth(w);
    expect(await w.tick()).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    await fail(2000, null);
    expect(await w.tick(50)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    if (partial) {
      w.venue.fill(w.id, '0.05');
      expect(await w.tick(100)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
    }
    const recover = delayedDepth(w);
    expect(await w.tick(partial ? 400 : 500)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    await recover(2150, '2501'); // +4700, receipt age 400ms at the decision
    expect(await w.tick(400)).toMatchObject({ reason: 'maker resting' });
    expect(w.store.getPair(w.pairId)?.entryFloorRepriceCount).toBe(0);
    expect(await w.tick(100)).toMatchObject({ reason: 'maker resting' });
  });

  it.each([
    [4700, 400, '2499'], // valid receipt, actual floor breach
    [4100, 1000, '2501'], // quote TTL elapsed
    [5001, 100, '2501'], // arrived after the outage limit
  ] as const)('still cancels at receipt %ims, age %ims, price %s', async (at, age, price) => {
    const w = await restingMaker();
    const publish = delayedDepth(w);
    expect(await w.tick()).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    const reads = await publish(at, price);
    expect(await w.tick(age)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  // Move the clock by 1ms between every possible pair of now() calls in turn.
  // Always include the constant-time case, without assuming a particular call count.
  async function crossExpiry(setup: () => Promise<ReturnType<typeof world>>) {
    for (let boundary = 1; ; boundary++) {
      const w = await setup();
      let calls = 0;
      w.deps.clock = { now: () => {
        const now = w.clock.now();
        if (++calls === boundary) w.clock.advance(1);
        return now;
      } };
      expect(await w.tick(999), `TTL crossed after clock read ${boundary}`)
        .toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
      if (calls < boundary) break;
    }
  }

  it('cannot renew a 5s outage by expiring a below-floor quote between clock reads', async () => {
    await crossExpiry(async () => {
      const w = await restingMaker();
      simulateHedgeBook429(w);
      const fail = delayedDepth(w);
      await w.tick();
      await fail(1800, null);
      expect(await w.tick()).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
      const recover = delayedDepth(w);
      expect(await w.tick(500)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
      const reads = await recover(1800, '2499'); // +4100ms, either below floor or stale at decision
      reads.mockReturnValueOnce(new Promise(() => {}));
      return w;
    });
  });

  it.each([false, true])('counts the third 429 across the TTL boundary (partial=%s)', async partial => {
    await crossExpiry(async () => {
      const w = await restingMaker();
      simulateHedgeBook429(w);
      expect(await w.tick()).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
      if (partial) {
        w.venue.fill(w.id, '0.05');
        expect(await w.tick(100)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
      }
      expect(await w.tick(partial ? 400 : 500)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
      const fail = delayedDepth(w);
      expect(await w.tick(500)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
      await fail(100, null);
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      return w;
    });
  });

  it.each([499, 500, 999, 1000])('starts the 500ms retry at receipt (age=%ims)', async age => {
    const w = await restingMaker();
    simulateHedgeBook429(w);
    const fail = delayedDepth(w);
    expect(await w.tick()).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
    const reads = await fail(100, null);
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    w.clock.advance(age);
    if (age < 500) {
      expect(await w.tick()).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
      expect(reads).toHaveBeenCalledTimes(1);
      w.clock.advance(500 - age);
    }
    expect(await w.tick()).toMatchObject({ reason: 'maker resting' });
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

it('waits for a new touch when the cooldown ends during hedge sizing', async () => {
  const w = mkWorld({ pricePolicy: 'touch', b: { minNotional: '10' }, deadlineInMs: null });
  worlds.push(w);
  const tick = () => tickPair(w.deps, w.pairId);
  expect(await tick()).toMatchObject({ type: 'place', price: '2500' });
  w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.001');
  w.store.updatePair(w.pairId, { limitPrice: '2499' });
  expect(await tick()).toMatchObject({ type: 'cancel' });
  w.venue.touchA = '2499';
  w.venue.nextCreate = ['reject:POC_FILL_IMMEDIATELY'];
  expect(await tick()).toMatchObject({ type: 'place', price: '2499' });
  w.clock.advance(TUNING.POC_BACKOFF_MS - 50);
  w.venue.touchA = '2488';
  vi.spyOn(w.venue, 'refPrice').mockImplementationOnce(async () => {
    w.clock.advance(200);
    return '2500';
  });
  const touch = vi.spyOn(w.venue, 'touch');
  expect(await tick()).toMatchObject({ type: 'idle', reason: 'maker backoff' });
  expect(touch).not.toHaveBeenCalled();
  expect(await tick()).toMatchObject({ type: 'place', price: '2488' });
  expect(touch).toHaveBeenCalledTimes(1);
});
