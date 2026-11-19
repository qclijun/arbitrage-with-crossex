import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KRAKEN_HISTORY_API, GATE_ARCHIVE_API, GATE_HISTORY_API } from '../../src/core/funding/history-sources';
import { FundingHistoryCache, legKey } from '../../src/core/funding/history-cache';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { recordsLeg } from '../../src/core/funding/history-records';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { enumerateFundingCandidates, rankFundingCandidates } from '../../src/core/funding/ranking';
import { gateFundingListing } from '../helpers/funding-gate-fixture';
import { nativeFundingHistories, nativeFundingListings } from '../helpers/funding-hyperliquid-fixture';
import { krakenFundingListing, krakenHistory, krakenListing } from '../helpers/funding-kraken-fixture';
import { CUTOFF, D, H, NOW, flat, historyLeg, publish } from '../helpers/funding-ranking-fixture';
import { run } from '../helpers/funding-history-stub';

const btc = { venue: 'KRAKEN', contractId: 'PF_XBTUSD' };
const eth = { venue: 'KRAKEN', contractId: 'PF_ETHUSD' };
beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

function setup(opts: Parameters<typeof krakenHistory>[1] = {}, legs = [btc]) {
  const kraken = krakenHistory(CUTOFF, opts);
  const cache = new FundingHistoryCache();
  const sources = createOfficialHistorySources({
    read: kraken.read,
    now: Date.now,
    context: (venue) => (venue === 'KRAKEN' ? { listing: krakenListing, rules: [] } : null),
  });
  const refresher = createFundingHistoryRefresher({ cache, sources, legs: async () => legs, inferCadence: true });
  return { kraken, cache, refresher };
}

const window = (cache: FundingHistoryCache, days: 7 | 30 | 90 | 180 | 365, key = btc) =>
  cache.evaluate({ underlying: 'BTC', short: key, long: key, days }, Date.now())!;

// Every 3 hours nets +0.000024 + 0 - 0.000006 = 0.000018: 56, 240, 720, 1440, 2920 cycles.
const TOTALS = { 7: '0.001008', 30: '0.00432', 90: '0.01296', 180: '0.02592', 365: '0.05256' } as const;

it('collects 365d Kraken history, infers 1h cadence from settled times, and proves all five windows', async () => {
  const { kraken, cache, refresher } = setup();
  const report = await run(refresher);
  expect(report.venues.KRAKEN).toMatchObject({ stopped: null, refreshed: 1 });
  expect(kraken.requests.every((r) => r.includes(KRAKEN_HISTORY_API) && r.includes('PF_XBTUSD'))).toBe(true);
  const cached = cache.snapshot()!.legs.get(legKey(btc))!;
  expect(cached.leg.cadence).toMatchObject({ basis: 'inferred', intervals: [1] });
  expect(cached.leg.rules.every((r) => r.everyHours === 1)).toBe(true);
  for (const days of [7, 30, 90, 180, 365] as const) {
    expect(window(cache, days)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: TOTALS[days] } });
  }
});

it('reads incrementally only when the next hour settles', async () => {
  const { kraken, refresher } = setup({}, [btc, eth]);
  await run(refresher);
  const afterBackfill = kraken.requests.length;

  // Mid-hour: no settlement due, zero requests sent.
  vi.setSystemTime(CUTOFF + 30 * 60_000);
  expect(await run(refresher)).toMatchObject({ requests: 0 });

  // After next hourly settlement: one request per watched leg.
  kraken.settle(CUTOFF + H);
  vi.setSystemTime(CUTOFF + H + 60_000);
  const report = await run(refresher);
  expect(report.requests).toBe(2);
  expect(kraken.requests.slice(afterBackfill)).toHaveLength(2);
});

it('flags a missing settlement as partial while preserving complete shorter windows', async () => {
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

it('keeps proved shorter windows complete when an older backfill read fails', async () => {
  let calls = 0;
  const { cache, refresher } = setup({ fail: () => { calls += 1; return calls > 2; } });
  await run(refresher);
  expect(window(cache, 30)).toMatchObject({ coverage: 'complete', historyEligible: true, short: { total: TOTALS[30] } });
  expect(window(cache, 90)).toMatchObject({ historyEligible: false, short: { total: null } });
  expect(window(cache, 90).coverage).not.toBe('complete');
});

it('shows unsupported rather than missing-settlement when a window exceeds lookback bounds', async () => {
  const { cache: collected, refresher } = setup();
  await run(refresher);
  const read = collected.snapshot()!.legs.get(legKey(btc))!;
  const krakenLeg = recordsLeg(read.leg, read.records, read.cutoff).leg;
  const gateRestLeg = historyLeg('GATE', 'BTC_USDT', flat('0.00005'));
  gateRestLeg.source.api = GATE_HISTORY_API;
  const unsupportedKraken = { ...krakenLeg, source: { ...krakenLeg.source, status: 'unsupported' as const } };

  const cache = publish([krakenLeg, gateRestLeg]);
  const res365 = cache.evaluate({
    underlying: 'BTC',
    short: { venue: 'KRAKEN', contractId: 'PF_XBTUSD' },
    long: { venue: 'GATE', contractId: 'BTC_USDT' },
    days: 365,
  }, Date.now())!;
  expect(res365).toMatchObject({ coverage: 'unsupported', historyEligible: false, netTotal: null });
  expect(res365.long.reasons).toEqual(['historical-source-unsupported']);
  expect(res365.long.reasons).not.toContain('missing-settlement');

  const legOnlyCache = publish([unsupportedKraken]);
  const selfRes = legOnlyCache.evaluate({
    underlying: 'BTC',
    short: { venue: 'KRAKEN', contractId: 'PF_XBTUSD' },
    long: { venue: 'KRAKEN', contractId: 'PF_XBTUSD' },
    days: 365,
  }, Date.now())!;
  expect(selfRes).toMatchObject({ coverage: 'unsupported', historyEligible: false });
  expect(selfRes.short.reasons).toEqual(['historical-source-unsupported']);
  expect(selfRes.short.reasons).not.toContain('missing-settlement');
});

it('ranks Kraken 1h history against 8h CEXes and 1h HL across all five windows as rate estimates', async () => {
  const { cache: collected, refresher } = setup();
  await run(refresher);
  const read = collected.snapshot()!.legs.get(legKey(btc))!;
  const gateLeg = historyLeg('GATE', 'BTC_USDT', flat('0.00002'));
  gateLeg.source.api = GATE_ARCHIVE_API;
  const cache = publish([recordsLeg(read.leg, read.records, read.cutoff).leg, gateLeg, ...nativeFundingHistories('BTC')]);
  const { candidates } = enumerateFundingCandidates([...nativeFundingListings('BTC'), gateFundingListing('BTC'), krakenFundingListing('BTC')]);
  const id = (short: string, long: string) => candidates.find((c) => c.short.venue === short && c.long.venue === long)!.id;

  const krakenPairs = candidates.filter((c) => c.short.venue === 'KRAKEN' || c.long.venue === 'KRAKEN');
  expect(krakenPairs).toHaveLength(10);
  expect(krakenPairs.every((c) => c.rateEstimate)).toBe(true);
  expect(krakenPairs.find((c) => c.short.venue === 'KRAKEN' && c.long.venue === 'BINANCE')?.rateEstimate).toEqual({
    short: { price: 'index', settlement: 'USD' },
    long: { price: 'mark', settlement: 'USDT' },
  });

  for (const days of [7, 30, 90, 180, 365] as const) {
    const page = rankFundingCandidates({ candidates, history: cache, now: Date.now(), days, filter: { venues: ['KRAKEN'] } });
    expect(page.rows).toHaveLength(10);
    expect(page.rows.every((r) => r.rank !== null), `days ${days}`).toBe(true);
  }

  // 7d: Kraken 0.001008; Binance 21*0.00008 = 0.00168; OKX 21*0.0001 = 0.0021; Bybit 21*0.00016 = 0.00336;
  // HL 168*0.00002 = 0.00336; Gate 21*0.00002 = 0.00042.
  const positive = rankFundingCandidates({ candidates, history: cache, now: Date.now(), days: 7,
    filter: { venues: ['KRAKEN'], positiveOnly: true } });
  expect(positive.rows.find((r) => r.candidate.id === id('BINANCE', 'KRAKEN'))?.windows[0]).toMatchObject({ netTotal: '0.000672' });
  expect(positive.rows.find((r) => r.candidate.id === id('OKX', 'KRAKEN'))?.windows[0]).toMatchObject({ netTotal: '0.001092' });
  expect(positive.rows.find((r) => r.candidate.id === id('BYBIT', 'KRAKEN'))?.windows[0]).toMatchObject({ netTotal: '0.002352' });
  expect(positive.rows.find((r) => r.candidate.id === id('HYPERLIQUID', 'KRAKEN'))?.windows[0]).toMatchObject({ netTotal: '0.002352' });
  expect(positive.rows.find((r) => r.candidate.id === id('KRAKEN', 'GATE'))?.windows[0]).toMatchObject({ netTotal: '0.000588' });
  expect(positive.rows.map((r) => r.candidate.id)).not.toContain(id('KRAKEN', 'BINANCE'));
});
