import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { snapshotCutoff } from '../../src/core/funding/history';
import { legKey } from '../../src/core/funding/history-cache';
import { D, H, M, T, pair, run, setup } from '../helpers/funding-history-stub';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T + M); });
afterEach(() => { vi.useRealTimers(); });

/** The 8-hour settlement at or before `t`. */
const settled = (t: number) => Math.floor(t / (8 * H)) * 8 * H;

it('reads only from a day before the newest record to the cutoff, so the span grows with new settlements', async () => {
  const w = setup({ budget: { reviewEveryMs: 30 * D } });
  await run(w.refresher);
  expect(w.cache.evaluate(pair(365), Date.now())).toMatchObject({ coverage: 'complete', historyEligible: true });
  for (const settlements of [1, 2]) {
    const last = settled(snapshotCutoff(Date.now()));
    vi.setSystemTime(last + settlements * 8 * H + M);
    const before = w.binance.reads.length;
    await run(w.refresher);
    const cutoff = snapshotCutoff(Date.now());
    expect(w.binance.reads.slice(before)).toEqual([{ contractId: 'BTCUSDT', start: last - D, end: cutoff, cursor: null }]);
    expect(w.cache.evaluate(pair(365), Date.now())).toMatchObject({ cutoff, coverage: 'complete', historyEligible: true });
  }
});

it('spends a cut budget on incremental reads, then a new leg\'s backfill, and drops the review', async () => {
  // A cold year is five reads, one per window segment: 7, 30, 90, 180 and 365 days.
  const year = 5;
  const legs = [{ venue: 'BINANCE', contractId: 'BTCUSDT' }, { venue: 'BYBIT', contractId: 'BTCUSDT' }];
  const w = setup({ legs, budget: { globalRequests: 2 + year } });
  await run(w.refresher);
  vi.setSystemTime(Date.now() + 10 * M);
  await run(w.refresher);
  expect(w.cache.evaluate(pair(365), Date.now())).toMatchObject({ coverage: 'complete' });
  // Past the review interval, a settlement later, and a new contract listed.
  vi.setSystemTime(settled(Date.now()) + 16 * H + M);
  legs.push({ venue: 'BINANCE', contractId: 'ETHUSDT' });
  const before = { binance: w.binance.reads.length, bybit: w.bybit.reads.length };
  const report = await run(w.refresher);
  const binance = w.binance.reads.slice(before.binance);
  expect(binance.map((r) => r.contractId)).toEqual(['BTCUSDT', ...Array(year).fill('ETHUSDT')]);
  expect(binance[0]!.end - binance[0]!.start).toBe(D + 16 * H);
  expect(w.bybit.reads.slice(before.bybit)).toHaveLength(1);
  expect(report.venues).toMatchObject({ BINANCE: { stopped: 'budget-exhausted' }, BYBIT: { stopped: 'budget-exhausted' } });
  expect(w.cache.evaluate({ ...pair(365), short: { venue: 'BINANCE', contractId: 'ETHUSDT' } }, Date.now()))
    .toMatchObject({ short: { coverage: 'complete' } });
});

it('lists a new contract the budget never reached, with why it has no history', async () => {
  const w = setup({ legs: [{ venue: 'BINANCE', contractId: 'BTCUSDT' }, { venue: 'BINANCE', contractId: 'ETHUSDT' }],
    budget: { globalRequests: 1 } });
  await run(w.refresher);
  expect(w.binance.reads.map((r) => r.contractId)).toEqual(['BTCUSDT']);
  expect(w.cache.snapshot()!.legs.get(legKey({ venue: 'BINANCE', contractId: 'ETHUSDT' }))!.leg.lastAttempt)
    .toMatchObject({ outcome: 'error', reason: 'budget-exhausted' });
});

it('saves the snapshot of a new hour even when no leg is due in it', async () => {
  const persisted: number[] = [];
  const w = setup({ persist: (snapshot) => persisted.push(snapshot.cutoff) });
  await run(w.refresher);
  vi.setSystemTime(T + H + M); // 11:00: nothing settles on an 8-hour rule
  expect(await run(w.refresher)).toMatchObject({ outcome: 'published', cutoff: T + H, requests: 0 });
  expect(persisted).toEqual([T, T + H]);
});

it('reviews one older segment per interval, each ending where the last began, then starts again at the newest read', async () => {
  const w = setup({ legs: [{ venue: 'BINANCE', contractId: 'BTCUSDT' }] });
  await run(w.refresher);
  const reviews: Array<{ start: number; end: number; cutoff: number }> = [];
  for (let i = 0; i < 18; i += 1) {
    vi.setSystemTime(Date.now() + 12 * H);
    const before = w.binance.reads.length;
    await run(w.refresher);
    const cutoff = snapshotCutoff(Date.now());
    // Each round's incremental read ends at its cutoff; a review read ends before it.
    const read = w.binance.reads.slice(before).filter((r) => r.end < cutoff);
    expect(read.length).toBeLessThanOrEqual(1);
    if (read[0]) reviews.push({ start: read[0].start, end: read[0].end, cutoff });
  }
  const wrap = reviews.findIndex((r, i) => i > 0 && r.end !== reviews[i - 1]!.start);
  expect(wrap).toBeGreaterThan(2);
  expect(reviews.slice(1, wrap).every((r, i) => r.end === reviews[i]!.start)).toBe(true);
  expect(reviews[wrap - 1]!.start).toBeLessThanOrEqual(reviews[wrap - 1]!.cutoff - 364 * D);
  expect(reviews[wrap]!.end).toBeGreaterThan(reviews[wrap - 1]!.end);
});
