import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPACITY_VENUES, HOUR, simulate } from '../helpers/funding-capacity';

/** A simulated Monday, one minute after midnight: rounds start at HH:01 like production. */
const START = Date.UTC(2026, 10, 5, 0, 1);
const SIX_HOURS = 36;

beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => { vi.useRealTimers(); });

describe('funding history capacity', () => {
  it('runs a cold six hours of three coins across eight venues inside every round\'s caps', async () => {
    const result = await simulate({ coins: ['BTC', 'ETH', 'SOL'], start: START, rounds: SIX_HOURS, sampleEvery: 6 });
    expect(result.violations).toEqual([]);
    expect(result.rounds).toHaveLength(SIX_HOURS);
    // Cold rounds spend their whole cap; once the year is proven a round often sends nothing.
    expect(result.rounds.some((round) => round.requests > 0)).toBe(true);
    for (const round of result.rounds) {
      expect(round.requests).toBeLessThanOrEqual(240);
      expect(round.durationMs).toBeLessThanOrEqual(4 * 60_000);
      for (const venue of CAPACITY_VENUES) expect(round.venues[venue.venue]!.requests).toBeLessThanOrEqual(80);
    }
    // The cold year is proven for every leg well inside the six hours, and nothing is read twice.
    const year = result.legs.filter((leg) => leg.completeAt !== null);
    expect(year).toHaveLength(3 * CAPACITY_VENUES.length);
    expect(result.rounds.flatMap((round) => round.missedIncremental)).toEqual([]);
    // A 365-day pair stays complete and fresh once the cold year is proven, sample after sample.
    const last = Math.max(...year.map((leg) => leg.completeRound!));
    const steady = result.samples.filter((sample) => sample.index > last);
    expect(steady.length).toBeGreaterThan(3);
    expect(steady.filter((sample) => sample.coverage !== 'complete' || !sample.fresh || !sample.eligible)).toEqual([]);
  }, 120_000);

  it('loses only older backfill and review when a round runs out of requests, and catches up next round', async () => {
    // Twenty requests a round cannot fill a cold year at once: the cut must fall on
    // backfill/review, never on the incremental reads that keep current windows complete.
    const result = await simulate({ coins: ['BTC', 'ETH'], start: START, rounds: 48, budget: { globalRequests: 20 } });
    expect(result.rounds.filter((round) => round.requests > 20)).toEqual([]);
    const truncated = result.rounds.filter((round) => Object.values(round.venues).some((venue) => venue.stopped));
    expect(truncated.length).toBeGreaterThan(0);
    expect(truncated.every((round) => Object.values(round.venues).some((venue) => venue.stopped === 'budget-exhausted'))).toBe(true);
    expect(result.rounds.flatMap((round) => round.missedIncremental)).toEqual([]);
    // Nothing a stop cut is lost: every leg's year is still proven, and each stopped venue
    // resumes spending within a few rounds as the venues ahead of it finish their backfill.
    expect(result.legs.filter((leg) => leg.completeAt === null)).toEqual([]);
    expect(result.violations).toEqual([]);
    for (const round of truncated) {
      for (const [venue, tally] of Object.entries(round.venues)) {
        if (!tally.stopped) continue;
        const resumes = result.rounds.slice(round.index + 1, round.index + 6)
          .some((later) => later.venues[venue]!.stopped === null || later.venues[venue]!.requests > 0);
        expect(resumes).toBe(true);
      }
    }
  }, 120_000);

  it('fills a settlement its venue first withheld, and still reads every due leg', async () => {
    // BINANCE/BTC misses the 00:00 settlement until 02:00: caught as a gap, then refilled.
    const result = await simulate({ coins: ['BTC', 'ETH'], start: START, rounds: 24,
      drops: [{ venue: 'BINANCE', contractId: 'BTC', at: START - 60_000, until: START + 2 * HOUR }] });
    expect(result.violations).toEqual([]);
    expect(result.rounds.flatMap((round) => round.missedIncremental)).toEqual([]);
    const at = (leg: { completeRound: number | null }) => result.rounds[leg.completeRound ?? -1]?.at ?? -Infinity;
    const delayed = result.legs.find((leg) => leg.venue === 'BINANCE' && leg.contractId === 'BTC')!;
    expect(at(delayed)).toBeGreaterThanOrEqual(START + 2 * HOUR);
    expect(at(delayed)).toBeLessThan(START + 3 * HOUR);
    // Every other leg proved its year before the withheld settlement was released.
    for (const leg of result.legs.filter((other) => other !== delayed)) {
      expect(leg.completeAt).not.toBeNull();
      expect(at(leg)).toBeLessThan(START + 2 * HOUR);
    }
  }, 120_000);
});
