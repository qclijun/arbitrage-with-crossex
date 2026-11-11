/**
 * Ticket 05: a format-1 cache is imported as restored records, long windows stay
 * visible but unopenable, and the early confirmation reads clear that state.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { openFundingHistoryStore, HISTORY_CACHE_FORMAT } from '../../src/server/funding/history-store';
import { FundingHistoryCache } from '../../src/core/funding/history-cache';
import { captureHistory, restoredSnapshot } from '../../src/core/funding/history-persistence';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import type { FundingHistoryLeg, SettledFundingEvent } from '../../src/core/funding/history';
import { userVersionOf, writeV1File } from '../helpers/funding-history-v1';
import { BTC, D, H, M, T, pair, run, stubSource } from '../helpers/funding-history-stub';

const HOURS = 8 * H;

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-migrate-')); file = path.join(dir, 'funding-history.sqlite'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

const API = { BINANCE: '/fapi/v1/fundingRate', BYBIT: '/v5/market/funding/history' };
const rate = { BINANCE: '0.0001', BYBIT: '-0.0001' };

/** A finished v1 leg: 30 days of 8-hour settlements, read once at `T`. */
function v1Leg(venue: 'BINANCE' | 'BYBIT', start: number): FundingHistoryLeg {
  const events: SettledFundingEvent[] = [];
  for (let t = Math.floor(start / HOURS) * HOURS + HOURS; t <= T; t += HOURS) {
    events.push({ settledAt: t, rate: rate[venue], intervalHours: 8, status: 'settled', kind: 'regular',
      evidence: `GET ${API[venue]}?end=${t}#hash${t}` });
  }
  return {
    venue, contractId: 'BTCUSDT',
    cadence: { basis: 'provided', intervals: [8], samples: events.length },
    source: { kind: 'settled-history', api: API[venue], version: 'official-v1', status: 'verified' },
    observedAt: T + M, verifiedAt: T + M, lastAttempt: { at: T + M, outcome: 'success' },
    listing: { at: 0, evidence: `${venue}/BTCUSDT/listing` },
    pages: { complete: true, rangeStart: start, rangeEnd: T, termination: 'range-done',
      pages: [{ request: 'GET history', firstAt: events[0]!.settledAt, lastAt: T, count: events.length, cursor: null, rawHash: `hash-${venue}` }] },
    rules: [{ from: 0, until: T + 30 * D, everyHours: 8, anchor: 0, evidence: 'reviewed-8h' }],
    events,
  };
}


it('imports a format-1 file as restored records, then the early confirmation reads admit an open', async () => {
  vi.useFakeTimers({ now: T + M });
  writeV1File(file, [v1Leg('BINANCE', T - 30 * D), v1Leg('BYBIT', T - 30 * D)], T);
  const store = openFundingHistoryStore(file);
  const loaded = await store.load();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  // The file is rebuilt in the current format as soon as it is read.
  expect(userVersionOf(file)).toBe(HISTORY_CACHE_FORMAT);

  const cache = new FundingHistoryCache();
  cache.restore(restoredSnapshot(loaded.state));
  const restoredId = cache.view(Date.now()).snapshotId!;
  const before = cache.evaluate(pair(30), Date.now())!;
  // The imported window keeps its figure, but nothing imported is fresh or openable.
  expect(before).toMatchObject({ coverage: 'complete', fresh: false, historyEligible: false, netTotal: '0.018',
    short: { total: '0.009', restored: true }, long: { total: '-0.009', restored: true } });
  expect(cache.recheck({ snapshotId: restoredId, ...pair(30) }, Date.now()))
    .toMatchObject({ admitted: false, reason: 'history-restored' });

  const binance = stubSource('BINANCE');
  const bybit = stubSource('BYBIT');
  const refresher = createFundingHistoryRefresher({ cache, sources: [binance.source, bybit.source],
    legs: async () => [BTC.binance, BTC.bybit] });
  expect((await run(refresher)).outcome).toBe('published');

  const after = cache.evaluate(pair(30), Date.now())!;
  expect(after).toMatchObject({ coverage: 'complete', fresh: true, historyEligible: true, netTotal: '0.018' });
  expect(after.short.restored).toBeUndefined();
  expect(cache.recheck({ snapshotId: cache.view(Date.now()).snapshotId!, ...pair(30) }, Date.now()))
    .toMatchObject({ admitted: true });

  // The confirmed records are saved live; a later restart keeps them verified and only the head restored.
  const saved = captureHistory(cache.snapshot()!);
  await store.save(saved);
  store.close();
  const reopened = openFundingHistoryStore(file);
  const again = await reopened.load();
  reopened.close();
  if (again.outcome !== 'restored') throw new Error(again.outcome);
  const leg = again.state.snapshot.legs.get(cache.snapshot()!.legs.keys().next().value!)!;
  expect([...leg.records.records.values()].flat().every((record) => record.restored !== true)).toBe(true);
  expect(leg.records.confirmed.length).toBeGreaterThan(0);
  expect(leg.records.head!.restored).toBe(true);
});
