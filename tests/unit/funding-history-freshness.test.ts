/**
 * Ticket 04: freshness is "the records reach the newest settlement", snapshots
 * only move when records do, and a restart needs one incremental read per leg.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { FundingHistoryCache, legKey, type CachedHistoryLeg } from '../../src/core/funding/history-cache';
import { captureHistory, restoredSnapshot } from '../../src/core/funding/history-persistence';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { recordsFromReads } from '../../src/core/funding/history-records';
import { snapshotCutoff } from '../../src/core/funding/history';
import { CUTOFF as C, D, H, M, flat, historyLeg } from '../helpers/funding-ranking-fixture';
import { BTC, T, pair, run, setup } from '../helpers/funding-history-stub';

afterEach(() => { vi.useRealTimers(); });

/** One read of (start, end] made at `cutoff`, verified at `at`. */
function read(venue: 'BINANCE' | 'BYBIT', start: number, end: number, cutoff: number, at: number): CachedHistoryLeg['leg'] {
  const base = historyLeg(venue, 'BTCUSDT', flat('0.0001'));
  return { ...base, observedAt: at, verifiedAt: at,
    events: base.events.filter((event) => event.settledAt > start && event.settledAt <= end),
    pages: { ...base.pages, rangeStart: start, rangeEnd: end,
      pages: [{ ...base.pages.pages[0]!, request: `read ${start}-${end}@${at}` }] } };
}

function published(cutoff: number, legs: Array<{ key: { venue: string; contractId: string }; cached: CachedHistoryLeg }>) {
  const cache = new FundingHistoryCache();
  cache.publish({ id: 'snap-diff', cutoff, publishedAt: cutoff + M, legs: new Map(legs.map((l) => [legKey(l.key), l.cached])) });
  return cache;
}

it('admits an open when each leg reaches the cutoff from its own read', () => {
  vi.useFakeTimers({ now: C + 3 * H + M });
  // Binance read at 00:00, Bybit at 03:00: different reads, both cover 03:00 because
  // the next 8-hour settlement is at 08:00.
  const binance = read('BINANCE', C - 365 * D, C, C, C + M);
  const bybit = read('BYBIT', C - 365 * D, C + 3 * H, C + 3 * H, C + 3 * H + M);
  const cache = published(C + 3 * H, [
    { key: BTC.binance, cached: { cutoff: C, leg: binance, records: recordsFromReads([{ cutoff: C, leg: binance }]) } },
    { key: BTC.bybit, cached: { cutoff: C + 3 * H, leg: bybit, records: recordsFromReads([{ cutoff: C + 3 * H, leg: bybit }]) } },
  ]);
  const result = cache.evaluate(pair(7), Date.now())!;
  expect(result).toMatchObject({ cutoff: C + 3 * H, coverage: 'complete', fresh: true, historyEligible: true });
  expect(cache.recheck({ snapshotId: 'snap-diff', ...pair(7) }, Date.now())).toMatchObject({ admitted: true });
});

it('refuses an open when a round went offline and the current cutoff is not covered', async () => {
  vi.useFakeTimers({ now: T + M });
  let offline = false;
  const fail = () => (offline ? 'error' as const : null);
  const w = setup({ binance: { fail }, bybit: { fail } });
  await run(w.refresher);
  expect(w.cache.recheck({ snapshotId: w.cache.view(Date.now()).snapshotId!, ...pair() }, Date.now()))
    .toMatchObject({ admitted: true });

  // 16:00 settles; both venues are unreachable, so every leg keeps its 10:00 records.
  offline = true;
  vi.setSystemTime(T + 6 * H + M);
  await run(w.refresher);
  const view = w.cache.view(Date.now());
  expect(view).toMatchObject({ cutoff: T + 6 * H, cutoffBehind: false });
  const stale = w.cache.evaluate(pair(), Date.now())!;
  expect(stale).toMatchObject({ cutoff: T, coverage: 'complete', fresh: false, historyEligible: false });
  expect(stale.cutoff).toBeLessThan(snapshotCutoff(Date.now()));
  expect(w.cache.recheck({ snapshotId: view.snapshotId!, ...pair() }, Date.now()))
    .toMatchObject({ admitted: false, reason: 'history-ineligible' });
});

it('keeps the snapshot and the preview bound to it when a round changes no records', async () => {
  vi.useFakeTimers({ now: T + M });
  // Review on every round: each one re-reads a proven segment and returns the same records.
  const w = setup({ budget: { reviewEveryMs: 0 } });
  await run(w.refresher);
  const snapshotId = w.cache.view(Date.now()).snapshotId!;
  const preview = w.cache.recheck({ snapshotId, ...pair() }, Date.now());
  expect(preview).toMatchObject({ admitted: true });

  const before = w.binance.calls.length + w.bybit.calls.length;
  vi.setSystemTime(T + 2 * M);
  const report = await run(w.refresher);
  expect(w.binance.calls.length + w.bybit.calls.length).toBeGreaterThan(before);
  expect(report).toMatchObject({ outcome: 'unchanged' });
  expect(w.cache.view(Date.now()).snapshotId).toBe(snapshotId);
  expect(w.cache.recheck({ snapshotId, ...pair() }, Date.now())).toMatchObject({ admitted: true });
});

it('refuses an open after a restart until one incremental read per leg, then admits it', async () => {
  vi.useFakeTimers({ now: T + M });
  const first = setup();
  await run(first.refresher);
  const saved = captureHistory(first.cache.snapshot()!);

  const cache = new FundingHistoryCache();
  // What the cache file reads back: every record kept, only the newest read marked restored.
  const legs = new Map([...saved.snapshot.legs].map(([key, cached]) => [key, { ...cached,
    records: { ...cached.records, head: { ...cached.records.head!, restored: true as const } } }]));
  cache.restore(restoredSnapshot({ snapshot: { ...saved.snapshot, legs }, savedAt: Date.now() }));
  const restoredId = cache.view(Date.now()).snapshotId!;
  // The saved year is still shown, but nothing of it is fresh until this process reads it.
  expect(cache.evaluate(pair(365), Date.now())!.coverage).toBe('complete');
  expect(cache.recheck({ snapshotId: restoredId, ...pair(365) }, Date.now()))
    .toMatchObject({ admitted: false, reason: 'history-restored' });

  const next = createFundingHistoryRefresher({ cache, sources: [first.binance.source, first.bybit.source],
    legs: async () => [BTC.binance, BTC.bybit] });
  await run(next);
  // One incremental read per leg: the whole saved year is fresh again, no backfill.
  expect(cache.view(Date.now()).snapshotId).not.toBe(restoredId);
  expect(cache.evaluate(pair(365), Date.now())).toMatchObject({ coverage: 'complete', fresh: true });
  expect(cache.recheck({ snapshotId: cache.view(Date.now()).snapshotId!, ...pair(365) }, Date.now()))
    .toMatchObject({ admitted: true });
});
