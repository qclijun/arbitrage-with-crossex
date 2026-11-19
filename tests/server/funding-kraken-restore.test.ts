import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { FundingHistoryCache } from '../../src/core/funding/history-cache';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { captureHistory, restoredSnapshot, type PersistedHistory } from '../../src/core/funding/history-persistence';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { openFundingHistoryStore } from '../../src/server/funding/history-store';
import { createFundingServices } from '../../src/server/funding/services';
import { krakenFundingListing, krakenHistory, krakenListing } from '../helpers/funding-kraken-fixture';
import { CUTOFF, NOW, live } from '../helpers/funding-ranking-fixture';
import { run, stubSource } from '../helpers/funding-history-stub';

const key = { venue: 'KRAKEN', contractId: 'PF_XBTUSD' };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-kraken-'));
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function refresher(
  cache: FundingHistoryCache,
  opts: { budget?: { venueRequests: number }; persist?: (s: PersistedHistory) => void } = {},
) {
  const kraken = krakenHistory(CUTOFF);
  const sources = createOfficialHistorySources({
    read: kraken.read,
    now: Date.now,
    context: () => ({ listing: krakenListing, rules: [] }),
  });
  return {
    kraken,
    refresher: createFundingHistoryRefresher({
      cache,
      sources,
      legs: async () => [key],
      inferCadence: true,
      budget: opts.budget,
      ...(opts.persist ? { persist: (snapshot) => opts.persist!(captureHistory(snapshot)) } : {}),
    }),
  };
}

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

const window = (cache: FundingHistoryCache, days: 30 | 365) =>
  cache.evaluate({ underlying: 'BTC', short: key, long: key, days }, Date.now())!;

it('restores a budget-cut Kraken backfill as observation-only across restart, then finishes the 365d year', async () => {
  const file = path.join(dir, 'funding-history.sqlite');
  const store = openFundingHistoryStore(file);
  await store.load();
  let saved: PersistedHistory | null = null;
  const first = refresher(new FundingHistoryCache(), { budget: { venueRequests: 2 }, persist: (state) => { saved = state; } });
  await run(first.refresher);
  await store.save(saved!);
  store.close();

  const reopened = openFundingHistoryStore(file);
  const loaded = await reopened.load();
  reopened.close();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const cache = new FundingHistoryCache();
  cache.restore(restoredSnapshot(loaded.state));
  expect(window(cache, 30)).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });
  expect(window(cache, 365)).toMatchObject({ coverage: 'unknown', historyEligible: false });

  vi.setSystemTime(NOW + 10 * 60_000);
  const next = refresher(cache);
  await run(next.refresher);
  expect(window(cache, 30)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.00432' } });
  expect(window(cache, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.05256' } });
});

it('after a normal restart, one incremental read makes the saved Kraken 365d year fresh again', async () => {
  const file = await seededFile();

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
  expect(next.kraken.requests).toHaveLength(1);
  expect(window(cache, 365)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: '0.05256' } });
});

it('retains restored Kraken history when boot catalog discovery fails, then refreshes on recovery', async () => {
  vi.spyOn(FUNDING_FEEDS, 'BINANCE').mockResolvedValue([]);
  vi.spyOn(FUNDING_FEEDS, 'KRAKEN').mockResolvedValue([]);
  const file = await seededFile();

  const kraken = krakenHistory(CUTOFF);
  const binance = stubSource('BINANCE');
  binance.source.context = async () => ({ listing: null, rules: [] });
  const sources = [
    binance.source,
    ...createOfficialHistorySources({ read: kraken.read, now: Date.now, context: () => ({ listing: krakenListing, rules: [] }) })
      .filter((s) => s.venue === 'KRAKEN'),
  ];
  let krakenReady = false;
  const store = openFundingHistoryStore(file);
  const services = createFundingServices({
    persistence: store,
    sources,
    contracts: async () => ({
      listings: [
        { ...live('BINANCE', 'BTCUSDT', 'BTC'), symbol: 'BINANCE_FUTURE_BTC_USDT' },
        ...(krakenReady ? [krakenFundingListing('BTC')] : []),
      ],
      rejected: krakenReady ? [] : [{ symbol: 'KRAKEN_FUTURE_BTC_USD', reason: 'native-source-failed' }],
    }),
  });
  services.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(window(services.funding.history, 365)).toMatchObject({
    coverage: 'complete',
    historyEligible: false,
    short: { restored: true },
  });
  expect(kraken.requests).toHaveLength(0);

  krakenReady = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kraken.requests).toHaveLength(1);
  expect(window(services.funding.history, 365)).toMatchObject({
    coverage: 'complete',
    historyEligible: true,
    short: { total: '0.05256' },
  });
  services.stop();
  store.close();
});
