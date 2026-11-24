import { afterEach, expect, it } from 'vitest';
import { boardWorld, type BoardWorld } from '../helpers/funding-board-fixture';
import { flat, historyLeg, live, publish } from '../helpers/funding-ranking-fixture';

let w: BoardWorld;
afterEach(async () => { await w?.app.close(); });

const assets = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'];
const listings = assets.flatMap((asset) => ['BINANCE', 'BYBIT'].map((venue) => ({
  ...live(venue, `${asset}USDT`, asset), symbol: `${venue}_FUTURE_${asset}_USDT`,
})));
const history = () => publish(listings
  .filter((l) => !(l.underlying?.id === 'XRP' && l.venue === 'BYBIT'))
  .map((l) => historyLeg(l.venue, l.contractId, flat(l.venue === 'BINANCE' ? '0.0003' : '0.0001'))));

it('filters and pages the added assets without reading venues, retaining UNKNOWN and all history windows', async () => {
  w = await boardWorld({ listings, history: history() });
  const calls = [...w.sourceCalls];
  const all = await w.get();
  expect(all.body.data.options.underlyings).toEqual(['BTC', 'DOGE', 'ETH', 'HYPE', 'SOL', 'XRP']);
  expect(all.body.data.candidateCount).toBe(12);
  for (const asset of ['SOL', 'XRP', 'DOGE', 'HYPE']) {
    const res = await w.get(`?underlying=${asset}&venue=BYBIT`);
    expect(res.status).toBe(200);
    expect(res.body.data.rows).toHaveLength(2);
    for (const row of res.body.data.rows) {
      expect(row.underlying).toBe(asset);
      expect(row.executionBlockers).not.toContain('coin-unsupported');
      expect(row.windows.map((window: { days: number }) => window.days)).toEqual([7, 30, 90, 180, 365]);
      if (asset === 'XRP') {
        expect(row.rank).toBeNull();
        expect(row.windows.every((window: { netTotal: unknown }) => window.netTotal === null)).toBe(true);
      } else {
        expect(row.rank).not.toBeNull();
      }
    }
  }
  const positive = await w.get('?underlying=SOL&positive=1&limit=1');
  expect(positive.body.data.rows[0].short.venue).toBe('BINANCE');
  expect(positive.body.data.matched).toBe(1);
  const first = await w.get('?underlying=SOL&limit=1');
  const second = await w.get(`?underlying=SOL&limit=1&offset=1&rankingId=${first.body.data.rankingId}`);
  expect(second.body.data.rows[0].long.venue).toBe('BINANCE');
  const unknown = await w.get('?underlying=XRP&positive=1');
  expect(unknown.body.data.rows).toEqual([]);
  expect(w.sourceCalls).toEqual(calls);
});

it.each(['SOL', 'XRP', 'DOGE', 'HYPE'])('admits %s as a tradable unit in preview without trading', async (asset) => {
  w = await boardWorld({ listings, history: history() });
  const res = await w.post('/api/funding/preview', {
    underlying: asset, snapshotId: 'snap-1', windowDays: 30, quantity: '1', makerLeg: 'long',
    leverage: { short: '2', long: '2' }, holdDays: '30',
    short: { venue: 'BINANCE', contractId: `${asset}USDT`, symbol: `BINANCE_FUTURE_${asset}_USDT` },
    long: { venue: 'BYBIT', contractId: `${asset}USDT`, symbol: `BYBIT_FUTURE_${asset}_USDT` },
  });
  expect(res.status).toBe(200);
  expect(res.body.data.previewId).toBeNull();
  expect(res.body.data.blockers).not.toContainEqual(expect.objectContaining({ code: 'unit-unsupported' }));
  expect(w.store.listPairs()).toEqual([]);
  expect(w.venue.createCalls).toEqual([]);
  expect(w.venue.leverageCalls).toEqual([]);
});
