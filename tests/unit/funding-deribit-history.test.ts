import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseDeribit } from '../../src/core/funding/feeds';
import { HistoryRateLimitError, type HistoryCall } from '../../src/core/funding/history-collector';
import { DERIBIT_HISTORY_API, deribitRate, deribitTimestamp, normalizeOfficialSettlement } from '../../src/core/funding/history-sources';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import { deribitListing } from '../helpers/funding-deribit-fixture';

const H = 3_600_000;
const D = 24 * H;
const cutoff = Date.UTC(2026, 10, 19, 3);
const call: HistoryCall = (_request, run) => run(new AbortController().signal);
const host = 'https://www.deribit.com';

const deribit = (listing: typeof deribitListing | null = deribitListing) =>
  createOfficialHistorySources({
    now: () => cutoff + 60_000,
    context: (venue) => (venue === 'DERIBIT' ? { listing, rules: [] } : null),
  }).find((s) => s.venue === 'DERIBIT')!;

const row = (timestamp: number, interest_1h = 4.3716677461555355e-7, interest_8h = 0.000999) => ({
  timestamp,
  index_price: 62_500,
  prev_index_price: 62_450,
  interest_1h,
  interest_8h,
});

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });

it.each(['BTC_USDC-PERPETUAL', 'ETH_USDC-PERPETUAL', 'SOL_USDC-PERPETUAL', 'XRP_USDC-PERPETUAL', 'DOGE_USDC-PERPETUAL'])(
  'reads %s on (start_timestamp, end_timestamp] without backfilling rules',
  async (instrument) => {
    const source = deribit();
    expect(await source.context(instrument, call)).toEqual({ listing: deribitListing, rules: [] });
    const range = { start: cutoff - 7 * D, end: cutoff };
    nock(host).get(DERIBIT_HISTORY_API)
      .query({ instrument_name: instrument, start_timestamp: range.start, end_timestamp: range.end })
      .reply(200, { jsonrpc: '2.0', result: [row(range.start + H, 0), row(cutoff, -7.5e-7)] });
    const page = await source.page(instrument, range, null, call);
    expect(page).toMatchObject({ done: true, cursor: null, firstAt: range.start + H, lastAt: cutoff });
    expect(page.rows).toMatchObject([
      { instrument_name: instrument, timestamp: range.start + H, interest_1h: 0 },
      { instrument_name: instrument, timestamp: cutoff, interest_1h: -7.5e-7 },
    ]);
    expect(page.rawHash).toMatch(/^[a-f0-9]{64}$/);
  },
);

it('returns null context without HTTP calls for unreviewed Deribit instruments', async () => {
  const source = deribit();
  expect(await source.context('ADA_USDC-PERPETUAL', call)).toBeNull();
  expect(await source.context('BTC-PERPETUAL', call)).toBeNull();
  expect(await source.context('BTC_USDC-27NOV26', call)).toBeNull();
  expect(nock.isDone()).toBe(true);
});

it('pages backward in 30-day slices below Deribit\'s 744-row cap with no overlap or gaps', async () => {
  const source = deribit();
  await source.context('BTC_USDC-PERPETUAL', call);
  const range = { start: cutoff - 70 * D, end: cutoff };

  nock(host).get(DERIBIT_HISTORY_API)
    .query({ instrument_name: 'BTC_USDC-PERPETUAL', start_timestamp: cutoff - 30 * D, end_timestamp: cutoff })
    .reply(200, { jsonrpc: '2.0', result: [row(cutoff - 30 * D + H), row(cutoff)] });
  const p1 = await source.page('BTC_USDC-PERPETUAL', range, null, call);
  expect(p1).toMatchObject({ done: false, cursor: String(cutoff - 30 * D) });

  nock(host).get(DERIBIT_HISTORY_API)
    .query({ instrument_name: 'BTC_USDC-PERPETUAL', start_timestamp: cutoff - 60 * D, end_timestamp: cutoff - 30 * D })
    .reply(200, { jsonrpc: '2.0', result: [row(cutoff - 60 * D + H), row(cutoff - 30 * D)] });
  const p2 = await source.page('BTC_USDC-PERPETUAL', range, p1.cursor, call);
  expect(p2).toMatchObject({ done: false, cursor: String(cutoff - 60 * D) });

  nock(host).get(DERIBIT_HISTORY_API)
    .query({ instrument_name: 'BTC_USDC-PERPETUAL', start_timestamp: cutoff - 70 * D, end_timestamp: cutoff - 60 * D })
    .reply(200, { jsonrpc: '2.0', result: [row(cutoff - 70 * D + H), row(cutoff - 60 * D)] });
  const p3 = await source.page('BTC_USDC-PERPETUAL', range, p2.cursor, call);
  expect(p3).toMatchObject({ done: true, cursor: null });
  expect(nock.isDone()).toBe(true);
});

it.each([
  [4.3716677461555355e-7, '0.00000043716677461555355'],
  [-4.739622041017375e-7, '-0.0000004739622041017375'],
  [0, '0'],
  [-0, '0'],
  [0.000018, '0.000018'],
])('normalizes interest_1h %s to exact decimal %s and ignores interest_8h', (interest1h, expected) => {
  const ref = { venue: 'DERIBIT', api: DERIBIT_HISTORY_API, contractId: 'BTC_USDC-PERPETUAL' };
  const normalized = normalizeOfficialSettlement(
    ref,
    { ...row(cutoff, interest1h, 0.0042), instrument_name: 'BTC_USDC-PERPETUAL' },
    1,
    'req#hash',
  );
  expect(normalized).toMatchObject({ settledAt: cutoff, rate: expected, intervalHours: 1, status: 'settled', kind: 'regular' });
});

it('puts settled interest_1h in the same 1h unit as parseDeribit current_funding / 8', () => {
  const [current] = parseDeribit({ result: [{ instrument_name: 'ETH_USDC-PERPETUAL', current_funding: 8e-7, mark_price: 1800 }] });
  const ref = { venue: 'DERIBIT', api: DERIBIT_HISTORY_API, contractId: 'ETH_USDC-PERPETUAL' };
  const settled = normalizeOfficialSettlement(ref, { ...row(cutoff, 1e-7), instrument_name: 'ETH_USDC-PERPETUAL' }, 1, 'e')!;
  expect(settled).toMatchObject({ rate: current!.rateText, intervalHours: current!.intervalHours });
});

it('rejects missing interest_1h even when interest_8h is present, plus non-numeric rates and bad timestamps', () => {
  const ref = { venue: 'DERIBIT', api: DERIBIT_HISTORY_API, contractId: 'BTC_USDC-PERPETUAL' };
  expect(normalizeOfficialSettlement(ref, { instrument_name: 'BTC_USDC-PERPETUAL', timestamp: cutoff, interest_8h: 0.0001 }, 1, 'e')).toBeNull();
  expect(deribitRate(undefined)).toBeNull();
  expect(deribitRate(null)).toBeNull();
  expect(deribitRate('0.00001')).toBeNull();
  expect(deribitRate(Number.NaN)).toBeNull();
  expect(deribitTimestamp(cutoff)).toBe(cutoff);
  expect(deribitTimestamp(cutoff + 1_000)).toBeNull();
  expect(deribitTimestamp(cutoff / 1_000)).toBeNull();
  expect(deribitTimestamp(String(cutoff))).toBeNull();
});

it.each([
  ['a duplicate hour', [row(cutoff - H), row(cutoff - H)], 'history-duplicate'],
  ['descending rows', [row(cutoff), row(cutoff - H)], 'invalid-history-order'],
  ['an off-hour timestamp', [row(cutoff - H + 1_000)], 'invalid-history-time'],
  ['a Unix-seconds timestamp', [row(cutoff / 1_000)], 'invalid-history-time'],
  ['a missing interest_1h', [{ timestamp: cutoff, interest_8h: 0.0001 }], 'invalid-history-rate'],
  ['a row at start_timestamp (outside half-open range)', [row(cutoff - 7 * D)], 'history-outside-request'],
  ['a row past end_timestamp', [row(cutoff + H)], 'history-outside-request'],
  ['a row naming another instrument', [{ ...row(cutoff), instrument_name: 'ETH_USDC-PERPETUAL' }], 'history-contract-mismatch'],
  ['an empty multi-hour page for a listed contract', [], 'history-page-empty'],
] as const)('rejects %s', async (_name, result, error) => {
  const source = deribit();
  await source.context('BTC_USDC-PERPETUAL', call);
  nock(host).get(DERIBIT_HISTORY_API).query(true).reply(200, { jsonrpc: '2.0', result });
  await expect(source.page('BTC_USDC-PERPETUAL', { start: cutoff - 7 * D, end: cutoff }, null, call)).rejects.toThrow(error);
});

it('rejects oversized pages (>744 rows), bad ranges, JSON-RPC errors, and rate limits (10028)', async () => {
  const source = deribit();
  await source.context('BTC_USDC-PERPETUAL', call);
  const range = { start: cutoff - 7 * D, end: cutoff };

  await expect(source.page('ADA_USDC-PERPETUAL', range, null, call)).rejects.toThrow('invalid-history-range');
  await expect(source.page('BTC_USDC-PERPETUAL', range, 'bad-cursor', call)).rejects.toThrow('invalid-history-range');

  const huge = Array.from({ length: 745 }, (_, i) => row(cutoff - (744 - i) * H));
  nock(host).get(DERIBIT_HISTORY_API).query(true).reply(200, { jsonrpc: '2.0', result: huge });
  await expect(source.page('BTC_USDC-PERPETUAL', range, null, call)).rejects.toThrow('pagination-stalled');

  nock(host).get(DERIBIT_HISTORY_API).query(true)
    .reply(200, { jsonrpc: '2.0', error: { code: 10004, message: 'invalid_params' } });
  await expect(source.page('BTC_USDC-PERPETUAL', range, null, call)).rejects.toThrow('invalid-history-page');

  nock(host).get(DERIBIT_HISTORY_API).query(true)
    .reply(200, { jsonrpc: '2.0', error: { code: 10028, message: 'too_many_requests' } });
  await expect(source.page('BTC_USDC-PERPETUAL', range, null, call)).rejects.toBeInstanceOf(HistoryRateLimitError);
});
