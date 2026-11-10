import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { legKey } from '../../src/core/funding/history-cache';
import { BTC, D, H, M, T, pair, run, setup } from '../helpers/funding-history-stub';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T + M); });
afterEach(() => { vi.useRealTimers(); });

/** An 8-hour settlement ten days back, inside the 30-day window but not the 7-day one. */
const gap = Math.floor(T / (8 * H)) * 8 * H - 10 * D;
const refills = (reads: Array<{ start: number; end: number }>) => reads.filter((r) => r.start === gap - 8 * H && r.end === gap + 8 * H);

it('registers a settlement the venue did not return, refills it with one narrow read, and the window turns complete', async () => {
  const clean = setup();
  await run(clean.refresher);
  const binance = { drop: gap as number | undefined };
  const w = setup({ binance });
  const cold = await run(w.refresher);
  expect(w.cache.evaluate(pair(30), Date.now())).toMatchObject({ short: { coverage: 'partial', reasons: ['missing-settlement'] } });
  expect(w.cache.evaluate(pair(7), Date.now())).toMatchObject({ coverage: 'complete' });
  expect(w.cache.snapshot()!.legs.get(legKey(BTC.binance))!.gaps).toEqual([{ settledAt: gap, before: gap - 8 * H, after: gap + 8 * H,
    foundAt: T + M, triedAt: null, attempts: 0 }]);

  binance.drop = undefined;
  vi.setSystemTime(Date.now() + 10 * M);
  const before = w.binance.reads.length;
  const report = await run(w.refresher);
  expect(w.binance.reads.slice(before)).toEqual([{ contractId: 'BTCUSDT', start: gap - 8 * H, end: gap + 8 * H, cursor: null }]);
  expect(report.requests).toBeLessThan(cold.requests / 5);
  expect(w.cache.snapshot()!.legs.get(legKey(BTC.binance))!.gaps).toEqual([]);
  const now = Date.now();
  expect(w.cache.evaluate(pair(30), now)).toMatchObject({ coverage: 'complete', short: { coverage: 'complete',
    total: clean.cache.evaluate(pair(30), now)!.short.total } });
});

it('refills several gaps in one round, with one read for neighbouring ones', async () => {
  const binance: { drop?: number[] } = { drop: [gap - 8 * H, gap, gap - 5 * D] };
  const w = setup({ binance });
  await run(w.refresher);
  expect(w.cache.snapshot()!.legs.get(legKey(BTC.binance))!.gaps).toHaveLength(3);
  delete binance.drop;
  vi.setSystemTime(Date.now() + 10 * M);
  const before = w.binance.reads.length;
  await run(w.refresher);
  expect(w.binance.reads.slice(before).map((r) => [r.start, r.end])).toEqual([[gap - 16 * H, gap + 8 * H],
    [gap - 5 * D - 8 * H, gap - 5 * D + 8 * H]]);
  expect(w.cache.snapshot()!.legs.get(legKey(BTC.binance))!.gaps).toEqual([]);
  expect(w.cache.evaluate(pair(30), Date.now())).toMatchObject({ coverage: 'complete' });
});

it('backs a gap off from the next round to once a day, and a failed refill leaves other windows as they were', async () => {
  const binance = { drop: gap, fail: () => null as 'error' | null };
  const w = setup({ binance });
  await run(w.refresher);
  const found = T + M;
  const tried: number[] = [];
  binance.fail = () => 'error';
  for (let round = 1; round <= 3 * 24 * 6; round += 1) {
    vi.setSystemTime(found + round * 10 * M);
    const before = w.binance.reads.length;
    await run(w.refresher);
    binance.fail = () => null;
    if (refills(w.binance.reads.slice(before)).length) tried.push(round * 10);
    if (round === 1) {
      expect(w.cache.evaluate(pair(7), Date.now())).toMatchObject({ coverage: 'complete' });
      expect(w.cache.evaluate(pair(30), Date.now())).toMatchObject({ short: { coverage: 'partial' }, long: { coverage: 'complete' } });
    }
  }
  expect(tried).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 2560, 4000]);
  expect(w.cache.snapshot()!.legs.get(legKey(BTC.binance))!.gaps).toMatchObject([{ settledAt: gap, foundAt: found, attempts: 10 }]);
});
