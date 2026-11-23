import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpportunitiesResult, OpportunityPair } from '../../src/core/boros/opportunities';
import { raw } from '../helpers/boros-fixtures';
import { borosStub } from '../helpers/boros-stub';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

type RawMarket = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/boros/spread-2026-10-08.json', import.meta.url), 'utf8'),
) as { results: RawMarket[] };

const NOW_MS = Date.UTC(2026, 9, 8);
const NOV_27 = 1795737600;
const DEC_25 = 1798156800;
const ETH_PRICE = 2571.7;
const NOTIONAL = 10_000;
const BTC = 1;
const ETH = 2;

const rowOf = (marketId: number): RawMarket => {
  const row = fixture.results.find((r) => r.marketId === marketId);
  if (!row) throw new Error(`fixture has no market ${marketId}`);
  return row;
};

const withRates = (row: RawMarket, midApr: number): RawMarket => ({
  ...row,
  data: { ...(row.data as RawMarket), midApr, markApr: midApr },
});

const withStatus = (row: RawMarket, status: number): RawMarket => ({
  ...row,
  config: { ...(row.config as RawMarket), status },
});

const onPlatform = (row: RawMarket, marketId: number, platformId: string): RawMarket => ({
  ...row,
  marketId,
  platform: { name: platformId, platformId },
});

const asSpread = (row: RawMarket, marketId: number, platformId: string): RawMarket => ({
  ...onPlatform(row, marketId, platformId),
  metadata: { ...(row.metadata as RawMarket), isSpreadMarket: true },
});

const book = (bidTick: number, askTick: number, bidSize = 5_000) => ({
  long: { ia: [bidTick], sz: [raw(bidSize)] },
  short: { ia: [askTick], sz: [raw(5_000)] },
});

const ruleSymbols = [
  'HYPERLIQUID_FUTURE_ETH_USDC',
  'GATE_FUTURE_ETH_USDT',
  'OKX_FUTURE_ETH_USDT',
  'LIGHTER_FUTURE_ETH_USDC',
  'HYPERLIQUID_FUTURE_BTC_USDC',
  'GATE_FUTURE_BTC_USDT',
].map(
  (symbol) => ({ symbol, exchange_type: symbol.split('_')[0], business_type: 'FUTURE', state: 'live' }),
);
const feeRows = ['HYPERLIQUID', 'GATE', 'OKX', 'LIGHTER'].map((exchange_type) => ({
  exchange_type,
  future_maker_fee: '0.0002',
  future_taker_fee: '0.00048',
}));
const riskLimits = ruleSymbols.map(({ symbol }) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '20' }] }));

let app: FastifyInstance | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_MS);
});

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = undefined;
});

async function opportunities(
  results: RawMarket[],
  books: Record<number, ReturnType<typeof book>> = {},
  symbols: typeof ruleSymbols = ruleSymbols,
  exitMode: 'close' | 'roll' = 'close',
): Promise<OpportunitiesResult> {
  const bodies: Record<string, unknown> = {
    '/apis/v1/markets': { results, total: results.length, skip: 0 },
    '/apis/v1/markets/order-book': book(599, 601),
  };
  for (const [marketId, body] of Object.entries(books)) {
    bodies[`/apis/v1/markets/order-book?marketId=${marketId}`] = body;
  }
  app = makeTestApp({ borosFetch: borosStub(bodies) });
  mockGateGet('/rule/symbols', { body: symbols });
  mockGateGet('/rule/risk_limits', { body: riskLimits });
  mockGateGet('/fee', { body: feeRows });
  const res = await app.inject({ method: 'GET', url: `/api/opportunities?notionalUsd=${NOTIONAL}&exitMode=${exitMode}`, headers: HOST });
  expect(res.statusCode).toBe(200);
  return res.json().data as OpportunitiesResult;
}

/** Deep, tight HL and Gate perp books, so both routes price a net APR on capital. */
function mockPerpBooks(): void {
  nock('https://api.hyperliquid.xyz')
    .persist()
    .post('/info')
    .reply(200, { levels: [[{ px: '2571', sz: '5000' }], [{ px: '2572', sz: '5000' }]] });
  nock('https://api.gateio.ws')
    .persist()
    .get(/\/api\/v4\/futures\/usdt\/contracts\/.+/)
    .reply(200, { quanto_multiplier: '0.01' });
  nock('https://api.gateio.ws')
    .persist()
    .get(/\/api\/v4\/futures\/usdt\/order_book/)
    .reply(200, { bids: [{ p: '2571', s: 500_000 }], asks: [{ p: '2572', s: 500_000 }] });
}

const pairsAt = (data: OpportunitiesResult, maturity: number, tokenId = ETH): OpportunityPair[] =>
  data.groups.filter((g) => g.maturity === maturity && g.tokenId === tokenId).flatMap((g) => g.pairs);

const hlGatePairs = (data: OpportunitiesResult, maturity: number, tokenId = ETH): OpportunityPair[] =>
  pairsAt(data, maturity, tokenId).filter((p) =>
    [p.shortLeg.crossexVenue, p.longLeg.crossexVenue].sort().join('/') === 'GATE/HYPERLIQUID',
  );

/** The HL/GATE pair on its spread (three legs). */
const hlGatePair = (data: OpportunitiesResult, maturity: number, tokenId = ETH): OpportunityPair | undefined =>
  hlGatePairs(data, maturity, tokenId).find((p) => p.borosLegs.some((l) => l.spreadVenues !== null));

/** The HL/GATE pair on its two single markets (four legs). */
const hlGateSingles = (data: OpportunitiesResult, maturity: number, tokenId = ETH): OpportunityPair | undefined =>
  hlGatePairs(data, maturity, tokenId).find((p) => p.borosLegs.every((l) => l.spreadVenues === null));

describe('GET /api/opportunities with spread markets', () => {
  it('spread is not a venue', async () => {
    const data = await opportunities(fixture.results);
    const group = data.groups.find((g) => g.maturity === NOV_27 && g.tokenId === ETH);
    expect(group?.markets.map((m) => m.marketId)).toEqual([51, 60]);
    const warnings = [...data.warnings, ...data.groups.flatMap((g) => g.warnings)];
    expect(warnings.filter((w) => w.toLowerCase().includes('hyperliquid-gate'))).toEqual([]);
  });

  it('the spread route trades one Boros market', async () => {
    const data = await opportunities(fixture.results);
    const pair = hlGatePair(data, NOV_27);
    expect(pair?.shortLeg.venue).toBe('Hyperliquid');
    expect(pair?.shortLeg.crossexVenue).toBe('HYPERLIQUID');
    expect(pair?.longLeg.crossexVenue).toBe('GATE');
    expect(pair?.borosLegs).toHaveLength(1);
    expect(pair?.borosLegs[0]).toMatchObject({
      marketId: 59,
      side: 'SHORT',
      venue: 'HL-GATE',
      spreadVenues: ['HYPERLIQUID', 'GATE'],
    });
    expect(pair?.grossSpreadApr).toBeCloseTo(0.060003169697689526, 12);
    expect(pair?.execSpreadApr).toBeCloseTo(0.0599, 12);
    // The spread's own row carries the book evidence the pair was priced from.
    const row = data.groups.find((g) => g.maturity === NOV_27 && g.tokenId === ETH)?.spreads.find((m) => m.marketId === 59);
    expect(row).toMatchObject({ bookStatus: 'ok', execShortApr: pair?.borosLegs[0].execApr });
  });

  it('ETH 11-27 HL/GATE lists the spread and the two singles side by side, ranked on capital', async () => {
    mockPerpBooks();
    const data = await opportunities(fixture.results);
    const routes = hlGatePairs(data, NOV_27);
    expect(routes).toHaveLength(2);
    const singles = hlGateSingles(data, NOV_27)!;
    const spread = hlGatePair(data, NOV_27)!;
    expect(singles.shortLeg).toMatchObject({ venue: 'Hyperliquid', crossexVenue: 'HYPERLIQUID', crossexSymbol: 'HYPERLIQUID_FUTURE_ETH_USDC' });
    expect(singles.longLeg).toMatchObject({ crossexVenue: 'GATE', crossexSymbol: 'GATE_FUTURE_ETH_USDT' });
    expect(singles.borosLegs.map((l) => [l.marketId, l.side, l.spreadVenues])).toEqual([
      [51, 'SHORT', null],
      [60, 'LONG', null],
    ]);
    // Each route prices its own Boros fees and margin: two markets vs one.
    expect(singles.capital.borosIms.map((l) => l.marketId)).toEqual([51, 60]);
    expect(spread.capital.borosIms.map((l) => l.marketId)).toEqual([59]);
    expect(spread.netFixedAprOnCapital).toBeGreaterThan(singles.netFixedAprOnCapital!);
    // At the fixture's rates the spread out-earns the singles on capital, so it ranks first.
    expect(pairsAt(data, NOV_27).map((p) => p.borosLegs.map((l) => l.marketId))).toEqual([[59], [51, 60]]);
  });

  it('direction follows the perps', async () => {
    const results = fixture.results.map((r) => (r.marketId === 59 ? withRates(r, -0.03) : r));
    const data = await opportunities(results, { 59: book(-301, -299) });
    const pair = hlGatePair(data, NOV_27);
    expect(pair?.shortLeg.crossexVenue).toBe('GATE');
    expect(pair?.longLeg.crossexVenue).toBe('HYPERLIQUID');
    expect(pair?.borosLegs).toHaveLength(1);
    expect(pair?.borosLegs[0]).toMatchObject({ marketId: 59, side: 'LONG' });
    expect(pair?.grossSpreadApr).toBeCloseTo(0.03, 12);
    expect(pair?.execSpreadApr).toBeCloseTo(0.0299, 12);
  });

  it.each(['close', 'roll'] as const)('BTC spread includes both close-fee margin reserves in %s mode', async (exitMode) => {
    const data = await opportunities(fixture.results, {}, ruleSymbols, exitMode);
    const group = data.groups.find((g) => g.maturity === NOV_27 && g.tokenId === BTC);
    expect(group?.markets).toEqual([]);
    expect(group?.pairs).toHaveLength(1);
    const pair = group?.pairs[0];
    expect(pair?.base).toBe('BTC');
    expect(pair?.shortLeg).toMatchObject({ crossexVenue: 'HYPERLIQUID', crossexSymbol: 'HYPERLIQUID_FUTURE_BTC_USDC' });
    expect(pair?.longLeg).toMatchObject({ crossexVenue: 'GATE', crossexSymbol: 'GATE_FUTURE_BTC_USDT' });
    expect(pair?.borosLegs.map((l) => [l.marketId, l.side])).toEqual([[58, 'SHORT']]);
    expect(pair?.capital.borosIms.map((l) => l.marketId)).toEqual([58]);
    // Both $10k perps have a 20x cap: $500 position margin + $7.50 reserve.
    expect(pair?.capital.perpShortImUsd).toBeCloseTo(507.5, 10);
    expect(pair?.capital.perpLongImUsd).toBeCloseTo(507.5, 10);
    expect(pair?.capitalUsd).toBeCloseTo(1015 + pair!.capital.borosIms[0].imUsd!, 10);
  });

  it('a spread perp with no CrossEx symbol warns like a single', async () => {
    const symbols = ruleSymbols.filter((s) => s.symbol !== 'GATE_FUTURE_BTC_USDT');
    const data = await opportunities(fixture.results, {}, symbols);
    const group = data.groups.find((g) => g.maturity === NOV_27 && g.tokenId === BTC);
    expect(group?.pairs[0]?.longLeg).toMatchObject({ crossexVenue: 'GATE', crossexSymbol: null });
    expect(group?.warnings.join(' ')).toMatch(/No live CrossEx GATE symbol for BTC/);
    expect(group?.warningEvidence).toEqual([{ code: 'missing-perp-symbol', marketId: 58 }]);
  });

  it('no spread keeps two legs', async () => {
    const results = [
      ...fixture.results,
      withRates(onPlatform(rowOf(64), 901, 'OKX'), 0.08),
      withRates(onPlatform(rowOf(65), 902, 'Lighter'), 0.05),
    ];
    const data = await opportunities(results);
    const pair = pairsAt(data, DEC_25).find(
      (p) => p.shortLeg.crossexVenue === 'OKX' && p.longLeg.crossexVenue === 'LIGHTER',
    );
    expect(pair?.borosLegs.map((l) => [l.marketId, l.side, l.spreadVenues])).toEqual([
      [901, 'SHORT', null],
      [902, 'LONG', null],
    ]);
    expect(pair?.capital.borosIms.map((l) => l.marketId)).toEqual([901, 902]);
    expect(pair?.grossSpreadApr).toBeCloseTo(0.03, 12);
  });

  it('a spread on any two CrossEx venues lists beside their singles', async () => {
    const results = [
      ...fixture.results,
      withRates(onPlatform(rowOf(64), 901, 'OKX'), 0.08),
      withRates(onPlatform(rowOf(65), 902, 'Lighter'), 0.05),
      withRates(asSpread(rowOf(64), 903, 'okx-lighter'), 0.03),
    ];
    const data = await opportunities(results);
    const pair = pairsAt(data, DEC_25).find((p) => p.borosLegs.some((l) => l.marketId === 903));
    expect(pair?.borosLegs).toHaveLength(1);
    expect(pair?.borosLegs[0]).toMatchObject({ side: 'SHORT', venue: 'OKX-LIGHTER', spreadVenues: ['OKX', 'LIGHTER'] });
    expect(pair?.shortLeg.crossexVenue).toBe('OKX');
    expect(pair?.longLeg).toMatchObject({ crossexVenue: 'LIGHTER', crossexSymbol: 'LIGHTER_FUTURE_ETH_USDC' });
    const ids = pairsAt(data, DEC_25).map((p) => p.borosLegs.map((l) => l.marketId));
    expect(ids).toContainEqual([901, 902]);
  });

  it('a spread listed Gate first, priced Gate − HL, keeps the same two perps on the other Boros side', async () => {
    const flipped = (r: RawMarket): RawMarket => {
      const { midApr, floatingApr } = r.data as { midApr: number; floatingApr: number };
      const row = withRates(onPlatform(r, 59, 'gate-hyperliquid'), -midApr);
      return { ...row, data: { ...(row.data as RawMarket), floatingApr: -floatingApr } };
    };
    const results = fixture.results.map((r) => (r.marketId === 59 ? flipped(r) : r));
    const data = await opportunities(results, { 59: book(-601, -599) });
    const pair = hlGatePair(data, NOV_27);
    expect(pair?.borosLegs[0]).toMatchObject({ marketId: 59, side: 'LONG', spreadVenues: ['GATE', 'HYPERLIQUID'] });
    expect(pair?.shortLeg.crossexVenue).toBe('HYPERLIQUID');
    expect(pair?.longLeg.crossexVenue).toBe('GATE');
  });

  it('a dev-test spread leaves the pair on its singles', async () => {
    const results = fixture.results.map((r) =>
      r.marketId === 59 ? { ...r, metadata: { ...(r.metadata as RawMarket), isUiWhitelisted: false } } : r,
    );
    const data = await opportunities(results);
    expect(hlGatePairs(data, NOV_27).map((p) => p.borosLegs.map((l) => l.marketId))).toEqual([[51, 60]]);
  });

  it('a spread on a venue CrossEx does not list stays out', async () => {
    const results = [...fixture.results, withRates(asSpread(rowOf(64), 903, 'okx-kraken'), 0.03)];
    const data = await opportunities(results);
    expect(data.groups.flatMap((g) => g.pairs.flatMap((p) => p.borosLegs.map((l) => l.marketId)))).not.toContain(903);
  });

  it('a paused or close-only spread leaves the pair to the two singles alone', async () => {
    for (const status of [0, 1]) {
      const results = fixture.results.map((r) => (r.marketId === 59 ? withStatus(r, status) : r));
      const data = await opportunities(results);
      expect(hlGatePairs(data, NOV_27)).toHaveLength(1);
      const pair = hlGateSingles(data, NOV_27);
      expect(pair?.borosLegs.map((l) => [l.marketId, l.spreadVenues])).toEqual([
        [51, null],
        [60, null],
      ]);
      expect(pairsAt(data, NOV_27).flatMap((p) => p.borosLegs.map((l) => l.marketId))).not.toContain(59);
      await app?.close();
      app = undefined;
    }
  });

  it('a spread at exactly 0 still lists, on its first-venue-short side', async () => {
    const results = fixture.results.map((r) => (r.marketId === 59 ? withRates(r, 0) : r));
    const data = await opportunities(results, { 59: book(-1, 1) });
    const pair = hlGatePair(data, NOV_27);
    expect(pair?.borosLegs.map((l) => [l.marketId, l.side])).toEqual([[59, 'SHORT']]);
    expect(pair?.shortLeg.crossexVenue).toBe('HYPERLIQUID');
  });

  it('thin book still uses the spread', async () => {
    const data = await opportunities(fixture.results, { 59: book(599, 601, 50 / ETH_PRICE) });
    const pair = hlGatePair(data, NOV_27);
    expect(pair?.borosLegs.map((l) => l.marketId)).toEqual([59]);
    expect(pair?.execSpreadApr).toBeNull();
    expect(pair?.reasons).toContainEqual(
      expect.stringMatching(/market #59\) only has \$50 of receive-fixed depth — \$10,000 is needed/),
    );
  });

  it.each(['close', 'roll'] as const)('one Boros fee and margin plus two perp reserves in %s mode', async (exitMode) => {
    const data = await opportunities(fixture.results, {}, ruleSymbols, exitMode);
    const pair = hlGatePair(data, NOV_27)!;
    const [leg] = pair.borosLegs;
    expect(leg.takerFeeRate).toBeCloseTo(0.001, 15);
    expect(leg.settleFeeApr).toBeCloseTo(0.002, 15);
    expect(pair.secondsToMaturity).toBe(50 * 86_400);
    const notionalYears = NOTIONAL * (50 / 365);
    expect(pair.costs.borosTakerFeeUsd).toBeCloseTo(0.001 * notionalYears, 9);
    expect(pair.costs.borosSettleFeeUsd).toBeCloseTo(0.002 * notionalYears, 9);
    const floor = 1.00005 ** (770 * 2) - 1;
    const kIM = 0.645161290322580645;
    expect(pair.capital.borosIms).toHaveLength(1);
    expect(pair.capital.borosIms[0].marketId).toBe(59);
    expect(pair.capital.borosIms[0].imUsd).toBeCloseTo(notionalYears * floor * kIM, 6);
    expect(pair.capitalUsd).toBeCloseTo(notionalYears * floor * kIM + 1015, 6);
  });
});
