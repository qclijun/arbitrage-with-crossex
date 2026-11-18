import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FundingHistoryCache } from '../../src/core/funding/history-cache';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { captureHistory, restoredSnapshot, type PersistedHistory } from '../../src/core/funding/history-persistence';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { openFundingHistoryStore } from '../../src/server/funding/history-store';
import { createFundingServices } from '../../src/server/funding/services';
import { lighterFundingListing, lighterHistory, lighterListing } from '../helpers/funding-lighter-fixture';
import { CUTOFF, NOW, live } from '../helpers/funding-ranking-fixture';
import { run, stubSource } from '../helpers/funding-history-stub';

const key = { venue: 'LIGHTER', contractId: 'ETH' };
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-lighter-')); vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

function refresher(cache: FundingHistoryCache, opts: { budget?: { venueRequests: number }; persist?: (s: PersistedHistory) => void } = {}) {
  const lighter = lighterHistory(CUTOFF);
  const sources = createOfficialHistorySources({ read: lighter.read, now: Date.now, context: () => ({ listing: lighterListing, rules: [] }) });
  return { lighter, refresher: createFundingHistoryRefresher({ cache, sources, legs: async () => [key], inferCadence: true, budget: opts.budget,
    ...(opts.persist ? { persist: (snapshot) => opts.persist!(captureHistory(snapshot)) } : {}) }) };
}
/** A history file holding one full Lighter year, as a previous run would leave it. */
async function seededFile(): Promise<string> {
  const file = path.join(dir, 'funding-history.sqlite');
  const store = openFundingHistoryStore(file);
  await store.load();
  let saved: PersistedHistory | null = null;
  await run(refresher(new FundingHistoryCache(), { persist: (state) => { saved = state; } }).refresher);
  await store.save(saved!);
  store.close();
  return file;
}
const window = (cache: FundingHistoryCache, days: 30 | 365) => cache.evaluate({ underlying: 'ETH', short: key, long: key, days }, Date.now())!;

it('shows a budget-cut Lighter backfill after a restart as restored, then confirms it and finishes the year', async () => {
  const file = path.join(dir, 'funding-history.sqlite');
  const store = openFundingHistoryStore(file);
  await store.load();
  let saved: PersistedHistory | null = null;
  const first = refresher(new FundingHistoryCache(), { budget: { venueRequests: 6 }, persist: (state) => { saved = state; } });
  await run(first.refresher);
  await store.save(saved!);
  store.close();

  const reopened = openFundingHistoryStore(file);
  const loaded = await reopened.load();
  reopened.close();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const cache = new FundingHistoryCache();
  cache.restore(restoredSnapshot(loaded.state));
  // The records read before the restart are shown, but nothing of them is fresh.
  expect(window(cache, 30)).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });
  expect(window(cache, 365)).toMatchObject({ coverage: 'unknown', historyEligible: false });

  vi.setSystemTime(NOW + 10 * 60_000);
  const next = refresher(cache);
  await run(next.refresher);
  expect(window(cache, 30)).toMatchObject({ historyEligible: true, short: { total: '0.00192' } });
  expect(window(cache, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.02336' } });
});

it('after a normal restart, one incremental read makes the whole saved year fresh again', async () => {
  const file = path.join(dir, 'funding-history.sqlite');
  const store = openFundingHistoryStore(file);
  await store.load();
  let saved: PersistedHistory | null = null;
  await run(refresher(new FundingHistoryCache(), { persist: (state) => { saved = state; } }).refresher);
  await store.save(saved!);
  store.close();

  const reopened = openFundingHistoryStore(file);
  const loaded = await reopened.load();
  reopened.close();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const cache = new FundingHistoryCache();
  cache.restore(restoredSnapshot(loaded.state));
  expect(window(cache, 365)).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });

  vi.setSystemTime(NOW + 10 * 60_000);
  const next = refresher(cache);
  await run(next.refresher);
  // The order book, then the newest day: no backfill re-reads the year.
  expect(next.lighter.requests.filter((r) => r.includes('fundings'))).toHaveLength(1);
  expect(window(cache, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.02336' } });
});

it('retains restored Lighter history when boot instrument discovery fails, then refreshes immediately on recovery', async () => {
  vi.spyOn(FUNDING_FEEDS, 'BINANCE').mockResolvedValue([]);
  vi.spyOn(FUNDING_FEEDS, 'LIGHTER').mockResolvedValue([]);
  const file = await seededFile();

  const lighter = lighterHistory(CUTOFF);
  const binance = stubSource('BINANCE');
  binance.source.context = async () => ({ listing: null, rules: [] });
  const sources = [
    binance.source,
    ...createOfficialHistorySources({ read: lighter.read, now: Date.now, context: () => ({ listing: lighterListing, rules: [] }) })
      .filter((s) => s.venue === 'LIGHTER'),
  ];
  let lighterCatalogReady = false;
  const store = openFundingHistoryStore(file);
  const services = createFundingServices({
    persistence: store,
    sources,
    contracts: async () => ({
      listings: [
        { ...live('BINANCE', 'ETHUSDT', 'ETH'), symbol: 'BINANCE_FUTURE_ETH_USDT' },
        ...(lighterCatalogReady ? [lighterFundingListing('ETH')] : []),
      ],
      rejected: lighterCatalogReady ? [] : [{ symbol: 'LIGHTER_FUTURE_ETH_USDC', reason: 'native-source-failed' }],
    }),
  });
  services.start();
  await vi.advanceTimersByTimeAsync(10_000);
  // Boot round finished while Lighter's instrument read failed: its restored 365d records were kept, not wiped.
  expect(window(services.funding.history, 365)).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });

  // Next 60s market poll recovers Lighter's catalog and immediately triggers the incremental refresh.
  lighterCatalogReady = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lighter.requests.filter((r) => r.includes('fundings'))).toHaveLength(1);
  expect(window(services.funding.history, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.02336' } });
  services.stop();
  store.close();
});

it('keeps restored history through repeated whole-catalog failures, then refreshes once the catalog reads', async () => {
  vi.spyOn(FUNDING_FEEDS, 'LIGHTER').mockResolvedValue([]);
  const file = await seededFile();
  const lighter = lighterHistory(CUTOFF);
  const sources = createOfficialHistorySources({ read: lighter.read, now: Date.now, context: () => ({ listing: lighterListing, rules: [] }) })
    .filter((s) => s.venue === 'LIGHTER');
  let catalogUp = false;
  const store = openFundingHistoryStore(file);
  const services = createFundingServices({
    persistence: store,
    sources,
    contracts: async () => {
      if (!catalogUp) throw new Error('catalog down');
      return { listings: [lighterFundingListing('ETH')], rejected: [] };
    },
  });
  services.start();
  // Boot and three more 60s polls with the whole catalog down: no history round may publish over the restored year.
  await vi.advanceTimersByTimeAsync(10_000 + 3 * 60_000);
  expect(lighter.requests.filter((r) => r.includes('fundings'))).toHaveLength(0);
  expect(window(services.funding.history, 365)).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });

  catalogUp = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lighter.requests.filter((r) => r.includes('fundings'))).toHaveLength(1);
  expect(window(services.funding.history, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.02336' } });
  services.stop();
  store.close();
});
