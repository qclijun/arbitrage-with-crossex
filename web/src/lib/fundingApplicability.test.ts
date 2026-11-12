/**
 * Ticket 16: only PROVEN floating two-leg quantity drops the Boros coverage
 * requirement — both legs actually held, both contracts reconciled on a fresh
 * reading, slice evidence at most 12 s old. Everything else keeps the old
 * funding checks, and price/margin risk never changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJson } from '../api/client';
import type { SlicesResponse } from './fundingApplicability';
import { evaluateRisk, fundingGapFingerprint, type RiskScope } from './risk';
import { riskMeasurements, type RiskInputs } from './riskSources';

const now = 1800000000;
const address = '0x' + '1'.repeat(40);
const scope: RiskScope = { credentialId: 'fixture', address, accountId: 0, pool: 'account' };
const LONG = 'OKX_FUTURE_ETH_USDT';
const SHORT = 'HYPERLIQUID_FUTURE_ETH_USDC';

async function snapshot<T>(data: T, observedAt = now, credentialId = scope.credentialId) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, data,
    meta: { ts: observedAt * 1000, observedAt: observedAt * 1000, credentialId, coverageComplete: true } }))));
  return { data: await fetchJson<T>('/synthetic-risk-fixture') };
}
afterEach(() => vi.unstubAllGlobals());

/** A pure two-leg ETH pair (long OKX, short Hyperliquid), optionally with Boros legs. */
async function inputs(opts: { qty?: string; shortQty?: string; boros?: Array<{ venue: string; side: 'LONG' | 'SHORT'; size: string }> } = {}): Promise<RiskInputs> {
  const qty = opts.qty ?? '3', shortQty = opts.shortQty ?? qty;
  const legs = [
    { symbol: LONG, exchange: 'OKX', base: 'ETH', quote: 'USDT', side: 'LONG', qty: Number(qty), value: 9000 },
    { symbol: SHORT, exchange: 'HYPERLIQUID', base: 'ETH', quote: 'USDC', side: 'SHORT', qty: Number(shortQty), value: 9000 },
  ];
  const rows = legs.map((p) => ({ symbol: p.symbol, positionQty: p.side === 'SHORT' ? `-${shortQty}` : qty, markPrice: '3000', upnl: '0', updateTime: String(now * 1000) }));
  const pool = address + '000002ffffff';
  const boros = (opts.boros ?? []).map((b, i) => ({ marketAcc: pool, marketId: 200 + i, venue: b.venue, maturity: now + 30 * 86400, side: b.side,
    sizeToken: Number(b.size), sizeBase: b.size, entryApr: .05, markApr: .05, mtmUsd: 0, mtmUsdExact: '0', notionalUsd: 1000, settleFeeApr: .001, base: 'ETH', tokenId: 2 }));
  return {
    account: await snapshot({ marginBalance: '2000', initialMargin: '100', maintenanceMargin: '60', assets: [{ coin: 'USDT', exchangeType: 'OKX', liability: '0', upnl: '0' }] }),
    interest: await snapshot({ buckets: [] }),
    positions: await snapshot({ positions: rows, exposure: [{ base: 'ETH', legs }] }),
    collateral: await snapshot({ address, accountId: 0, observedAt: now * 1000, stale: false, tokens: [{ symbol: 'ETH', tokenId: 2, priceUsd: 3000,
      cross: { marketAcc: pool, netBalance: .1, netBalanceExact: '0.1', initialMargin: .04, maintenanceMargin: .02, availableInitialMargin: .04, imCoverage: 2.5, mmCoverage: 5 }, isolated: [] }] }),
    asset: await snapshot({ assets: [], warnings: [], coverage: { borosPositionsComplete: true, borosTxnsComplete: true, backfilling: false },
      risk: { version: 2, address, accountId: 0, observedAt: now * 1000, stale: false, positionsComplete: true, positions: boros,
        settlements: { complete: true, fromSec: now - 86400, throughSec: now, pools: [] } } }),
    supplement: await snapshot({ scope, metrics: {}, baseline: null, fundingGapStartedAt: null, reason: '' }),
    deals: await snapshot([]), orders: await snapshot([]), alerts: await snapshot([]), health: await snapshot({ status: 'ok' }),
  } as unknown as RiskInputs;
}

type Slice = SlicesResponse['slices'][number];
const twoLeg = (id: string, long: string, short: string, kind = 'funding-two-leg'): Slice => ({
  id, kind, source: {}, createdAt: 1, reducible: {},
  legs: [
    { leg: 'long', account: 'crossex', contract: LONG, side: 'long', unit: 'base', qty: long },
    { leg: 'short', account: 'crossex', contract: SHORT, side: 'short', unit: 'base', qty: short },
  ],
});
type ContractRow = SlicesResponse['contracts'][number];
const reconciled = (contract: string, actual: string, status: ContractRow['status'] = 'reconciled'): ContractRow =>
  ({ contract, status, unknown: status !== 'reconciled', actual, explained: actual, attributed: '0', unattributed: actual });

/** Slice evidence reconciled on exactly the reading this report holds, unless `actual` says otherwise. */
async function withSlices(input: RiskInputs, slices: Slice[], opts: { status?: ContractRow['status']; age?: number; actual?: string; credentialId?: string } = {}) {
  const held = (symbol: string) => input.positions.data!.positions.find((p) => p.symbol === symbol)!.positionQty;
  input.slices = await snapshot<SlicesResponse>({ slices, contracts: [reconciled(LONG, opts.actual ?? held(LONG), opts.status), reconciled(SHORT, held(SHORT))] }, now - (opts.age ?? 0), opts.credentialId);
  return input;
}

const measure = (input: RiskInputs) => riskMeasurements(scope, input, now).metrics;
const status = (input: RiskInputs, id: string) => evaluateRisk(scope, measure(input), now).checks.find((c) => c.id === id)!.status;

describe('funding coverage applicability', () => {
  it('reports unavailable applicability as UNKNOWN without inventing an unmatched position', async () => {
    const input = await inputs();
    expect(measure(input)['hedge.funding_unmatched'].value).toBeNull();
    expect(status(input, 'hedge.hl_size_gap_eth')).toBe('UNKNOWN');
  });

  it('does not exempt one half when the other held quantity is smaller than its claimed slice', async () => {
    const input = await withSlices(await inputs({ qty: '2', shortQty: '3' }), [twoLeg('F', '3', '3')]);
    const adapted = riskMeasurements(scope, input, now);
    expect(adapted.fundingApplicability).toBeNull();
    expect(adapted.metrics['hedge.hl_size_gap_eth'].value).toBeNull();
    expect(adapted.metrics['hedge.funding_unmatched'].value).toBeNull();
  });
  it('drops the Boros requirement for proven floating two-leg quantity, and says so', async () => {
    const input = await withSlices(await inputs(), [twoLeg('F', '3', '3')]);
    const metrics = measure(input);
    expect(metrics['hedge.funding_unmatched'].value).toBe(false);
    expect(metrics['hedge.funding_gap_ratio'].value).toBe(0);
    expect(metrics['rollover.uncovered_funding_eth'].value).toBe(0);
    expect(JSON.stringify(metrics['hedge.funding_gap_ratio'].details)).toMatch(/intentionally floating 3 ETH \(slice F\)/);
    // Price risk is untouched: the pair still nets to zero on its own.
    expect(metrics['hedge.residual_usd'].value).toBe(0);
  });

  it('uses the remaining reconciled .3 ETH after a partial close, rather than the original .5', async () => {
    const input = await withSlices(await inputs({ qty: '0.3' }), [twoLeg('F', '0.3', '0.3')]);
    const adapted = riskMeasurements(scope, input, now);
    expect(adapted.fundingApplicability?.map(g => g.qty)).toEqual(['0.3', '0.3']);
    expect(adapted.metrics['rollover.uncovered_funding_eth'].value).toBe(0);
    expect(adapted.metrics['hedge.residual_usd'].value).toBe(0);
  });
  it('exempts only what both legs actually hold — a one-legged remainder still needs coverage', async () => {
    const input = await withSlices(await inputs(), [twoLeg('F', '3', '1')]);
    const metrics = measure(input);
    expect(metrics['hedge.funding_unmatched'].value).toBe(true);
    expect(metrics['rollover.uncovered_funding_eth'].value).toBe(4); // 2 on each leg's source
  });

  it.each([
    ['a contract that is not reconciled', { status: 'external-change' as const }],
    ['slice evidence older than 12 seconds', { age: 13 }],
    ['slice evidence from the future', { age: -1 }],
    ['slice evidence from another credential', { credentialId: 'another-account' }],
    ['a reconciliation on a different reading than this report', { actual: '2.5' }],
  ])('grants nothing for %s', async (_name, opts) => {
    const input = await withSlices(await inputs(), [twoLeg('F', '3', '3')], opts);
    expect(measure(input)['hedge.funding_unmatched'].value).toBeNull();
    expect(status(input, 'hedge.hl_size_gap_eth')).toBe('UNKNOWN');
  });

  it('grants nothing to a Boros-hedge slice — it is meant to be covered', async () => {
    const input = await withSlices(await inputs(), [twoLeg('B', '3', '3', 'boros-hedge')]);
    expect(measure(input)['hedge.funding_unmatched'].value).toBe(true);
  });

  it('refuses slice evidence that claims more than the position holds', async () => {
    const input = await withSlices(await inputs(), [twoLeg('F', '4', '4')]);
    const metrics = measure(input);
    expect(metrics['hedge.funding_unmatched'].value).toBeNull();
    expect(riskMeasurements(scope, input, now).fundingEvidence?.reasons.join('; ')).toMatch(/exceeds held position/);
  });

  it('checks the 0.36 a strategy hedges with Boros and explains the 3.67 that floats', async () => {
    const boros = [{ venue: 'OKX', side: 'LONG' as const, size: '0.36' }, { venue: 'HYPERLIQUID', side: 'SHORT' as const, size: '0.36' }];
    const unclaimed = await withSlices(await inputs({ qty: '4.03', boros }), []);
    expect(status(unclaimed, 'hedge.hl_size_gap_eth')).toBe('CRITICAL');
    const claimed = await withSlices(await inputs({ qty: '4.03', boros }), [twoLeg('F', '3.67', '3.67')]);
    const metrics = measure(claimed);
    expect(metrics['hedge.funding_unmatched'].value).toBe(false);
    expect(metrics['hedge.funding_gap_ratio'].value).toBe(0);
    expect(status(claimed, 'hedge.hl_size_gap_eth')).toBe('OK');
  });

  it('keeps an over-covered source a gap, and says coverage is judged per source, not per strategy', async () => {
    const input = await withSlices(await inputs({ boros: [{ venue: 'OKX', side: 'LONG', size: '1' }] }), [twoLeg('F', '3', '3')]);
    const metrics = measure(input);
    expect(metrics['hedge.funding_unmatched'].value).toBe(true); // Boros on OKX with nothing left to cover
    expect(JSON.stringify(metrics['hedge.funding_gap_ratio'].details)).toMatch(/per source, not per strategy/);
  });

  it('keeps the price gap of an unequal pair while exempting its matched floating part', async () => {
    const input = await withSlices(await inputs({ qty: '3', shortQty: '2.5' }), [twoLeg('F', '3', '2.5')]);
    const metrics = measure(input);
    expect(metrics['hedge.residual_usd'].value).toBe(1500); // 0.5 ETH net long at 3000
    expect(status(input, 'hedge.perp_net_eth')).not.toBe('OK');
    expect(metrics['rollover.uncovered_funding_eth'].value).toBe(0.5); // the unpaired long still needs Boros
  });

  it('still flags Boros held the wrong way on an exempt source', async () => {
    const input = await withSlices(await inputs({ qty: '4', shortQty: '3', boros: [{ venue: 'OKX', side: 'SHORT', size: '1' }] }), [twoLeg('F', '3', '3')]);
    expect(measure(input)['hedge.direction_match'].value).toBe(false);
  });

  it('cannot prove anything on an account the producer does not fully read, and keeps a prior CRITICAL', async () => {
    const input = await withSlices(await inputs(), [twoLeg('F', '3', '3')]);
    // A holding with no exposure leg cannot be read fully.
    input.positions.data!.positions.push({ symbol: 'GATE_FUTURE_HYPE_USDT', positionQty: '10', markPrice: '30', upnl: '0', updateTime: String(now * 1000) } as never);
    const metrics = measure(input);
    expect(metrics['hedge.funding_unmatched'].value).toBeNull();
    // Once its leg is read, the lone HYPE leg is an orphan, not UNKNOWN.
    input.positions.data!.exposure.push({ base: 'HYPE', legs: [{ symbol: 'GATE_FUTURE_HYPE_USDT', exchange: 'GATE', base: 'HYPE', quote: 'USDT', side: 'LONG', qty: 10, value: 300 }] } as never);
    expect(measure(input)['hedge.funding_unmatched'].value).toBe(true);
    const prior = { 'hedge.hl_size_gap_eth': { status: 'CRITICAL' as const, criticalMetrics: ['hedge.funding_unmatched'] } };
    expect(evaluateRisk(scope, metrics, now, prior).checks.find((c) => c.id === 'hedge.hl_size_gap_eth')!.status).toBe('CRITICAL');
  });

  it('reports the exemption as UNKNOWN, not empty, when a floating slice cannot be proven now', async () => {
    const known = riskMeasurements(scope, await withSlices(await inputs(), [twoLeg('F', '3', '3')]), now);
    expect(known.fundingApplicability).toHaveLength(2);
    const unproven = riskMeasurements(scope, await withSlices(await inputs(), [twoLeg('F', '3', '3')], { status: 'external-change' }), now);
    expect(unproven.fundingApplicability).toBeNull();
    expect(riskMeasurements(scope, await inputs(), now).fundingApplicability).toBeNull(); // slices unread
    expect(riskMeasurements(scope, await withSlices(await inputs(), []), now).fundingApplicability).toEqual([]);
  });

  it('keeps independently proven BTC funding danger while ETH applicability is unknown', async () => {
    const input = await withSlices(await inputs(), [twoLeg('F', '3', '3')], { status: 'external-change' });
    input.positions.data!.positions.push({ symbol: 'BYBIT_FUTURE_BTC_USDT', positionQty: '1', markPrice: '60000', upnl: '0' } as never);
    input.positions.data!.exposure.push({ base: 'BTC', legs: [{ symbol: 'BYBIT_FUTURE_BTC_USDT', exchange: 'BYBIT', side: 'LONG', qty: 1, quote: 'USDT', value: 60000 }] } as never);
    const adapted = riskMeasurements(scope, input, now);
    expect(adapted.fundingApplicability).toBeNull();
    expect(adapted.metrics['hedge.funding_unmatched'].value).toBe(true);
    expect(status(input, 'hedge.hl_size_gap_eth')).toBe('CRITICAL');
    expect(adapted.metrics['hedge.funding_material_gap_ratio'].lowerBound).toBe(true);
  });
  it('versions the continuous-gap identity with the exemption, unchanged when there is none', async () => {
    const input = await inputs();
    const legs = input.positions.data!.exposure[0].legs;
    const plain = fundingGapFingerprint(legs, [], scope);
    expect(fundingGapFingerprint(legs, [], scope, [])).toBe(plain);
    expect(fundingGapFingerprint(legs, [], scope, [{ symbol: LONG, side: 'LONG', qty: '3' }])).not.toBe(plain);
    // tests/monitor/test_funding_applicability.py pins the monitor to this exact identity.
    expect(fundingGapFingerprint(legs, [], scope, [{ symbol: LONG, side: 'LONG', qty: '1' }, { symbol: SHORT, side: 'SHORT', qty: '1' }]))
      .toBe('["object",[["account_id",["number","0000000000000000"]],["boros",["array",[]]],["floating",["array",[["array",[["string","HYPERLIQUID_FUTURE_ETH_USDC"],["string","SHORT"],["number","3ff0000000000000"]]],["array",[["string","OKX_FUTURE_ETH_USDT"],["string","LONG"],["number","3ff0000000000000"]]]]]],["perps",["array",[["array",[["string","HYPERLIQUID_FUTURE_ETH_USDC"],["string","HYPERLIQUID"],["string","SHORT"],["number","4008000000000000"]]],["array",[["string","OKX_FUTURE_ETH_USDT"],["string","OKX"],["string","LONG"],["number","4008000000000000"]]]]]],["root",["string","0x1111111111111111111111111111111111111111"]]]]');
  });
});
