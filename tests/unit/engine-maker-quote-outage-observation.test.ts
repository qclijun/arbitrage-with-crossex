import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fxStr } from '../../src/engine/fx';
import { tickPair } from '../../src/engine/loop';
import { EngineObservation } from '../../src/engine/observation';
import { TUNING } from '../../src/engine/types';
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

describe('non-blocking maker best-quote book-outage pause', () => {
  it('neither starts nor clears bookOutageStartedAt while a normal read is in flight', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    await w.step();

    const d1 = deferred<string | null>();
    vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    w.clock.advance(5_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(0);
    d1.resolve('2500');
    await new Promise<void>(resolve => setImmediate(resolve));

    // Active outage under 30s must not be cleared while a fresh retry is in flight.
    const activeStart = w.clock.now();
    w.store.updatePair(w.pairId, { bookOutageStartedAt: activeStart });
    const d2 = deferred<string | null>();
    vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d2.promise);
    w.clock.advance(5_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(activeStart);
    d2.resolve(null);
  });

  it('grades failed slow receipts from request start time (2s pause and 30s immediate cancel)', async () => {
    const w1 = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w1);
    await w1.step();
    const dShort = deferred<string | null>();
    vi.spyOn(w1.venue, 'bestQuote').mockReturnValueOnce(dShort.promise);
    const startShort = w1.clock.now();
    expect(await tickPair(w1.deps, w1.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    w1.clock.advance(2_000);
    dShort.resolve(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await tickPair(w1.deps, w1.pairId)).toMatchObject({
      type: 'idle',
      reason: 'book unavailable — quoting paused (2s)',
    });
    expect(w1.store.getPair(w1.pairId)?.bookOutageStartedAt).toBe(startShort);

    const w2 = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w2);
    await w2.step();
    const maker = w2.venue.liveOrder(A_CONTRACT)!;
    const dLong = deferred<string | null>();
    vi.spyOn(w2.venue, 'bestQuote').mockReturnValueOnce(dLong.promise);
    const startLong = w2.clock.now();
    expect(await tickPair(w2.deps, w2.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    w2.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS);
    dLong.resolve(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await tickPair(w2.deps, w2.pairId)).toMatchObject({
      type: 'cancel',
      order: { clientId: maker.clientText },
    });
    expect(w2.store.getPair(w2.pairId)?.bookOutageStartedAt).toBe(startLong);
    expect(w2.store.getPair(w2.pairId)?.repriceCount).toBe(0);
  });

  it('cancels on hanging read past 30s only when order reads are healthy, preserves outage against late reply, and clears on fresh valid quote', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    const wake = vi.fn();
    w.deps.wakeOnMakerQuote = wake;
    await w.step();
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    const hanging = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(hanging.promise);
    const requestStartedAt = w.clock.now();
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

    // Whole venue unreachable at 30s: record outage start, emit NO cancel.
    w.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS);
    w.venue.readsFail = true;
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(requestStartedAt);
    expect(w.venue.liveOrder(A_CONTRACT)?.clientText).toBe(maker.clientText);

    // Order reads recover while maker book is still hanging -> cancels immediately.
    w.venue.readsFail = false;
    w.clock.advance(1_000);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({
      type: 'cancel',
      order: { clientId: maker.clientText },
    });
    expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();

    // Late resolution of discarded hanging read never clears outage or wakes/places.
    hanging.resolve('2500');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(requestStartedAt);
    expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();

    // Still failing next tick keeps outage without placing; fresh valid quote clears outage and replaces.
    bestSpy.mockResolvedValueOnce(null);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'no price available — never place blind' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(requestStartedAt);

    bestSpy.mockResolvedValueOnce('2499.9');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2499.9' });
    expect(w.store.getPair(w.pairId)?.bookOutageStartedAt).toBe(0);
  });

  it('grades hanging retry from carried bookOutageStartedAt rather than resetting the 30s clock', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    await w.step();
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    const carriedStart = w.clock.now();
    w.store.updatePair(w.pairId, { bookOutageStartedAt: carriedStart });
    w.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS - 1_000);

    const hanging = deferred<string | null>();
    vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(hanging.promise);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

    w.clock.advance(1_000); // 30s from carriedStart, only 1s from retry start
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({
      type: 'cancel',
      order: { clientId: maker.clientText },
    });
    hanging.resolve(null);
  });
});

describe('non-blocking maker best-quote direct finish and observation', () => {
  it('finishes directly without a trailing bestQuote read when target is filled and hedged, while still fetching for sub-minimum residual', async () => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    const wake = vi.fn();
    w.deps.wakeOnMakerQuote = wake;
    await w.step();
    const maker = w.venue.liveOrder(A_CONTRACT)!;

    const pending = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValue(pending.promise);
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

    // Full fill while maker book was pending: hedge runs without waiting, then finish skips trailing bestQuote.
    w.venue.fill(maker.clientText, '0.152');
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'B', qty: '0.152' });
    expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.152']);
    const callsBeforeFinish = bestSpy.mock.calls.length;
    expect(await tickPair(w.deps, w.pairId)).toMatchObject({
      type: 'finish',
      report: { aFilled: '0.152', bFilled: '0.152', unhedged: '0', reason: 'target reached' },
    });
    expect(bestSpy).toHaveBeenCalledTimes(callsBeforeFinish);
    expect(w.store.getPair(w.pairId)?.mode).toBe('DONE');
    pending.resolve('2500');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();

    // Single-leg best deal: zero unhedged once filled, finishes on the next tick with zero extra bestQuote calls.
    const wSingle = mkWorld({ pricePolicy: 'best', b: null, deadlineInMs: null });
    worlds.push(wSingle);
    await wSingle.step();
    const singleMaker = wSingle.venue.liveOrder(A_CONTRACT)!;
    const singlePending = deferred<string | null>();
    const singleSpy = vi.spyOn(wSingle.venue, 'bestQuote').mockReturnValue(singlePending.promise);
    expect(await tickPair(wSingle.deps, wSingle.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(singleSpy).toHaveBeenCalledTimes(1);
    wSingle.venue.fill(singleMaker.clientText, '0.152');
    expect(await tickPair(wSingle.deps, wSingle.pairId)).toMatchObject({
      type: 'finish',
      report: { aFilled: '0.152', bFilled: '0', unhedged: '0', reason: 'target reached' },
    });
    expect(singleSpy).toHaveBeenCalledTimes(1);
    singlePending.resolve('2500');

    // Positive sub-minimum residual requiring min-notional sizing STILL fetches bestQuote before finishing.
    const wSub = mkWorld({ pricePolicy: 'best', target: '0.101', a: { minNotional: '10' }, deadlineInMs: null });
    worlds.push(wSub);
    const subBest = vi.spyOn(wSub.venue, 'bestQuote');
    wSub.store.insertPendingOrder({
      pairId: wSub.pairId, leg: 'A', kind: 'maker', side: 'BUY', qty: '0.1', price: '2500', tif: 'poc', now: wSub.clock.now(),
    });
    wSub.store.updateOrder(wSub.pairId, 'A', 1, { state: 'CLOSED', cumQty: '0.1', resolvedAt: wSub.clock.now() });
    wSub.store.insertPendingOrder({
      pairId: wSub.pairId, leg: 'B', kind: 'taker', side: 'SELL', qty: '0.1', price: null, tif: 'ioc', now: wSub.clock.now(),
    });
    wSub.store.updateOrder(wSub.pairId, 'B', 1, { state: 'CLOSED', cumQty: '0.1', resolvedAt: wSub.clock.now() });
    const dSub = deferred<string | null>();
    subBest.mockReturnValueOnce(dSub.promise);
    expect(await tickPair(wSub.deps, wSub.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(subBest).toHaveBeenCalledTimes(1);
    dSub.resolve('2500');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await tickPair(wSub.deps, wSub.pairId)).toMatchObject({
      type: 'finish',
      report: { aFilled: '0.1', bFilled: '0.1', unhedged: '0', reason: expect.stringContaining('sub-minimum residual') },
    });
  });

  it('records maker-book-pending, async bestQuote receipts after tick-end, and decision fields on the consuming tick', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maker-quote-obs-'));
    tempDirs.push(dir);
    const observation = new EngineObservation(dir, () => {});
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    w.deps.observation = observation;
    w.store.updatePair(w.pairId, { entryFloorBp: '-100' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });

    const dPlace = deferred<string | null>();
    const dCancel = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote')
      .mockReturnValueOnce(dPlace.promise)
      .mockReturnValueOnce(dCancel.promise);
    try {
      // Tick 1: pending maker book -> decision omits entryQuoteB, operation is 'decide', reasonCode is 'maker-book-pending'.
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      dPlace.resolve('2499.9');
      await new Promise<void>(resolve => setImmediate(resolve));

      // Tick 2: consumes receipt and places maker with entryQuoteB and entrySpreadBp.
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2499.9' });

      // Tick 3: maker rests while bestQuote is pending, and adverse takerQuote cancels on floor with restingSpreadBp.
      w.venue.books.set(B_CONTRACT, { bid: '2470', ask: '2471' });
      w.clock.advance(1_000);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
      dCancel.resolve('2500');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(bestSpy).toHaveBeenCalledTimes(2);

      await observation.flush();
      const rows = readObservationRows(dir);
      const t1EndIdx = rows.findIndex(r => r.tick === 1 && r.stage === 'tick-end');
      const t1Send = rows.find(r => r.tick === 1 && r.stage === 'send-entry' && r.operation === 'bestQuote');
      const t1ReceiptIdx = rows.findIndex(r => r.tick === 1 && r.stage === 'receipt' && r.operation === 'bestQuote');
      expect(t1Send).toMatchObject({ leg: 'A', tick: 1 });
      expect(t1ReceiptIdx).toBeGreaterThan(t1EndIdx);
      expect(rows[t1ReceiptIdx]).toMatchObject({ tick: 1, operation: 'bestQuote', leg: 'A', outcome: 'ok' });

      const decisions = rows.filter(r => r.stage === 'decision');
      expect(decisions[0]).toMatchObject({
        tick: 1, action: 'idle', reasonCode: 'maker-book-pending', operation: 'decide',
      });
      expect(decisions[0]).not.toHaveProperty('entryQuoteB');
      expect(decisions[1]).toMatchObject({
        tick: 2, action: 'place', operation: 'decide', entryQuoteB: '2501', entrySpreadBp: '4.398240703718512595',
      });
      expect(decisions[2]).toMatchObject({
        tick: 3, action: 'cancel', entryQuoteB: '2470', restingSpreadBp: expect.any(String),
      });
    } finally {
      dPlace.resolve(null);
      dCancel.resolve(null);
      await observation.close();
    }
  });
});
