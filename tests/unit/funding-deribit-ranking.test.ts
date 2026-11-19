import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DERIBIT_HISTORY_API, GATE_ARCHIVE_API, GATE_HISTORY_API } from '../../src/core/funding/history-sources';
import { FundingHistoryCache, legKey } from '../../src/core/funding/history-cache';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { recordsLeg } from '../../src/core/funding/history-records';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { enumerateFundingCandidates, rankFundingCandidates } from '../../src/core/funding/ranking';
import { deribitFundingListing, deribitHistory, deribitListing } from '../helpers/funding-deribit-fixture';
import { gateFundingListing } from '../helpers/funding-gate-fixture';
import { nativeFundingHistories, nativeFundingListings } from '../helpers/funding-hyperliquid-fixture';
import { lighterFundingListing, lighterHistory, lighterListing } from '../helpers/funding-lighter-fixture';
import { CUTOFF, D, H, NOW, flat, historyLeg, publish } from '../helpers/funding-ranking-fixture';
import { run } from '../helpers/funding-history-stub';

const btc = { venue: 'DERIBIT', contractId: 'BTC_USDC-PERPETUAL' };
const eth = { venue: 'DERIBIT', contractId: 'ETH_USDC-PERPETUAL' };
beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

function setup(opts: Parameters<typeof deribitHistory>[1] = {}, legs = [btc]) {
  const deribit = deribitHistory(CUTOFF, opts);
  const cache = new FundingHistoryCache();
  const sources = createOfficialHistorySources({
    read: deribit.read,
    now: Date.now,
    context: (venue) => (venue === 'DERIBIT' ? { listing: deribitListing, rules: [] } : null),
  });
  const refresher = createFundingHistoryRefresher({ cache, sources, legs: async () => legs, inferCadence: true });
  return { deribit, cache, refresher };
}

const window = (cache: FundingHistoryCache, days: 7 | 30 | 90 | 180 | 365, key = btc) =>
  cache.evaluate({ underlying: 'BTC', short: key, long: key, days }, Date.now())!;

// Every 3 hours nets +0.000018 + 0 - 0.000003 = 0.000015: 56, 240, 720, 1440, 2920 cycles.
const TOTALS = { 7: '0.00084', 30: '0.0036', 90: '0.0108', 180: '0.0216', 365: '0.0438' } as const;

it('collects 365d Deribit history in bounded <=30d requests, infers 1h cadence, and proves all five windows', async () => {
  const { deribit, cache, refresher } = setup();
  const report = await run(refresher);
  expect(report.venues.DERIBIT).toMatchObject({ stopped: null, refreshed: 1 });
  // Split at 7/30/90/180/365 with 30-day cap -> 14 bounded pages, each <= 30 days (< 744 rows).
  expect(deribit.requests).toHaveLength(14);
  expect(deribit.requests.every((raw) => {
    const url = new URL(raw);
    return url.pathname === DERIBIT_HISTORY_API
      && Number(url.searchParams.get('end_timestamp')) - Number(url.searchParams.get('start_timestamp')) <= 30 * D;
  })).toBe(true);
  const cached = cache.snapshot()!.legs.get(legKey(btc))!;
  expect(cached.leg.cadence).toMatchObject({ basis: 'inferred', intervals: [1] });
  expect(cached.leg.rules.every((r) => r.everyHours === 1)).toBe(true);
  for (const days of [7, 30, 90, 180, 365] as const) {
    expect(window(cache, days)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: TOTALS[days] } });
  }
});

it('reads incrementally only when the next hour settles', async () => {
  const { deribit, refresher } = setup({}, [btc, eth]);
  await run(refresher);
  const afterBackfill = deribit.requests.length;

  vi.setSystemTime(CUTOFF + 30 * 60_000);
  expect(await run(refresher)).toMatchObject({ requests: 0 });

  deribit.settle(CUTOFF + H);
  vi.setSystemTime(CUTOFF + H + 60_000);
  const report = await run(refresher);
  expect(report.requests).toBe(2);
  expect(deribit.requests.slice(afterBackfill)).toHaveLength(2);
});

it('flags a missing hour as partial while keeping shorter windows complete', async () => {
  const dropAt = CUTOFF - 100 * D;
  const { cache, refresher } = setup({ drop: dropAt });
  await run(refresher);
  expect(window(cache, 90)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: TOTALS[90] } });
  expect(window(cache, 180)).toMatchObject({
    coverage: 'partial',
    historyEligible: false,
    netTotal: null,
    short: { missingEvents: [dropAt], total: null },
  });
});

it('keeps proved shorter windows complete when an older backfill segment fails', async () => {
  const { cache, refresher } = setup({
    fail: (url) => Number(url.searchParams.get('end_timestamp')) < CUTOFF - 180 * D,
  });
  await run(refresher);
  expect(window(cache, 180)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: TOTALS[180] } });
  expect(window(cache, 365)).toMatchObject({ historyEligible: false, short: { total: null } });
  expect(window(cache, 365).coverage).not.toBe('complete');
});

it('shows unsupported rather than missing-settlement when a window exceeds lookback bounds', async () => {
  const { cache: collected, refresher } = setup();
  await run(refresher);
  const read = collected.snapshot()!.legs.get(legKey(btc))!;
  const deribitLeg = recordsLeg(read.leg, read.records, read.cutoff).leg;
  const gateRestLeg = historyLeg('GATE', 'BTC_USDT', flat('0.00005'));
  gateRestLeg.source.api = GATE_HISTORY_API;
  const unsupportedDeribit = { ...deribitLeg, source: { ...deribitLeg.source, status: 'unsupported' as const } };

  const cache = publish([deribitLeg, gateRestLeg]);
  const res365 = cache.evaluate({
    underlying: 'BTC',
    short: btc,
    long: { venue: 'GATE', contractId: 'BTC_USDT' },
    days: 365,
  }, Date.now())!;
  expect(res365).toMatchObject({ coverage: 'unsupported', historyEligible: false, netTotal: null });
  expect(res365.long.reasons).toEqual(['historical-source-unsupported']);
  expect(res365.long.reasons).not.toContain('missing-settlement');

  const selfCache = publish([unsupportedDeribit]);
  const selfRes = selfCache.evaluate({ underlying: 'BTC', short: btc, long: btc, days: 365 }, Date.now())!;
  expect(selfRes).toMatchObject({ coverage: 'unsupported', historyEligible: false });
  expect(selfRes.short.reasons).toEqual(['historical-source-unsupported']);
  expect(selfRes.short.reasons).not.toContain('missing-settlement');
});

it('ranks Deribit 1h history against 8h CEXes, 1h HL (estimate) and 1h Lighter (same index/USDC basis)', async () => {
  const { cache: collected, refresher } = setup();
  await run(refresher);
  const dRead = collected.snapshot()!.legs.get(legKey(btc))!;

  const lighter = lighterHistory(CUTOFF);
  const lighterCache = new FundingHistoryCache();
  await run(createFundingHistoryRefresher({
    cache: lighterCache,
    sources: createOfficialHistorySources({
      read: lighter.read,
      now: Date.now,
      context: (venue) => (venue === 'LIGHTER' ? { listing: lighterListing, rules: [] } : null),
    }),
    legs: async () => [{ venue: 'LIGHTER', contractId: 'BTC' }],
    inferCadence: true,
  }));
  const lRead = lighterCache.snapshot()!.legs.get(legKey({ venue: 'LIGHTER', contractId: 'BTC' }))!;

  const gateLeg = historyLeg('GATE', 'BTC_USDT', flat('0.00002'));
  gateLeg.source.api = GATE_ARCHIVE_API;
  const cache = publish([
    recordsLeg(dRead.leg, dRead.records, dRead.cutoff).leg,
    recordsLeg(lRead.leg, lRead.records, lRead.cutoff).leg,
    gateLeg,
    ...nativeFundingHistories('BTC'),
  ]);
  const { candidates } = enumerateFundingCandidates([
    ...nativeFundingListings('BTC'),
    gateFundingListing('BTC'),
    lighterFundingListing('BTC'),
    deribitFundingListing('BTC'),
  ]);
  const id = (short: string, long: string) => candidates.find((c) => c.short.venue === short && c.long.venue === long)!.id;

  const deribitPairs = candidates.filter((c) => c.short.venue === 'DERIBIT' || c.long.venue === 'DERIBIT');
  expect(deribitPairs).toHaveLength(12);
  expect(candidates.find((c) => c.short.venue === 'DERIBIT' && c.long.venue === 'BINANCE')?.rateEstimate).toEqual({
    short: { price: 'index', settlement: 'USDC' },
    long: { price: 'mark', settlement: 'USDT' },
  });
  // Deribit and Lighter share index / USDC basis -> exact comparison, not a rateEstimate.
  expect(candidates.find((c) => c.short.venue === 'DERIBIT' && c.long.venue === 'LIGHTER')).not.toHaveProperty('rateEstimate');

  for (const days of [7, 30, 90, 180, 365] as const) {
    const page = rankFundingCandidates({ candidates, history: cache, now: Date.now(), days, filter: { venues: ['DERIBIT'] } });
    expect(page.rows).toHaveLength(12);
    expect(page.rows.every((r) => r.rank !== null), `days ${days}`).toBe(true);
  }

  // 7d: Deribit 0.00084; Lighter 0.000448; Gate 21*0.00002 = 0.00042; Binance 21*0.00008 = 0.00168;
  // OKX 21*0.0001 = 0.0021; Bybit 21*0.00016 = 0.00336; HL 168*0.00002 = 0.00336.
  const positive = rankFundingCandidates({
    candidates,
    history: cache,
    now: Date.now(),
    days: 7,
    filter: { venues: ['DERIBIT'], positiveOnly: true },
  });
  expect(positive.rows.find((r) => r.candidate.id === id('BINANCE', 'DERIBIT'))?.windows[0]).toMatchObject({ netTotal: '0.00084' });
  expect(positive.rows.find((r) => r.candidate.id === id('DERIBIT', 'LIGHTER'))?.windows[0]).toMatchObject({ netTotal: '0.000392' });
  expect(positive.rows.find((r) => r.candidate.id === id('DERIBIT', 'GATE'))?.windows[0]).toMatchObject({ netTotal: '0.00042' });
  expect(positive.rows.map((r) => r.candidate.id)).not.toContain(id('DERIBIT', 'BINANCE'));
});
