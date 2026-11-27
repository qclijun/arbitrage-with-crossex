import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rolloverEvidence } from '../../src/server/rolloverEvidence';
import { evaluateRisk, MIN_ORDER_VALUE_USD, type RiskScope } from '../../src/core/risk';
import type { AppDeps } from '../../src/server/app';

const now = 1792280000, size = 3.9888313, OLD = 1793318400, NEW = 1795737600;
const address = '0x' + 'c'.repeat(40);
const scope: RiskScope = { credentialId: 'fixture', address, accountId: 0, pool: 'account' };
const headers = { host: 'localhost:6688', 'x-arb-token': 'synthetic-token' };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const market = (marketId: number, venue: string, maturity: number, extra: Record<string, unknown> = {}) =>
  ({ marketId, venue, base: 'ETH', tokenId: 2, collateral: 'ETH', maturity, closeOnly: false, paused: false, spreadVenues: null, ...extra });

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
  vi.stubEnv('BOROS_ROOT_ADDRESS', address);
  const positions = [198, 196].map((marketId, i) => ({ marketId, marketAcc: address + '000002ffffff',
    tokenId: 2, base: 'ETH', venue: i ? 'HYPERLIQUID' : 'OKX', side: i ? 'SHORT' : 'LONG', sizeToken: size,
    entryApr: i ? .077667 : .031072, maturity: OLD, notionalUsd: size * 2500 as number | null, spreadVenues: null as string[] | null }));
  const asset = { risk: { version: 2, address, accountId: 0, positionsComplete: true, stale: false, observedAt: now * 1000, positions } };
  const context = { markets: [market(198, 'OKX', OLD), market(196, 'Hyperliquid', OLD), market(213, 'OKX', NEW), market(209, 'Hyperliquid', NEW)],
    spreadMarkets: [] as ReturnType<typeof market>[] };
  const legs = [198, 196, 213, 209].map((marketId, i) => ({ marketId, base: 'ETH', venue: i % 2 ? 'Hyperliquid' : 'OKX',
    direction: i === 0 || i === 3 ? 'short' : 'long', bookStatus: 'ok', execApr: .06, midApr: .06 as number | null,
    slippageApr: i < 2 ? .005 : .0025, sizeWithinTolerance: 10, sizing: { deltaSize: i === 0 || i === 3 ? -size : size,
      orderSide: i === 0 || i === 3 ? 'short' : 'long' } }));
  const step = (rows: typeof legs, maturity: number) => ({ simulation: { legs: rows, collateral: 'ETH', collateralPriceUsd: 2500,
    secondsToMaturity: maturity - now, estSpreadApr: .025, takerDragApr: .001, reasons: [] as string[] }, gate: { warnings: [] as string[] } });
  const sim = { simulatedAtMs: now * 1000, gasBalanceUsd: 5,
    exit: step(legs.slice(0, 2), OLD), entry: step(legs.slice(2), NEW),
    gate: { blockers: [] as { code: string; message: string }[], warnings: [],
      margin: { need: .04, availableBefore: .06, availableAfterExit: .1 as number | null, availableAfter: .06 as number | null, shortfall: 0 } },
    venue: { status: 'Succeed', orders: legs.map((l, i) => ({ marketId: l.marketId, action: i < 2 ? 'close' : 'open', filled: true,
      matchedSize: size, error: null as string | null })) } };
  const calls: { method: string; url: string; body: unknown }[] = [];
  const app = Fastify();
  let stale = false, fails = false;
  let simulator: ((q: number, body: { exit: { legs: { marketId: number; size: number }[] } }) => typeof sim) | null = null;
  const replyData = (data: unknown) => ({ ok: true, data, meta: { ts: now * 1000, credentialId: 'fixture', stale } });
  app.get('/api/asset-view/:address', async req => { calls.push({ method: req.method, url: req.url, body: req.body }); return replyData(asset); });
  app.get('/api/boros/pair/context', async req => { calls.push({ method: req.method, url: req.url, body: req.body }); return replyData(context); });
  app.post('/api/boros/roll/simulate', async (req, reply) => {
    calls.push({ method: req.method, url: req.url, body: req.body });
    const body = req.body as { exit: { legs: { marketId: number; size: number }[] } };
    return fails ? reply.code(503).send({ ok: false })
      : { ok: true, data: simulator ? simulator(body.exit.legs[0].size, body) : sim, meta: { ts: now * 1000, credentialId: 'fixture', stale } };
  });
  const read = async (selected = scope) => {
    try { return await rolloverEvidence(app, {} as AppDeps, selected, headers); }
    finally { await app.close(); }
  };
  const resize = (q: number) => {
    const result = structuredClone(sim);
    for (const s of [result.exit, result.entry]) for (const leg of s.simulation.legs) leg.sizing.deltaSize = Math.sign(leg.sizing.deltaSize) * q;
    result.venue.orders.forEach(o => { o.matchedSize = q; });
    return result;
  };
  return { asset, context, sim, legs, calls, read, resize, setSimulator: (fn: NonNullable<typeof simulator>) => { simulator = fn; },
    setStale: () => { stale = true; }, setFailure: () => { fails = true; } };
}
const atomic = (m: Awaited<ReturnType<ReturnType<typeof fixture>['read']>>) =>
  evaluateRisk(scope, m, now).checks.find(c => c.id === 'rollover.incremental_margin_usd')!;

describe('position-derived read-only roll evidence', () => {
  it('derives the batch from live positions and reports actual-size net APR and atomic margin', async () => {
    const f = fixture(), metrics = await f.read();
    expect(f.calls.map(c => c.method + ' ' + c.url)).toEqual(['GET /api/asset-view/' + address,
      'GET /api/boros/pair/context?address=' + address, 'POST /api/boros/roll/simulate']);
    expect(f.calls[2].body).toMatchObject({ exit: { legs: [{ marketId: 198, direction: 'short', slippageApr: .005, size }, { marketId: 196, direction: 'long', slippageApr: .005, size }] },
      entry: { legs: [{ marketId: 213, direction: 'long', size }, { marketId: 209, direction: 'short', size }] } });
    expect(metrics['rollover.next_net_apr'].value).toBeCloseTo(.024);
    expect(metrics['rollover.depth_coverage_ratio'].value).toBe(1);
    expect(metrics['rollover.atomic_batch_ready'].value).toBe(true);
    expect(metrics['rollover.roll_path'].value).toBe('FULL_PREVIEW');
    expect(metrics['rollover.atomic_margin_need_usd'].value).toBe(100);
    expect(metrics['rollover.atomic_available_after_usd'].value).toBe(150);
    expect(metrics['rollover.remaining_usd'].value).toBeCloseTo(2 * size * 2500);
    expect(metrics['rollover.rolled_usd'].value).toBe(0);
    expect(metrics['rollover.batch_size_usd'].value).toBeCloseTo(2 * size * 2500);
    expect(metrics['rollover.post_roll_coverage']).toBeUndefined();
    expect(metrics['rollover.atomic_batch_ready'].details).toContainEqual(expect.objectContaining({ label: 'Execution receipt', value: expect.stringContaining('UNKNOWN') }));
    expect(metrics['rollover.roll_path'].details).toContainEqual(expect.objectContaining({ label: 'Batch', value: expect.stringContaining('#198') }));
    const check = atomic(metrics);
    expect(check.label).toBe('6. 原子展期预检与保证金');
    expect(check.status).toBe('WARNING');
    expect(metrics['rollover.execution_admission'].value).toBe('UNKNOWN');
    expect(evaluateRisk(scope, metrics, now + 121).checks.find(c => c.id === check.id)?.status).toBe('UNKNOWN');
  });
  it('keeps a refused batch and unknown after-state visible despite a zero default shortfall', async () => {
    const f = fixture();
    f.sim.venue.status = 'Refused'; f.sim.venue.orders.forEach(o => { o.filled = false; });
    f.sim.gate.blockers.push({ code: 'venue-refused', message: 'FOK not filled' });
    f.sim.gate.margin.availableAfter = null; f.sim.gate.margin.availableAfterExit = null;
    f.legs[0].sizeWithinTolerance = 2;
    const metrics = await f.read();
    expect(metrics['rollover.full_batch_ready'].value).toBe(false);
    expect(metrics['rollover.atomic_batch_ready'].value).toBeNull();
    expect(metrics['rollover.atomic_available_after_usd'].value).toBeNull();
    expect(metrics['rollover.atomic_margin_shortfall_usd'].value).toBeNull();
    const check = atomic(metrics);
    expect(check.status).toBe('WARNING'); expect(check.coverageComplete).toBe(false);
  });
  it('keeps A′ available when full size fails but an independently simulated smaller batch succeeds', async () => {
    const f = fixture();
    f.setSimulator(q => {
      const s = f.resize(q);
      s.entry.simulation.legs[1].sizeWithinTolerance = 1.980117;
      if (q > 1.99) {
        s.venue.status = 'Refused'; s.venue.orders.forEach(o => { o.filled = false; });
        s.gate.blockers.push({ code: 'venue-refused', message: 'FOK depth insufficient' });
        s.gate.margin.availableAfter = null; s.gate.margin.availableAfterExit = null;
      }
      return s;
    });
    const m = await f.read();
    expect(m['rollover.full_batch_ready'].value).toBe(false);
    expect(m['rollover.atomic_batch_ready'].value).toBe(true);
    expect(m['rollover.roll_path'].value).toBe('A_PRIME');
    expect(m['rollover.batch_size_usd'].value).toBeCloseTo(2 * 1.98 * 2500);
    expect(m['rollover.depth_coverage_ratio'].value).toBe(1);
    expect(m['rollover.atomic_available_after_usd'].value).toBe(150);
    expect(m['rollover.atomic_batch_ready'].details).toContainEqual(expect.objectContaining({ label: 'Execution admission', value: expect.stringContaining('UNKNOWN') }));
    const c = atomic(m);
    expect(c.status).toBe('WARNING'); expect(c.coverageComplete).toBe(true);
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(2);
  });
  it('previews each batch alone and reports the worst one for a pair plus a spread leg in another pool', async () => {
    const f = fixture();
    f.asset.risk.positions.push({ marketId: 233, marketAcc: address + '000003ffffff', tokenId: 3, base: 'BTC', venue: 'HYPERLIQUID',
      side: 'SHORT', sizeToken: .18, entryApr: .04, maturity: OLD, notionalUsd: .18 * 60000, spreadVenues: ['HYPERLIQUID', 'GATE'] });
    const spread = (id: number, maturity: number) => market(id, 'Hyperliquid', maturity, { base: 'BTC', tokenId: 3, collateral: 'BTC', spreadVenues: ['HYPERLIQUID', 'GATE'] });
    f.context.spreadMarkets.push(spread(233, OLD), spread(243, NEW), spread(249, NEW + 86400 * 35));
    f.setSimulator((q, body) => {
      if (body.exit.legs[0].marketId !== 233) return f.resize(q);
      const s = structuredClone(f.sim);
      const leg = (marketId: number, direction: string, slippageApr: number) => ({ ...s.exit.simulation.legs[0], marketId, base: 'BTC',
        direction, slippageApr, sizeWithinTolerance: .1, sizing: { deltaSize: direction === 'short' ? -q : q, orderSide: direction } });
      s.exit.simulation = { ...s.exit.simulation, legs: [leg(233, 'long', .005)], collateral: 'BTC', collateralPriceUsd: 60000 };
      s.entry.simulation = { ...s.entry.simulation, legs: [leg(243, 'short', .0025)], collateral: 'BTC', collateralPriceUsd: 60000, estSpreadApr: .01 };
      s.venue.orders = [{ marketId: 233, action: 'close', filled: true, matchedSize: q, error: null }, { marketId: 243, action: 'open', filled: true, matchedSize: q, error: null }];
      return s;
    });
    const m = await f.read();
    const posts = f.calls.filter(c => c.method === 'POST').map(c => c.body as { entry: { legs: { marketId: number }[] } });
    expect(posts.map(b => b.entry.legs.map(l => l.marketId))).toEqual(expect.arrayContaining([[213, 209], [243]]));
    // BTC spread: only 0.1 of 0.18 fits the book, so its batch is A′ and its net APR is the worst.
    expect(m['rollover.full_batch_ready'].value).toBe(false);
    expect(m['rollover.roll_path'].value).toBe('A_PRIME');
    expect(m['rollover.next_net_apr'].value).toBeCloseTo(.009);
    expect(m['rollover.remaining_usd'].value).toBeCloseTo(2 * size * 2500 + .18 * 60000);
    expect(m['rollover.atomic_margin_need_usd'].value).toBeCloseTo(100 + .04 * 60000);
  });
  it('accepts partial progress and previews only the remaining old size', async () => {
    const f = fixture();
    const rows = f.asset.risk.positions;
    rows.forEach(p => { p.sizeToken = size - 1; p.notionalUsd = (size - 1) * 2500; });
    rows.push(...rows.map(p => ({ ...p, marketId: p.marketId === 198 ? 213 : 209, maturity: NEW, sizeToken: 1, notionalUsd: 2500, entryApr: .05 })));
    f.setSimulator(q => f.resize(q));
    const m = await f.read();
    expect(m['rollover.remaining_usd'].value).toBeCloseTo(2 * (size - 1) * 2500);
    expect(m['rollover.rolled_usd'].value).toBe(5000);
    expect(m['rollover.batch_size_usd'].value).toBeCloseTo(2 * (size - 1) * 2500);
    expect(m['rollover.atomic_batch_ready'].value).toBe(true);
  });
  it('marks preview measurements NA when complete positions hold nothing to roll', async () => {
    const f = fixture(); f.asset.risk.positions = [];
    const m = await f.read();
    expect(m['rollover.roll_path'].value).toBe('DONE');
    expect(m['rollover.remaining_usd'].value).toBe(0);
    expect(m['rollover.atomic_batch_ready'].applicability).toBe('NA');
    expect(atomic(m).status).toBe('OK');
    expect(f.calls).toHaveLength(1);
  });
  it('treats a sub-minimum remainder as done instead of demanding an impossible batch', async () => {
    const f = fixture();
    // Exactly the minimum order value, which the venue also refuses.
    for (const p of f.asset.risk.positions) p.notionalUsd = MIN_ORDER_VALUE_USD;
    const m = await f.read();
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(0);
    expect(m['rollover.roll_path'].value).toBe('DONE');
    expect(m['rollover.roll_path'].details).toContainEqual(expect.objectContaining({ value: expect.stringContaining('sub-minimum') }));
    for (const id of ['rollover.atomic_batch_ready', 'rollover.next_net_apr', 'rollover.execution_admission',
      'rollover.full_batch_ready', 'rollover.batch_size_usd', 'rollover.atomic_margin_need_usd']) {
      expect(m[id]).toMatchObject({ value: null, applicability: 'NA', complete: true });
    }
    expect(atomic(m).status).toBe('OK');
    expect(evaluateRisk(scope, m, now).checks.find(c => c.id === 'rollover.next_net_apr')?.status).toBe('OK');
  });
  it('treats already-matured positions as done instead of previewing or demanding a roll batch', async () => {
    const f = fixture();
    for (const p of f.asset.risk.positions) p.maturity = now - 1;
    const m = await f.read();
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(0);
    expect(m['rollover.roll_path'].value).toBe('DONE');
    expect(m['rollover.remaining_usd'].value).toBe(0);
    expect(m['rollover.roll_path'].details).toContainEqual(expect.objectContaining({ value: 'Only matured Boros legs remain; no live legs to roll' }));
    expect(m['rollover.atomic_batch_ready']).toMatchObject({ value: null, applicability: 'NA', complete: true });
    expect(atomic(m).status).toBe('OK');
  });
  it('skips previews while the nearest maturity is outside the 14-day window', async () => {
    const f = fixture();
    vi.spyOn(Date, 'now').mockReturnValue((OLD - 15 * 86400) * 1000);
    f.asset.risk.observedAt = (OLD - 15 * 86400) * 1000;
    const m = await f.read();
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(0);
    expect(m['rollover.remaining_usd'].value).toBeCloseTo(2 * size * 2500);
    expect(m['rollover.atomic_batch_ready']).toMatchObject({ value: null, applicability: 'NA' });
  });
  it.each(['scope', 'subaccount', 'unpaired', 'no-target', 'maturity', 'stale', 'failed', 'partial-venue', 'partial-leg', 'missing-gas', 'fees', 'asset-time', 'sim-time'])(
    'fails closed for %s evidence', async kind => {
      const f = fixture();
      const selected = { ...scope };
      if (kind === 'scope') selected.address = '0x' + '1'.repeat(40);
      if (kind === 'subaccount') selected.accountId = 1;
      if (kind === 'unpaired') f.asset.risk.positions[0].sizeToken = 3;
      if (kind === 'no-target') f.context.markets = f.context.markets.filter(m => m.marketId !== 213);
      if (kind === 'maturity') f.sim.entry.simulation.secondsToMaturity += 86400;
      if (kind === 'stale') f.setStale();
      if (kind === 'failed') f.setFailure();
      if (kind === 'partial-venue') f.sim.venue.orders.pop();
      if (kind === 'partial-leg') f.sim.entry.simulation.legs[0].sizing.deltaSize = 2;
      if (kind === 'missing-gas') f.sim.gasBalanceUsd = NaN;
      if (kind === 'fees') f.sim.entry.simulation.reasons.push('fees assume fallback');
      if (kind === 'asset-time') f.asset.risk.observedAt = NaN;
      if (kind === 'sim-time') f.sim.simulatedAtMs = NaN;
      const m = await f.read(selected);
      if (kind === 'scope' || kind === 'subaccount') { expect(m).toEqual({}); expect(f.calls).toEqual([]); }
      else if (kind === 'fees') expect(m['rollover.next_net_apr'].value).toBeNull();
      else expect(m['rollover.atomic_batch_ready'].value).toBeNull();
      if (kind === 'unpaired' || kind === 'no-target') {
        expect(m['rollover.remaining_usd'].value).toBeNull();
        expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(0);
      }
    });
  it.each([0, null])('keeps batch readiness unknown for missing mid=%s despite in-tolerance execution', async mid => {
    const f = fixture();
    Object.assign(f.sim.exit.simulation.legs[0], { midApr: mid, execApr: .001 });
    const m = await f.read();
    expect(m['rollover.atomic_batch_ready'].value).toBeNull();
    expect(m['rollover.full_batch_ready'].value).toBeNull();
    expect(m['rollover.atomic_batch_ready'].details).toContainEqual(expect.objectContaining({ label: expect.stringContaining('Full remaining preview'), value: 'UNKNOWN' }));
    expect(atomic(m).status).not.toBe('OK');
  });
});
