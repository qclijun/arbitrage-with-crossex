import { afterEach, describe, expect, it, vi } from 'vitest';
import { decide, decideBeforeMakerPrices, project } from '../../src/engine/decide';
import { fxStr } from '../../src/engine/fx';
import { commands, startLoop, tickPair } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { ctx, order, pairRow } from './engine-decide-fixtures';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function settled<T>(p: Promise<T>, ms = 100): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); })])
    .finally(() => clearTimeout(timer));
}

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.store.close();
});

describe('non-blocking maker best-quote decision boundaries', () => {
  it('yields waiting for maker book while makerQuotePending is true (with or without entryFloorBp)', () => {
    const restingPair = pairRow({ pricePolicy: 'best', limitPrice: '2500', entryFloorBp: '-10' });
    const restingProj = project(restingPair, [order({ state: 'OPEN', price: '2500' })]);
    expect(decide(restingPair, restingProj, 60_000, {
      ...ctx, bestA: null, makerQuotePending: true, entryQuoteB: '2501',
    })).toEqual({ type: 'idle', reason: 'waiting for maker book' });

    const freshPair = pairRow({ pricePolicy: 'best', limitPrice: null, entryFloorBp: '0' });
    const freshProj = project(freshPair, []);
    expect(decide(freshPair, freshProj, 60_000, {
      ...ctx, bestA: null, makerQuotePending: true, entryQuoteB: '2501',
    })).toEqual({ type: 'idle', reason: 'waiting for maker book' });
  });

  it('cancels a resting maker immediately on an entry-floor breach even while makerQuotePending is true', () => {
    const pair = pairRow({ pricePolicy: 'best', limitPrice: '2500', entryFloorBp: '0' });
    const maker = order({ state: 'OPEN', price: '2500' });
    const proj = project(pair, [maker]);
    expect(decide(pair, proj, 60_000, {
      ...ctx, bestA: null, makerQuotePending: true, entryQuoteB: '2499',
    })).toMatchObject({ type: 'cancel', order: maker, reprice: 'entry-floor' });
  });

  it('retries an already-requested cancel on a best deal immediately while makerQuotePending is true', () => {
    const pair = pairRow({ pricePolicy: 'best', limitPrice: '2500' });
    const maker = order({ state: 'OPEN', price: '2500', cancelRequested: 1 });
    const proj = project(pair, [maker]);
    expect(decide(pair, proj, 60_000, {
      ...ctx, bestA: null, makerQuotePending: true,
    })).toMatchObject({ type: 'cancel', order: maker });
  });

  it('lets book-outage cancel outrank makerQuotePending when threshold is reached', () => {
    const start = 100_000;
    const pair = pairRow({ pricePolicy: 'best', limitPrice: '2500', bookOutageStartedAt: start });
    const maker = order({ state: 'OPEN', price: '2500' });
    const proj = project(pair, [maker]);
    expect(decide(pair, proj, start + TUNING.BOOK_OUTAGE_CANCEL_MS, {
      ...ctx, bestA: null, makerQuotePending: true, bookOutageObservedAt: start + TUNING.BOOK_OUTAGE_CANCEL_MS,
    })).toMatchObject({ type: 'cancel', order: maker });
  });

  it('finishes directly before fetching maker prices when target is filled and hedged (two-leg and single-leg)', () => {
    const twoLeg = pairRow({ pricePolicy: 'best', targetQty: '0.1', limitPrice: '2500' });
    const twoLegOrders = [
      order({ leg: 'A', seq: 1, state: 'CLOSED', qty: '0.1', cumQty: '0.1' }),
      order({ leg: 'B', seq: 2, kind: 'taker', side: 'SELL', tif: 'ioc', price: null, state: 'CLOSED', qty: '0.1', cumQty: '0.1' }),
    ];
    expect(decideBeforeMakerPrices(twoLeg, project(twoLeg, twoLegOrders), 1_000, {
      touchA: null, bestA: null, bookOutageObservedAt: null, refB: '2500', refA: '0', maxClip: '1000000',
    })).toMatchObject({ type: 'finish', report: { aFilled: '0.1', bFilled: '0.1', unhedged: '0', reason: 'target reached' } });

    const singleLeg = pairRow({ pricePolicy: 'best', b: null, targetQty: '0.1', limitPrice: '2500' });
    const singleOrders = [order({ leg: 'A', seq: 1, state: 'CLOSED', qty: '0.1', cumQty: '0.1' })];
    expect(decideBeforeMakerPrices(singleLeg, project(singleLeg, singleOrders), 1_000, {
      touchA: null, bestA: null, bookOutageObservedAt: null, refB: '0', refA: '0', maxClip: '1000000',
    })).toMatchObject({ type: 'finish', report: { aFilled: '0.1', bFilled: '0', unhedged: '0', reason: 'target reached' } });

    const subMinPair = pairRow({
      pricePolicy: 'best',
      a: { ...twoLeg.a, minNotional: '10' },
      targetQty: '0.101',
    });
    const subMinOrders = [
      order({ leg: 'A', seq: 1, state: 'CLOSED', qty: '0.1', cumQty: '0.1' }),
      order({ leg: 'B', seq: 2, kind: 'taker', side: 'SELL', tif: 'ioc', price: null, state: 'CLOSED', qty: '0.1', cumQty: '0.1' }),
    ];
    expect(decideBeforeMakerPrices(subMinPair, project(subMinPair, subMinOrders), 1_000, {
      touchA: null, bestA: null, bookOutageObservedAt: null, refB: '2500', refA: '0', maxClip: '1000000',
    })).toBeNull();
  });
});

describe('non-blocking maker best-quote loop polling', () => {
  it.each([
    { label: 'best', pricePolicy: 'best' as const, repegBehindBp: null },
    { label: 'touch+repeg', pricePolicy: 'touch' as const, repegBehindBp: 5 },
  ])('yields maker-book-pending on slow bestQuote and immediately hedges fills ($label)', async ({ pricePolicy, repegBehindBp }) => {
    const w = mkWorld({ pricePolicy });
    worlds.push(w);
    if (repegBehindBp !== null) w.store.updatePair(w.pairId, { repegBehindBp });
    const stall = deferred<string | null>();
    try {
      await w.step();
      if (pricePolicy === 'touch') w.clock.advance(TUNING.REPEG_MIN_GAP_MS);
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      const best = vi.spyOn(w.venue, 'bestQuote').mockReturnValue(stall.promise);
      const t1 = tickPair(w.deps, w.pairId);
      expect(await settled(t1)).toBe(true);
      expect(await t1).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      expect(best).toHaveBeenCalledTimes(1);

      w.venue.fill(maker.clientText, '0.05');
      const t2 = tickPair(w.deps, w.pairId);
      expect(await settled(t2)).toBe(true);
      expect(await t2).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
      expect(best).toHaveBeenCalledTimes(1);
    } finally {
      stall.resolve('2500');
    }
  });

  it('runs maker and hedge reads concurrently, cancels resting maker on ready floor breach, and discards late maker quote', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    const wakeMaker = vi.fn();
    w.deps.wakeOnMakerQuote = wakeMaker;
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    await w.step(); // places BUY maker at 2499.9
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    w.clock.advance(1_000);
    const slowBest = deferred<string | null>();
    const slowHedge = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(slowBest.promise).mockResolvedValue('2500.1');
    const takerSpy = vi.spyOn(w.venue, 'takerQuote').mockReturnValueOnce(slowHedge.promise).mockResolvedValue('2502');
    try {
      const t1 = tickPair(w.deps, w.pairId);
      expect(await settled(t1)).toBe(true);
      expect(await t1).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      expect(bestSpy).toHaveBeenCalledTimes(1);
      expect(takerSpy).toHaveBeenCalledTimes(1);

      slowHedge.resolve('2499'); // floor breach while maker book is still pending
      await new Promise<void>(resolve => setImmediate(resolve));

      const t2 = tickPair(w.deps, w.pairId);
      expect(await settled(t2)).toBe(true);
      expect(await t2).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText }, reprice: 'entry-floor' });
      expect(w.store.getPair(w.pairId)).toMatchObject({ entryFloorRepriceCount: 1, repriceCount: 0 });

      slowBest.resolve('2500.5'); // late quote must never wake or seed the next placement
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakeMaker).not.toHaveBeenCalled();

      w.clock.advance(60_000);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.1' });
      expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2500.1');
    } finally {
      slowBest.resolve(null);
      slowHedge.resolve(null);
    }
  });

  it.each(['maker-first', 'hedge-first'] as const)(
    'converges without ping-pong when both books take >1s (%s)',
    async (orderOfResolution) => {
      const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
      worlds.push(w);
      w.store.updatePair(w.pairId, { entryFloorBp: '0' });
      const slowBest = deferred<string | null>();
      const slowHedge = deferred<string | null>();
      const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(slowBest.promise).mockResolvedValue('2500.4');
      const takerSpy = vi.spyOn(w.venue, 'takerQuote').mockReturnValueOnce(slowHedge.promise).mockResolvedValue('2502');
      try {
        const t1 = tickPair(w.deps, w.pairId);
        expect(await settled(t1)).toBe(true);
        expect(await t1).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

        w.clock.advance(1_200); // exceeds 1s request age before first receipt arrives
        if (orderOfResolution === 'maker-first') {
          slowBest.resolve('2499.9');
        } else {
          slowHedge.resolve('2501');
        }
        await new Promise<void>(resolve => setImmediate(resolve));

        const t2 = await tickPair(w.deps, w.pairId);
        expect(t2).toMatchObject({
          type: 'idle',
          reason: orderOfResolution === 'maker-first' ? 'waiting for hedge book' : 'waiting for maker book',
        });
        expect(bestSpy).toHaveBeenCalledTimes(1);
        expect(takerSpy).toHaveBeenCalledTimes(1);

        w.clock.advance(400); // second book finishes 1.6s after start, 400ms after first receipt
        if (orderOfResolution === 'maker-first') {
          slowHedge.resolve('2501');
        } else {
          slowBest.resolve('2499.9');
        }
        await new Promise<void>(resolve => setImmediate(resolve));

        const t3 = await tickPair(w.deps, w.pairId);
        expect(t3).toMatchObject({ type: 'place', leg: 'A', price: '2499.9' });
        expect(bestSpy).toHaveBeenCalledTimes(1);
        expect(takerSpy).toHaveBeenCalledTimes(1);
        expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2499.9');

        // Consumed receipts cannot be reused: next tick starts fresh reads.
        await tickPair(w.deps, w.pairId);
        expect(bestSpy).toHaveBeenCalledTimes(2);
        expect(takerSpy).toHaveBeenCalledTimes(2);
      } finally {
        slowBest.resolve(null);
        slowHedge.resolve(null);
      }
    },
  );

  it('wakes the loop scheduler immediately when bestQuote completes without waiting for the 1s pass timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    vi.setSystemTime(w.clock.now());
    const d1 = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise).mockResolvedValue('2499.9');
    const abort = new AbortController();
    try {
      startLoop({ ...w.deps, clock: { now: Date.now } }, { signal: abort.signal });
      await vi.advanceTimersByTimeAsync(20);
      expect(bestSpy).toHaveBeenCalledTimes(1);
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();

      d1.resolve('2499.9');
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2499.9');

      // Resting maker wakes immediately for lag reprice after interval elapses too.
      await vi.advanceTimersByTimeAsync(TUNING.REPRICE_MIN_INTERVAL_MS);
      const d2 = deferred<string | null>();
      bestSpy.mockReturnValue(d2.promise);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(w.venue.liveOrder(A_CONTRACT)?.price).toBe('2499.9');
      d2.resolve('2500.2');
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(w.store.getPair(w.pairId)?.repriceCount).toBe(1);
      expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
    } finally {
      abort.abort();
      d1.resolve(null);
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
    }
  });

  it('expires both valid and failed maker receipts after 1 second', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    const d1 = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise);
    try {
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      d1.resolve('2499.9');
      await new Promise<void>(resolve => setImmediate(resolve));

      w.clock.advance(1_000); // 1s expiry on unconsumed success receipt
      bestSpy.mockResolvedValueOnce('2500.3');
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.3' });
      expect(bestSpy).toHaveBeenCalledTimes(2);

      // Now verify 1s expiry on an unconsumed failed (null) receipt does not falsely trigger outage pause.
      const dFail = deferred<string | null>();
      bestSpy.mockReturnValueOnce(dFail.promise);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      dFail.resolve(null);
      await new Promise<void>(resolve => setImmediate(resolve));

      w.clock.advance(1_000); // 1s expiry on unconsumed null receipt
      bestSpy.mockResolvedValueOnce('2500.3');
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'maker resting' });
      expect(bestSpy).toHaveBeenCalledTimes(4);
      expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(0);
    } finally {
      d1.resolve(null);
    }
  });

  it.each(['stop', 'convert', 'repeg-fixed'] as const)(
    'discards in-flight maker receipt on %s so late completion never wakes or acts',
    async (cmd) => {
      const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
      worlds.push(w);
      const wake = vi.fn();
      w.deps.wakeOnMakerQuote = wake;
      await w.step();
      const maker = w.venue.liveOrder(A_CONTRACT)!;

      const d1 = deferred<string | null>();
      vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise).mockResolvedValue('2505');
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

      if (cmd === 'stop') commands.stop(w.store, w.pairId);
      if (cmd === 'convert') commands.convertNow(w.store, w.pairId);
      if (cmd === 'repeg-fixed') commands.repeg(w.store, w.pairId, '2498', 'fixed');

      d1.resolve('2505');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wake).not.toHaveBeenCalled();

      const next = await tickPair(w.deps, w.pairId);
      expect(next).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText } });
      if (cmd === 'repeg-fixed') {
        expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2498' });
      }
    },
  );

  it.each([false, true])('cleans up an in-flight maker read when opening finishes directly (onFinish throws=%s)', async (throws) => {
    const w = mkWorld({ pricePolicy: 'best', b: null, deadlineInMs: null });
    worlds.push(w);
    const wake = vi.fn();
    w.deps.wakeOnMakerQuote = wake;
    await w.step();
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    const d1 = deferred<string | null>();
    vi.spyOn(w.venue, 'bestQuote').mockReturnValue(d1.promise);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

    w.venue.fill(maker.clientText, '0.152');
    const onFinish = () => { if (throws) throw new Error('finish callback failed'); };
    const tick = tickPair({ ...w.deps, onFinish }, w.pairId);
    if (throws) await expect(tick).rejects.toThrow('finish callback failed');
    else expect(await tick).toMatchObject({ type: 'finish' });
    expect(w.store.getPair(w.pairId)?.mode).toBe('DONE');

    d1.resolve('2505');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
  });

  it('discards an in-flight maker read if a cancel runs while the read resolves mid-flight', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    const wake = vi.fn();
    w.deps.wakeOnMakerQuote = wake;
    await w.step();
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    const d1 = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise).mockResolvedValue('2500.2');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

    const origCancel = w.venue.cancel.bind(w.venue);
    w.venue.cancel = async ref => {
      d1.resolve('2510');
      await new Promise<void>(resolve => setImmediate(resolve));
      return origCancel(ref);
    };
    commands.repeg(w.store, w.pairId, '2499.5', 'best');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText } });
    expect(wake).not.toHaveBeenCalled();

    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.2' });
    expect(bestSpy).toHaveBeenCalledTimes(2);
  });
});
