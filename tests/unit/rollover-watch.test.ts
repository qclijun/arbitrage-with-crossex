import { describe, expect, it } from 'vitest';
import { rollGroups, floatingCarryApr, watchPreview, nextWatchProbe, watchRequest, type RollGroup, type RollMarket, type WatchSimulation } from '../../src/core/rolloverWatch';
import type { RiskBorosPosition } from '../../src/core/risk';

const now = 1792280000, OLD = 1793318400, NEW = 1795737600, LATER = NEW + 28 * 86400;
const acc = '0x' + 'c'.repeat(40) + '000002ffffff', btcAcc = '0x' + 'c'.repeat(40) + '000003ffffff';
const m = (marketId: number, venue: string, maturity: number, extra: Partial<RollMarket> = {}): RollMarket =>
  ({ marketId, venue, base: 'ETH', tokenId: 2, collateral: 'ETH', maturity, closeOnly: false, paused: false, spreadVenues: null, ...extra });
const pos = (marketId: number, side: 'LONG' | 'SHORT', sizeToken: number, maturity: number, extra: Partial<RiskBorosPosition> = {}) =>
  ({ marketId, marketAcc: acc, venue: null, side, sizeToken, maturity, entryApr: .05, markApr: null, mtmUsd: null,
    notionalUsd: sizeToken * 2500, settleFeeApr: null, ...extra }) as RiskBorosPosition;
const gateSpread = { base: 'BTC', tokenId: 3, collateral: 'BTC', spreadVenues: ['HYPERLIQUID', 'GATE'] };
const markets = [m(213, 'OKX', OLD), m(209, 'Hyperliquid', OLD), m(234, 'OKX', NEW), m(128, 'Hyperliquid', NEW),
  m(247, 'Hyperliquid', LATER), m(233, 'Hyperliquid', OLD, gateSpread), m(243, 'Hyperliquid', NEW, gateSpread),
  m(229, 'Hyperliquid', NEW, { base: 'BTC', tokenId: 3, collateral: 'BTC' })];

describe('rollGroups derives roll batches from live positions', () => {
  it('pairs equal-size opposite legs, keeps spread legs alone, skips dust and later maturities', () => {
    const set = rollGroups([pos(213, 'LONG', 3.988, OLD), pos(209, 'SHORT', 3.988, OLD),
      pos(233, 'SHORT', .18, OLD, { marketAcc: btcAcc, notionalUsd: 10800 }),
      pos(128, 'SHORT', 3.6, NEW), pos(196, 'SHORT', .0008, OLD - 86400, { notionalUsd: 2 })], markets, now);
    expect(set.maturity).toBe(OLD);
    expect(set.groups).toEqual([
      expect.objectContaining({ legs: [{ marketId: 233, targetId: 243, side: 'SHORT' }], collateral: 'BTC', newMaturity: NEW, size: .18, remainingUsd: 10800 }),
      expect.objectContaining({ legs: [{ marketId: 213, targetId: 234, side: 'LONG' }, { marketId: 209, targetId: 128, side: 'SHORT' }],
        collateral: 'ETH', oldMaturity: OLD, newMaturity: NEW, size: 3.988, remainingUsd: 2 * 3.988 * 2500, targetHeldUsd: 3.6 * 2500 }),
    ]);
  });
  it('picks the earliest maturity both legs share and never a close-only target', () => {
    const list = markets.map(x => x.marketId === 234 ? { ...x, closeOnly: true } : x).concat(m(250, 'OKX', LATER));
    const [g] = rollGroups([pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 1, OLD)], list, now).groups as RollGroup[];
    expect(g.newMaturity).toBe(LATER);
    expect(g.legs.map(l => l.targetId)).toEqual([250, 247]);
  });
  it.each([
    ['unpaired', [pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 2, OLD)], markets, /Unpaired/],
    ['no target', [pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 1, OLD)], markets.filter(x => x.marketId !== 234), /No later tradable/],
    ['ambiguous', [pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 1, OLD)], [...markets, m(235, 'OKX', NEW)], /Ambiguous/],
    ['unlisted', [pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 1, OLD)], markets.filter(x => x.marketId !== 213), /missing/],
  ])('reports %s legs as an unverified batch', (_name, positions, list, error) => {
    const { groups } = rollGroups(positions as RiskBorosPosition[], list as RollMarket[], now);
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) expect('error' in g && g.error).toMatch(error as RegExp);
  });
});

const pair = rollGroups([pos(213, 'LONG', 1, OLD), pos(209, 'SHORT', 1, OLD)], markets, now).groups[0] as RollGroup;
function simulation(size = 1): WatchSimulation {
  const req = watchRequest('0x', pair, size);
  const legs = [...req.exit.legs, ...req.entry.legs].map(l => ({ ...l, base: 'ETH', bookStatus: 'ok', midApr: .06, execApr: .06,
    sizeWithinTolerance: 1.98, sizing: { deltaSize: l.direction === 'short' ? -size : size, orderSide: l.direction } }));
  return { simulatedAtMs: now * 1000, gasBalanceUsd: 5,
    exit: { simulation: { legs: legs.slice(0, 2), collateral: 'ETH', secondsToMaturity: OLD - now } },
    entry: { simulation: { legs: legs.slice(2), collateral: 'ETH', secondsToMaturity: NEW - now } },
    gate: { blockers: [], warnings: [], margin: { need: .01, availableAfter: .1, availableAfterExit: .11, shortfall: 0 } },
    venue: { status: 'Succeed', orders: legs.map((l, i) => ({ marketId: l.marketId, action: i < 2 ? 'close' : 'open', filled: true, matchedSize: size, error: null })) },
  } as unknown as WatchSimulation;
}

describe('watchPreview policy', () => {
  it.each<{ mid?: number | null; exec: number; ready: boolean | null }>([
    { mid: 0, exec: .001, ready: null }, { exec: .001, ready: null }, { mid: null, exec: .001, ready: null },
    { mid: NaN, exec: .001, ready: null }, { mid: -.02, exec: -.019, ready: true }, { mid: -.02, exec: -.03, ready: false },
    { mid: .001, exec: 0, ready: true },
  ])('keeps zero/absent/nonfinite mids UNKNOWN without banning negative rates: %j', c => {
    const s = simulation(), leg = s.exit.simulation.legs[0];
    leg.execApr = c.exec;
    if (c.mid === undefined) delete (leg as Partial<typeof leg>).midApr; else Object.assign(leg, { midApr: c.mid });
    expect(watchPreview(s, pair, 1, now).ready).toBe(c.ready);
  });
  it.each(['refused', 'partial', 'missing-after', 'missing-gas', 'over-tolerance'])('is not ready for %s', kind => {
    const s = simulation();
    if (kind === 'refused') s.venue!.status = 'Refused';
    if (kind === 'partial') s.venue!.orders[0].matchedSize = .5;
    if (kind === 'missing-after') s.gate.margin.availableAfter = null;
    if (kind === 'missing-gas') s.gasBalanceUsd = null;
    if (kind === 'over-tolerance') s.entry.simulation.legs[0].execApr = .07;
    expect(watchPreview(s, pair, 1, now).ready).not.toBe(true);
  });
  it.each(['future', 'expired', 'wrong-target', 'collateral', 'maturity'])('throws for %s snapshots', kind => {
    const s = simulation();
    if (kind === 'future') s.simulatedAtMs += 1000;
    if (kind === 'expired') s.simulatedAtMs -= 121000;
    if (kind === 'wrong-target') s.entry.simulation.legs[0].marketId = 235;
    if (kind === 'collateral') s.entry.simulation.collateral = 'BTC';
    if (kind === 'maturity') s.entry.simulation.secondsToMaturity += 86400;
    expect(() => watchPreview(s, pair, 1, now)).toThrow();
  });
  it('bounds probe sizes by the grid and the minimum order value', () => {
    expect(nextWatchProbe(1.9801178, null, 2500)).toBe(1.98);
    expect(nextWatchProbe(2, 1, 2500)).toBe(.5);
    expect(nextWatchProbe(.001, null, 2500)).toBeNull();
    expect(nextWatchProbe(1, null, null)).toBeNull();
  });
});

describe('floatingCarryApr', () => {
  it('receives on SHORT legs, pays on LONG legs, and stays unknown on a missing rate', () => {
    const rates: Record<number, number> = { 213: .0933, 209: .0892, 233: .0359 };
    expect(floatingCarryApr(pair, id => rates[id])).toBeCloseTo(-.0041);
    expect(floatingCarryApr({ legs: [{ marketId: 233, targetId: 243, side: 'SHORT' }] }, id => rates[id])).toBeCloseTo(.0359);
    expect(floatingCarryApr(pair, () => null)).toBeNull();
  });
});
