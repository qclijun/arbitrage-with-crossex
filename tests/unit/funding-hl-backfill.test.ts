import { afterEach, expect, it, vi } from 'vitest';
import { hlBackfillWorld } from '../helpers/funding-hl-backfill-fixture';
import { snapshotCutoff } from '../../src/core/funding/history';
import { D, H, run } from '../helpers/funding-history-stub';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('refreshes both BTC/ETH recent windows before spending the production quota on long history', async () => {
  const w = hlBackfillWorld();
  const report = await run(w.services);
  expect(report.requests).toBeLessThanOrEqual(80);
  expect(w.result('BTC', 7)).toMatchObject({ coverage: 'complete', historyEligible: true });
  expect(w.result('ETH', 7)).toMatchObject({ coverage: 'complete', historyEligible: true });
  expect(w.calls.slice(0, 4).map((c) => c.coin)).toEqual(['BTC', 'BTC', 'ETH', 'ETH']);
});

it('resumes interrupted pages across rounds until both contracts cover all five windows', async () => {
  const w = hlBackfillWorld();
  for (let round = 0; round < 6; round += 1) {
    const report = await run(w.services);
    expect(report.requests).toBeLessThanOrEqual(80);
    expect(w.result('BTC', 7)?.historyEligible).toBe(true);
    expect(w.result('ETH', 7)?.historyEligible).toBe(true);
  }
  for (const coin of ['BTC', 'ETH']) for (const days of [7, 30, 90, 180, 365] as const) {
    expect(w.result(coin, days), `${coin}/${days}d`).toMatchObject({ coverage: 'complete' });
  }
});

it.each(['timeout', 'rate-limited'] as const)('keeps long windows at the new cutoff when %s hits every read older than a week', async (failure) => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  const old = w.result('BTC', 365)!;
  const cutoff = snapshotCutoff(Date.now()) + H;
  vi.setSystemTime(cutoff + 60_000);
  w.control.failure = failure;
  w.control.failBefore = cutoff - 7 * D;
  const report = await run(w.services);
  // Each leg reads only from a day before its newest record, so nothing older is needed.
  expect(report.requests).toBeLessThanOrEqual(4);
  for (const coin of ['BTC', 'ETH']) {
    expect(w.result(coin, 7)).toMatchObject({ cutoff, coverage: 'complete', historyEligible: true });
    expect(w.result(coin, 365)).toMatchObject({ cutoff, coverage: 'complete', historyEligible: true,
      short: { lastAttempt: { outcome: 'success' } } });
  }
  expect(w.result('BTC', 365)!.short.verifiedAt).toBeGreaterThan(old.short.verifiedAt!);
});

it('restarts a backfill job whose page keeps failing on its content, so the long windows still complete', async () => {
  const w = hlBackfillWorld();
  const first = snapshotCutoff(Date.now());
  w.control.corrupt = (range) => range.start === first - 365 * D;
  for (let round = 0; round < 30 && w.result('BTC', 365)?.coverage !== 'complete'; round += 1) {
    await run(w.services);
    vi.setSystemTime(Date.now() + H);
  }
  expect(w.result('BTC', 365)).toMatchObject({ coverage: 'complete' });
  expect(w.result('BTC', 365)!.cutoff).toBeGreaterThan(first);
}, 30_000);

it('keeps newly returned and retained conflicting rates quarantined after a cutoff change', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  vi.setSystemTime(snapshotCutoff(Date.now()) + H + 60_000);
  w.control.revised = true;
  await run(w.services);
  for (const coin of ['BTC', 'ETH']) for (const days of [7, 365] as const) {
    const result = w.result(coin, days)!;
    expect(result.coverage).toBe('unknown');
    expect(result.short.reasons).toContain('settlement-conflict');
    expect(result.netTotal).toBeNull();
  }
});

it('does not refresh evidence timestamps when rate limits prevent even the recent reads', async () => {
  const w = hlBackfillWorld();
  await run(w.services);
  const old = w.result('BTC', 7)!;
  vi.setSystemTime(snapshotCutoff(Date.now()) + H + 60_000);
  w.control.failure = 'rate-limited';
  await run(w.services);
  expect(w.result('BTC', 7)).toMatchObject({ cutoff: old.cutoff, historyEligible: false,
    short: { verifiedAt: old.short.verifiedAt, observedAt: old.short.observedAt,
      lastAttempt: { reason: 'rate-limited' } } });
});

it('quarantines a revised older rate when the rolling review reads it, keeping the recent windows eligible', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  w.control.reviseBefore = snapshotCutoff(Date.now()) - 7 * D;
  // Two review intervals: each leg re-reads its newest week, then the 20 days before it, which hold revised rates.
  for (let i = 0; i < 2; i += 1) {
    vi.setSystemTime(snapshotCutoff(Date.now()) + 13 * H + 60_000);
    await run(w.services);
  }
  for (const coin of ['BTC', 'ETH']) {
    expect(w.result(coin, 30)!.short.reasons).toContain('settlement-conflict');
    expect(w.result(coin, 7)?.historyEligible).toBe(true);
  }
});

it('reads a leg again after a clock rollback rather than treating later-hour records as current evidence', async () => {
  const w = hlBackfillWorld();
  await run(w.services);
  const cutoff = snapshotCutoff(Date.now()) - H;
  vi.setSystemTime(cutoff + 60_000);
  await run(w.services);
  for (const coin of ['BTC', 'ETH']) expect(w.result(coin, 7)).toMatchObject({ cutoff, historyEligible: true });
});

it('preserves conflicts from a returned recent page even when no new segment completes', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  const old = new Map(['BTC', 'ETH'].map((coin) => [coin, w.result(coin, 365)!]));
  const before = w.calls.length;
  vi.setSystemTime(snapshotCutoff(Date.now()) + H + 60_000);
  w.control.revised = true;
  w.control.failure = 'rate-limited';
  w.control.allowBeforeFailure = 1;
  await run(w.services);
  const coin = w.calls[before]!.coin;
  const result = w.result(coin, 365)!;
  expect(result.short.reasons).toContain('settlement-conflict');
  // The incremental read landed, so it proves the window end even though its rates conflict.
  expect(result.short.verifiedAt).toBeGreaterThan(old.get(coin)!.short.verifiedAt!);
  expect(result.netTotal).toBeNull();
});

it('publishes a new hour as soon as its due reads land, before the round spends minutes on backfill', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  const cutoff = snapshotCutoff(Date.now()) + H;
  vi.setSystemTime(cutoff + 60_000);
  const cache = w.services.funding.history;
  const publish = cache.publish.bind(cache);
  const published: Array<{ cutoff: number; report: boolean; fresh7d: boolean | undefined; calls: number }> = [];
  vi.spyOn(cache, 'publish').mockImplementation((snapshot, report) => {
    publish(snapshot, report);
    if (snapshot) published.push({ cutoff: snapshot.cutoff, report: report !== undefined,
      fresh7d: w.result('BTC', 7)?.historyEligible, calls: w.calls.length });
  });
  await run(w.services);
  expect(published).toMatchObject([{ cutoff, report: false, fresh7d: true }, { cutoff, report: true, fresh7d: true }]);
});

it('publishes a newly listed leg once its 30d lands, before backfilling its year', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  w.control.coins = ['BTC', 'ETH', 'SOL'];
  const cache = w.services.funding.history;
  const publish = cache.publish.bind(cache);
  const published: Array<{ report: boolean; sol30: string | undefined; sol365: string | undefined }> = [];
  vi.spyOn(cache, 'publish').mockImplementation((snapshot, report) => {
    publish(snapshot, report);
    if (snapshot) published.push({ report: report !== undefined, sol30: w.result('SOL', 30)?.coverage, sol365: w.result('SOL', 365)?.coverage });
  });
  // Same hour, so only the newly listed leg can publish early.
  await run(w.services);
  expect(published[0]).toMatchObject({ report: false, sol30: 'complete' });
  expect(published[0]!.sol365).not.toBe('complete');
  expect(published.at(-1)).toMatchObject({ report: true });
});
