import { afterEach, expect, it, vi } from 'vitest';
import { boardWorld, type BoardWorld } from '../helpers/funding-board-fixture';
import { hlBackfillWorld } from '../helpers/funding-hl-backfill-fixture';
import { nativeFundingListings } from '../helpers/funding-hyperliquid-fixture';
import { D, H, run } from '../helpers/funding-history-stub';
import { snapshotCutoff } from '../../src/core/funding/history';
import { HOST } from './helpers/gate-nock';

let app: BoardWorld | undefined;
afterEach(async () => { await app?.app.close(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('serves every window at the new cutoff from the records, from memory only', async () => {
  const w = hlBackfillWorld();
  for (let i = 0; i < 6; i += 1) await run(w.services);
  const old = w.result('BTC', 365)!;
  const cutoff = snapshotCutoff(Date.now()) + H;
  vi.setSystemTime(cutoff + 60_000);
  // Reads older than a week time out; the hour needs none of them.
  w.control.failure = 'timeout';
  w.control.failBefore = cutoff - 7 * D;
  await run(w.services);
  app = await boardWorld({ history: w.services.funding.history,
    listings: [...nativeFundingListings('BTC'), ...nativeFundingListings('ETH')].filter((l) => l.venue === 'HYPERLIQUID') });
  app.clock.t = Date.now();
  const before = w.calls.length;
  for (let i = 0; i < 2; i += 1) {
    const response = await app.app.inject({ method: 'GET', url: '/api/funding/settlements?venue=HYPERLIQUID', headers: HOST });
    expect(response.statusCode).toBe(200);
    for (const row of response.json().data.rows) {
      for (const window of row.windows) expect(window).toMatchObject({ cutoff, coverage: 'complete', fresh: true });
      expect(row.windows[4].verifiedAt).toBeGreaterThan(old.short.verifiedAt!);
      expect(row.windows[4].reasons).not.toContain('history-cutoff-behind');
      expect(row.lastAttempt).toMatchObject({ outcome: 'success' });
      expect(row.backfill).toBeUndefined();
    }
  }
  expect(w.calls).toHaveLength(before);
});
