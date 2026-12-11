import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fxStr } from '../../src/engine/fx';
import { commands, startLoop, tickPair } from '../../src/engine/loop';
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

describe('non-blocking maker best-quote observation traces and fast-poll loop', () => {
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
      expect(decisions[0]).not.toHaveProperty('entrySpreadBp');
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

  it('fast-polls resting maker fills via startLoop and hedges immediately while bestQuote stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w);
    vi.setSystemTime(w.clock.now());
    const dSlow = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote')
      .mockResolvedValueOnce('2499.9')
      .mockReturnValue(dSlow.promise);
    const getOrderSpy = vi.spyOn(w.venue, 'getOrder');
    const abort = new AbortController();
    try {
      startLoop({ ...w.deps, clock: { now: Date.now }, makerFastPoll: true, makerFastPollMs: 150 }, { signal: abort.signal });
      await vi.advanceTimersByTimeAsync(20);
      await new Promise<void>(resolve => setImmediate(resolve));
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      expect(maker).toBeDefined();

      const pollsBefore = getOrderSpy.mock.calls.length;
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(150);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(getOrderSpy.mock.calls.length - pollsBefore).toBeGreaterThanOrEqual(4);
      expect(bestSpy).toHaveBeenCalledTimes(2);

      w.venue.fill(maker.clientText, '0.05');
      await vi.advanceTimersByTimeAsync(160);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT).map(o => fxStr(o.cum))).toEqual(['0.05']);
    } finally {
      abort.abort();
      dSlow.resolve(null);
      await new Promise<void>(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(500);
      vi.useRealTimers();
    }
  });

  it('invalidates makerQuoteKey on repegBehindBp edits and wakes on repeg without a live maker', async () => {
    const w1 = mkWorld({ pricePolicy: 'touch', limitPrice: '2499', deadlineInMs: null });
    worlds.push(w1);
    const wake = vi.fn();
    w1.deps.wakeOnMakerQuote = wake;
    w1.store.updatePair(w1.pairId, { repegBehindBp: 5 });
    const dOld = deferred<string | null>();
    const dNew = deferred<string | null>();
    const best1 = vi.spyOn(w1.venue, 'bestQuote').mockReturnValueOnce(dOld.promise).mockReturnValueOnce(dNew.promise);
    expect(await tickPair(w1.deps, w1.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    w1.store.updatePair(w1.pairId, { repegBehindBp: 10 });
    expect(await tickPair(w1.deps, w1.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(best1).toHaveBeenCalledTimes(2);
    dOld.resolve('2499.0');
    dNew.resolve('2500.2');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await tickPair(w1.deps, w1.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.2' });

    const wBestRepeg = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(wBestRepeg);
    const wakeBest = vi.fn();
    wBestRepeg.deps.wakeOnMakerQuote = wakeBest;
    const dBestRepeg = deferred<string | null>();
    vi.spyOn(wBestRepeg.venue, 'bestQuote').mockReturnValueOnce(dBestRepeg.promise);
    expect(await tickPair(wBestRepeg.deps, wBestRepeg.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    commands.repeg(wBestRepeg.store, wBestRepeg.pairId, '2499.5', 'best');
    dBestRepeg.resolve('2500.3');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wakeBest).toHaveBeenCalledTimes(1);
    expect(await tickPair(wBestRepeg.deps, wBestRepeg.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2500.3' });
  });

  it('clears stale pre-placement bookOutageStartedAt during <30s pending ticks', async () => {
    const w2 = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
    worlds.push(w2);
    await w2.step();
    w2.store.updatePair(w2.pairId, { bookOutageStartedAt: 500, lastMakerPlacementAt: 1_000 });
    const dStale = deferred<string | null>();
    vi.spyOn(w2.venue, 'bestQuote').mockReturnValueOnce(dStale.promise);
    expect(await tickPair(w2.deps, w2.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(w2.store.getPair(w2.pairId)?.bookOutageStartedAt).toBe(0);
    dStale.resolve(null);
  });

  it('consumes failed null hedge quotes while waiting for maker book and omits entrySpreadBp on pending touch+repeg ticks (non-resting and resting)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touch-repeg-obs-'));
    tempDirs.push(dir);
    const observation = new EngineObservation(dir, () => {});
    const w3 = mkWorld({ pricePolicy: 'touch', limitPrice: '2499', deadlineInMs: null });
    worlds.push(w3);
    w3.deps.observation = observation;
    w3.store.updatePair(w3.pairId, { repegBehindBp: 5, entryFloorBp: '0' });
    const dTouchMaker = deferred<string | null>();
    const dRestingMaker = deferred<string | null>();
    vi.spyOn(w3.venue, 'bestQuote')
      .mockReturnValueOnce(dTouchMaker.promise)
      .mockReturnValueOnce(dRestingMaker.promise);
    const takerSpy = vi.spyOn(w3.venue, 'takerQuote').mockResolvedValueOnce(null).mockResolvedValue('2501');
    try {
      expect(await tickPair(w3.deps, w3.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
      dTouchMaker.resolve('2499.9');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await tickPair(w3.deps, w3.pairId)).toMatchObject({ type: 'place', leg: 'A', price: '2499.9' });
      expect(takerSpy).toHaveBeenCalledTimes(2);

      // Resting maker waiting on bestQuote with entryQuoteB ready emits restingSpreadBp/entryQuoteB, never entrySpreadBp.
      w3.clock.advance(TUNING.REPEG_MIN_GAP_MS);
      expect(await tickPair(w3.deps, w3.pairId)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

      await observation.flush();
      const decisions = readObservationRows(dir).filter(r => r.stage === 'decision');
      expect(decisions[0]).toMatchObject({ tick: 1, action: 'idle', reasonCode: 'maker-book-pending' });
      expect(decisions[0]).not.toHaveProperty('entrySpreadBp');
      expect(decisions[0]).not.toHaveProperty('entryQuoteB');
      expect(decisions[2]).toMatchObject({ tick: 3, action: 'idle', reasonCode: 'maker-book-pending', entryQuoteB: '2501', restingSpreadBp: expect.any(String) });
      expect(decisions[2]).not.toHaveProperty('entrySpreadBp');
    } finally {
      dTouchMaker.resolve(null);
      dRestingMaker.resolve(null);
      await observation.close();
    }
  });
});
