import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseKraken } from '../../src/core/funding/feeds';
import { HistoryRateLimitError, type HistoryCall } from '../../src/core/funding/history-collector';
import { KRAKEN_HISTORY_API, krakenRate, krakenTimestamp, normalizeOfficialSettlement } from '../../src/core/funding/history-sources';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { krakenListing } from '../helpers/funding-kraken-fixture';

const H = 3_600_000;
const D = 24 * H;
const cutoff = Date.UTC(2026, 10, 19, 2);
const call: HistoryCall = (_request, run) => run(new AbortController().signal);
const host = 'https://futures.kraken.com';

const kraken = (listing: typeof krakenListing | null = krakenListing) =>
  createOfficialHistorySources({
    now: () => cutoff + 60_000,
    context: (venue) => (venue === 'KRAKEN' ? { listing, rules: [] } : null),
  }).find((s) => s.venue === 'KRAKEN')!;

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const row = (at: number, relativeFundingRate = 0.000017307397222222, fundingRate = 1.6537626500407565) => ({
  timestamp: iso(at),
  fundingRate,
  relativeFundingRate,
});

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });

it.each(['PF_XBTUSD', 'PF_ETHUSD', 'PF_SOLUSD', 'PF_XRPUSD', 'PF_DOGEUSD'])(
  'reads %s from v4 historicalfundingrates and filters rows strictly to (range.start, range.end]',
  async (symbol) => {
    const source = kraken();
    expect(await source.context(symbol, call)).toEqual({ listing: krakenListing, rules: [] });
    const range = { start: cutoff - 7 * D, end: cutoff };
    const rates = [row(range.start - H), row(range.start), row(range.start + H), row(cutoff, -0.0000029189, -0.0001)];
    nock(host).get(KRAKEN_HISTORY_API).query({ symbol }).reply(200, { result: 'success', serverTime: iso(cutoff + 60_000), rates });
    const page = await source.page(symbol, range, null, call);
    expect(page).toMatchObject({ done: true, cursor: null, firstAt: range.start + H, lastAt: cutoff });
    expect(page.rows).toHaveLength(2);
    expect(page.rows[0]).toMatchObject({ symbol, timestamp: iso(range.start + H), relativeFundingRate: 0.000017307397222222 });
    expect(page.rows[1]).toMatchObject({ symbol, timestamp: iso(cutoff), relativeFundingRate: -0.0000029189 });
    expect(page.rawHash).toMatch(/^[a-f0-9]{64}$/);
  },
);

it('returns null context without HTTP calls for unreviewed Kraken symbols and never backfills rules', async () => {
  const source = kraken();
  expect(await source.context('PF_ETHFIUSD', call)).toBeNull();
  expect(await source.context('PF_XDGUSD', call)).toBeNull();
  expect(await source.context('PF_BTCUSD', call)).toBeNull();
  expect(nock.isDone()).toBe(true);
});

it.each([
  [1.7307397222222e-5, '0.000017307397222222'],
  [-5.40935416667e-7, '-0.000000540935416667'],
  [0, '0'],
  [-0, '0'],
  [0.005, '0.005'],
  [-0.005, '-0.005'],
])('normalizes relativeFundingRate %s to exact decimal %s matching parseKraken unit', (rel, expected) => {
  const ref = { venue: 'KRAKEN', api: KRAKEN_HISTORY_API, contractId: 'PF_XBTUSD' };
  const normalized = normalizeOfficialSettlement(
    ref,
    { symbol: 'PF_XBTUSD', timestamp: iso(cutoff), fundingRate: 9.87654321, relativeFundingRate: rel },
    1,
    'req#hash',
  );
  expect(normalized).toMatchObject({ settledAt: cutoff, rate: expected, intervalHours: 1, status: 'settled', kind: 'regular' });
});

it('matches parseKraken current rate representation for positive, zero, and negative hourly fractions', () => {
  const rel = 7.044741666667e-6;
  const [current] = parseKraken({ tickers: [
    { symbol: 'PF_XBTUSD', tag: 'perpetual', pair: 'XBT:USD', relativeFundingRate: rel, markPrice: 62751, suspended: false },
  ] });
  const ref = { venue: 'KRAKEN', api: KRAKEN_HISTORY_API, contractId: 'PF_XBTUSD' };
  const settled = normalizeOfficialSettlement(ref, { ...row(cutoff, rel, 0.4423), symbol: 'PF_XBTUSD' }, 1, 'e')!;
  expect(settled).toMatchObject({ rate: current!.rateText, intervalHours: current!.intervalHours });
});

it('rejects missing relativeFundingRate and absolute USD amounts mistaken for relative rates', async () => {
  const ref = { venue: 'KRAKEN', api: KRAKEN_HISTORY_API, contractId: 'PF_XBTUSD' };
  // Missing relativeFundingRate even though absolute USD fundingRate is present: must never fall back to fundingRate.
  expect(normalizeOfficialSettlement(ref, { symbol: 'PF_XBTUSD', timestamp: iso(cutoff), fundingRate: 0.0001 }, 1, 'e')).toBeNull();
  // Absolute USD amounts like 1.27 or -0.44 exceed Kraken's +/-0.005 hourly cap and are rejected.
  expect(krakenRate(1.27)).toBeNull();
  expect(krakenRate(-0.44)).toBeNull();
  expect(krakenRate('0.00001')).toBeNull();
  expect(normalizeOfficialSettlement(ref, { symbol: 'PF_XBTUSD', timestamp: iso(cutoff), relativeFundingRate: 1.27 }, 1, 'e')).toBeNull();

  const source = kraken();
  await source.context('PF_XBTUSD', call);
  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'success', serverTime: iso(cutoff), rates: [{ timestamp: iso(cutoff), fundingRate: 1.27 }] });
  await expect(source.page('PF_XBTUSD', { start: cutoff - 7 * D, end: cutoff }, null, call)).rejects.toThrow('invalid-history-rate');

  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'success', serverTime: iso(cutoff), rates: [row(cutoff, 1.27, 1.27)] });
  await expect(source.page('PF_XBTUSD', { start: cutoff - 7 * D, end: cutoff }, null, call)).rejects.toThrow('invalid-history-rate');
});

it.each([
  ['a duplicate hour', [row(cutoff - H), row(cutoff - H)], 'history-duplicate'],
  ['descending rows', [row(cutoff), row(cutoff - H)], 'invalid-history-order'],
  ['an off-hour timestamp', [row(cutoff - H + 1_000)], 'invalid-history-time'],
  ['a malformed timestamp', [{ timestamp: '2026-02-30T00:00:00Z', fundingRate: 0.1, relativeFundingRate: 0.00001 }], 'invalid-history-time'],
  ['a future timestamp', [row(cutoff + H)], 'history-outside-request'],
  ['a pre-listing timestamp', [row(Math.floor(krakenListing.at / H) * H - H)], 'history-outside-request'],
  ['a row naming another contract', [{ ...row(cutoff), symbol: 'PF_ETHUSD' }], 'history-contract-mismatch'],
  ['an empty rates list', [], 'history-page-empty'],
  ['only rows newer than the requested segment', [row(cutoff)], 'history-page-empty'],
] as const)('rejects %s', async (name, rates, error) => {
  const source = kraken();
  await source.context('PF_XBTUSD', call);
  const range = name === 'only rows newer than the requested segment'
    ? { start: cutoff - 30 * D, end: cutoff - 7 * D }
    : { start: cutoff - 7 * D, end: cutoff };
  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'success', serverTime: iso(cutoff), rates });
  await expect(source.page('PF_XBTUSD', range, null, call)).rejects.toThrow(error);
});

it('rejects non-null cursors, oversized arrays, API errors, and rate limits', async () => {
  const source = kraken();
  await source.context('PF_XBTUSD', call);
  const range = { start: cutoff - 7 * D, end: cutoff };

  await expect(source.page('PF_XBTUSD', range, 'cursor-1', call)).rejects.toThrow('pagination-stalled');
  await expect(source.page('PF_ETHFIUSD', range, null, call)).rejects.toThrow('invalid-history-range');

  const huge = Array.from({ length: 10_001 }, (_, i) => row(cutoff - (10_000 - i) * H));
  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'success', serverTime: iso(cutoff), rates: huge });
  await expect(source.page('PF_XBTUSD', range, null, call)).rejects.toThrow('pagination-stalled');

  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'error', error: 'invalidArgument', serverTime: iso(cutoff) });
  await expect(source.page('PF_XBTUSD', range, null, call)).rejects.toThrow('invalid-history-page');

  nock(host).get(KRAKEN_HISTORY_API).query({ symbol: 'PF_XBTUSD' })
    .reply(200, { result: 'error', error: 'apiLimitExceeded', serverTime: iso(cutoff) });
  await expect(source.page('PF_XBTUSD', range, null, call)).rejects.toBeInstanceOf(HistoryRateLimitError);
});

it('validates Kraken UTC hour timestamps strictly', () => {
  expect(krakenTimestamp('2026-11-19T02:00:00Z')).toBe(cutoff);
  expect(krakenTimestamp('2026-11-19T02:00:00.000Z')).toBe(cutoff);
  expect(krakenTimestamp('2026-11-19T02:00:00.001Z')).toBeNull();
  expect(krakenTimestamp('2026-11-19T02:30:00Z')).toBeNull();
  expect(krakenTimestamp('2026-11-19T02:00:00+00:00')).toBeNull();
  expect(krakenTimestamp(cutoff)).toBeNull();
});
