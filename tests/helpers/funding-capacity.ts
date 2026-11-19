/**
 * Offline capacity simulation for the settled-history collector (ticket 08).
 * Nine fake venues serve real row shapes on their real page caps, spacing and
 * mixed 1h/4h/8h cadences; the refresher itself is production code. Rounds run
 * on the fake clock, so one simulated day costs a minute, not a day.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { vi } from 'vitest';
import { FundingHistoryCache, legKey, type HistoryLegKey, type HistoryRoundReport } from '../../src/core/funding/history-cache';
import {
  createFundingHistoryRefresher,
  HISTORY_BUDGET,
  type FundingHistorySource,
  type HistoryBudget,
  type HistorySourcePage,
} from '../../src/core/funding/history-collector';
import { legDue } from '../../src/core/funding/history-due';
import { rangeAt } from '../../src/core/funding/history-records';
import { DERIBIT_HISTORY_API, GATE_ARCHIVE_API, KRAKEN_HISTORY_API, LIGHTER_HISTORY_API, OKX_ARCHIVE_API } from '../../src/core/funding/history-sources';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const ROUND_MS = 10 * 60_000;
/** The collector never backfills past a year, so a window is complete at exactly this span. */
const FLOOR_DAYS = 365;

/** The venues production collects, with the page caps and cadences their adapters see. */
export interface CapacityVenue {
  venue: string;
  /** Must be the API the venue's adapter reports: it decides the source boundary at 365 days. */
  api: string;
  everyHours: 1 | 4 | 8;
  /** Rows the venue returns per page. */
  limit: number;
  /** Longest window the endpoint serves (Gate's and OKX's archives reach a year). */
  maxDays?: number;
  /** Longest span per read, when the venue caps it (Lighter's 750 hourly rows). */
  maxSegmentDays?: number;
  row(contractId: string, at: number, rate: string): Record<string, unknown>;
}

const BINANCE = '/fapi/v1/fundingRate';
const ASTER = '/fapi/v3/fundingRate';
const BYBIT = '/v5/market/funding/history';
const HYPERLIQUID = 'info:fundingHistory';

/** `{ symbol|instId|coin, rate }` rows stamped on the settlement hour. */
const onHour = (key: string, timeKey: string, rateKey: string) => (contractId: string, at: number, rate: string) =>
  ({ [key]: contractId, [timeKey]: at, [rateKey]: rate });

/** The nine production venues: 1h on Hyperliquid, Kraken, Deribit and Lighter, 4h on OKX, 8h on the rest. */
export const CAPACITY_VENUES: CapacityVenue[] = [
  { venue: 'BINANCE', api: BINANCE, everyHours: 8, limit: 1_000, row: onHour('symbol', 'fundingTime', 'fundingRate') },
  { venue: 'ASTER', api: ASTER, everyHours: 8, limit: 1_000, row: onHour('symbol', 'fundingTime', 'fundingRate') },
  { venue: 'BYBIT', api: BYBIT, everyHours: 8, limit: 200,
    row: (id, at, rate) => ({ symbol: id, fundingRateTimestamp: String(at), fundingRate: rate }) },
  { venue: 'OKX', api: OKX_ARCHIVE_API, everyHours: 4, limit: 400, maxDays: 365,
    row: onHour('instId', 'fundingTime', 'realizedRate') },
  { venue: 'HYPERLIQUID', api: HYPERLIQUID, everyHours: 1, limit: 500, row: onHour('coin', 'time', 'fundingRate') },
  { venue: 'GATE', api: GATE_ARCHIVE_API, everyHours: 8, limit: 1_000, maxDays: 365,
    row: (id, at, rate) => ({ contract: id, t: at / 1_000, r: rate }) },
  // Kraken returns its full ~1y hourly history in one unpaginated array (`relativeFundingRate`).
  { venue: 'KRAKEN', api: KRAKEN_HISTORY_API, everyHours: 1, limit: 10_000,
    row: (id, at, rate) => ({ symbol: id, timestamp: new Date(at).toISOString(), relativeFundingRate: Number(rate) }) },
  // Deribit caps each call at 744 hourly rows (31 d); 30-day segments fit in one request (`interest_1h`).
  { venue: 'DERIBIT', api: DERIBIT_HISTORY_API, everyHours: 1, limit: 744, maxSegmentDays: 30,
    row: (id, at, rate) => ({ instrument_name: id, timestamp: at, interest_1h: Number(rate) }) },
  // Lighter reads at most a month per request below its 750-row cap; its rows are an
  // unsigned percent per hour plus a direction.
  { venue: 'LIGHTER', api: LIGHTER_HISTORY_API, everyHours: 1, limit: 750, maxSegmentDays: 30,
    row: (id, at) => ({ market: id, timestamp: at / 1_000, rate: '0.001', direction: 'long' }) },
];

/** A settlement a venue withholds until `until`: the collector must find and refill the gap. */
export interface CapacityDrop { venue: string; contractId: string; at: number; until: number }

export interface CapacityPage {
  venue: string;
  contractId: string;
  start: number;
  end: number;
  cursor: string | null;
  /** Simulated time the request started. */
  at: number;
}

export interface FakeVenue {
  source: FundingHistorySource;
  /** Every page request since the last reset, in order. */
  reads: CapacityPage[];
  /** Page requests over the whole simulation. */
  total: number;
}

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A venue that settles on a fixed grid back to its listing and pages by its real row cap. */
export function fakeVenue(venue: CapacityVenue, opts: {
  coins: string[]; listingAt: number; rate: (contractId: string) => string; drops: CapacityDrop[]; now: () => number;
}): FakeVenue {
  const fake: FakeVenue = { reads: [], total: 0, source: null as unknown as FundingHistorySource };
  const period = venue.everyHours * HOUR;
  const withheld = (contractId: string, at: number) => opts.drops.some((drop) => drop.venue === venue.venue
    && drop.contractId === contractId && drop.at === at && opts.now() < drop.until);
  const settlements = (contractId: string, after: number, end: number): number[] => {
    const out: number[] = [];
    for (let at = Math.floor(after / period) * period + period; at <= end; at += period) {
      if (at > opts.listingAt && !withheld(contractId, at)) out.push(at);
    }
    return out;
  };
  fake.source = {
    venue: venue.venue, api: venue.api, version: 'capacity-sim-v1',
    ...(venue.maxDays !== undefined ? { maxDays: venue.maxDays } : {}),
    ...(venue.maxSegmentDays !== undefined ? { maxSegmentDays: venue.maxSegmentDays } : {}),
    context: async (contractId) => (opts.coins.includes(contractId) ? {
      listing: { at: opts.listingAt, evidence: `${venue.venue}/${contractId}/listing-at`, kind: 'listed-at' as const },
      rules: [{ from: opts.listingAt, until: Number.MAX_SAFE_INTEGER, everyHours: venue.everyHours, anchor: 0,
        evidence: `${venue.venue}/${contractId}/cadence` }],
    } : null),
    page: (contractId, range, cursor, call): Promise<HistorySourcePage> =>
      call(`GET ${venue.venue} ${contractId} (${range.start}, ${range.end}] ${cursor ?? ''}`, async () => {
        const after = cursor === null ? range.start : Number(cursor);
        const all = settlements(contractId, after, range.end);
        const times = all.slice(0, venue.limit);
        const done = times.length === all.length;
        const rows = times.map((at) => venue.row(contractId, at, opts.rate(contractId)));
        fake.total += 1;
        fake.reads.push({ venue: venue.venue, contractId, start: range.start, end: range.end, cursor, at: Date.now() });
        return { rows, rawHash: sha([venue.venue, contractId, after, rows.length]), firstAt: times[0] ?? null,
          lastAt: times.at(-1) ?? null, cursor: done ? null : String(times.at(-1)), done };
      }),
  };
  return fake;
}

export interface LegState {
  /** Oldest proven record at the leg's own cutoff, or null before its first read. */
  coveredStart: number | null;
  /** The leg's records prove a whole 365-day span at its cutoff, gaps aside. */
  covered: boolean;
  /** The 365-day span is proven and no settlement in it is missing. */
  complete: boolean;
}

export interface RoundCapture {
  index: number;
  at: number;
  cutoff: number;
  report: HistoryRoundReport;
  durationMs: number;
  requests: number;
  venues: Record<string, { requests: number; stopped: string | null }>;
  /** Legs `legDue` before the round; each must be read to the cutoff in it. */
  due: number;
  /** Due legs the round did not read from a day before their newest record to the cutoff. */
  missedIncremental: string[];
  /** Every leg was already complete when the round started: no backfill work left. */
  steady: boolean;
}

export interface CapacitySample {
  index: number;
  at: number;
  venue: string;
  coverage: string;
  fresh: boolean;
  eligible: boolean;
}

export interface CapacityResult {
  rounds: RoundCapture[];
  legs: Array<{ venue: string; contractId: string; completeAt: number | null; completeRound: number | null;
    reviewed: number | null }>;
  samples: CapacitySample[];
  /** Violations of the ticket's acceptance, each naming the round it happened in. */
  violations: string[];
  /** First round with no backfill left. */
  steadyRound: number | null;
  /** Real milliseconds the whole run took (the clock is simulated). */
  elapsedMs: number;
}

export interface CapacityProfile {
  coins: string[];
  venues?: CapacityVenue[];
  start: number;
  rounds: number;
  intervalMs?: number;
  budget?: Partial<HistoryBudget>;
  drops?: CapacityDrop[];
  /** Days of history each venue has; the backfill floor is 365. */
  historyDays?: number;
  /** Evaluate a 365-day pair per venue every this many rounds, end to end. */
  sampleEvery?: number;
}

/**
 * Runs `rounds` refresher rounds on the fake clock and checks the ticket's
 * acceptance: every round inside the caps and deadline, every due leg read
 * incrementally, no leg's proven range shrinking or window disappearing, and
 * a complete pair evaluating complete once steady.
 */
export async function simulate(profile: CapacityProfile): Promise<CapacityResult> {
  const startedReal = performance.now();
  const venues = profile.venues ?? CAPACITY_VENUES;
  const interval = profile.intervalMs ?? ROUND_MS;
  const budget: HistoryBudget = { ...HISTORY_BUDGET, ...profile.budget };
  const listingAt = profile.start - (profile.historyDays ?? 400) * DAY;
  const drops = profile.drops ?? [];
  const sampleEvery = profile.sampleEvery ?? 0;
  const fakes = new Map(venues.map((venue) => [venue.venue, fakeVenue(venue, {
    coins: profile.coins, listingAt, drops, now: Date.now,
    rate: (contractId) => `0.0000${(contractId.length % 9) + 1}`,
  })]));
  const keys: HistoryLegKey[] = profile.coins.flatMap((contractId) => venues.map((venue) => ({ venue: venue.venue, contractId })));
  const cache = new FundingHistoryCache();
  const refresher = createFundingHistoryRefresher({
    cache, sources: [...fakes.values()].map((fake) => fake.source), legs: async () => keys, budget: profile.budget,
    random: () => 0,
  });
  const violations: string[] = [];
  const rounds: RoundCapture[] = [];
  const samples: CapacitySample[] = [];
  const problem = (message: string) => { if (!violations.includes(message)) violations.push(message); };
  const seen = new Map<string, LegState>();
  const completeAt = new Map<string, number>();
  const reviewed = new Map<string, number | null>();
  let steadyRound: number | null = null;
  // No request may start after the deadline; the round itself may finish one request's worst case later.
  const hardStopMs = budget.deadlineMs + budget.timeoutMs + budget.retryJitterMs[1];

  /** The incremental read is the one ending at the cutoff, a day before the leg's newest record. */
  const readToCutoff = (venue: string, contractId: string, start: number, cutoff: number) =>
    fakes.get(venue)!.reads.some((read) => read.contractId === contractId && read.end === cutoff && read.start === start);

  for (let index = 0; index < profile.rounds; index += 1) {
    const at = profile.start + index * interval;
    vi.setSystemTime(at);
    const before = cache.snapshot();
    const cutoff = Math.trunc(at / HOUR) * HOUR;
    const due = before ? keys.filter((key) => legDue(before.legs.get(legKey(key)), cutoff, null)) : [];
    const steady = seen.size > 0 && [...seen.values()].every((leg) => leg.covered);
    for (const fake of fakes.values()) fake.reads.length = 0;
    const pending = refresher.runOnce();
    await vi.runAllTimersAsync();
    const report = await pending;
    const reads = [...fakes.values()].flatMap((fake) => fake.reads);
    const missed = before ? due.filter((key) => {
      const leg = before.legs.get(legKey(key))!;
      if (!leg.records.head) return false;
      let newest = leg.records.records.size ? -Infinity : leg.records.head.cutoff;
      for (const variants of leg.records.records.values()) newest = Math.max(newest, variants[0]!.event.settledAt);
      return !readToCutoff(key.venue, key.contractId, Math.min(newest, cutoff) - DAY, cutoff);
    }) : [];
    const byVenue = Object.fromEntries(venues.map((venue) => [venue.venue,
      { requests: report.venues[venue.venue]?.requests ?? 0, stopped: report.venues[venue.venue]?.stopped ?? null }]));
    const durationMs = report.finishedAt - report.startedAt;
    rounds.push({ index, at, cutoff, report, durationMs, requests: report.requests, venues: byVenue, due: due.length,
      missedIncremental: missed.map((key) => `${key.venue}/${key.contractId}`), steady });
    if (report.outcome === 'failed') problem(`round ${index}: ${report.reason}`);
    if (report.requests > budget.globalRequests) problem(`round ${index}: ${report.requests} requests > ${budget.globalRequests}`);
    if (durationMs > hardStopMs) problem(`round ${index}: ${durationMs}ms > ${hardStopMs}ms hard stop`);
    if (steady && durationMs > budget.deadlineMs) problem(`round ${index}: steady round ${durationMs}ms > ${budget.deadlineMs}ms`);
    for (const [venue, tally] of Object.entries(byVenue)) {
      if (tally.requests > budget.venueRequests) problem(`round ${index}: ${venue} ${tally.requests} requests`);
      if (steady && tally.stopped === 'deadline') problem(`round ${index}: steady ${venue} hit the deadline`);
    }
    for (const read of reads) {
      if (read.at >= at + budget.deadlineMs) problem(`round ${index}: ${read.venue} request after the deadline`);
    }
    if (missed.length) problem(`round ${index}: incremental reads cut for ${missed.map((key) => key.contractId).join(',')}`);

    const snapshot = cache.snapshot();
    for (const key of keys) {
      const id = legKey(key);
      const leg = snapshot?.legs.get(id);
      const head = leg?.records.head;
      const covered = head ? rangeAt(leg!.records.covered, head.cutoff) ?? null : null;
      const gaps = leg?.gaps?.length ?? 0;
      const covers = !!covered && covered.start <= head!.cutoff - FLOOR_DAYS * DAY;
      const state: LegState = { coveredStart: covered?.start ?? null, covered: covers, complete: covers && gaps === 0 };
      const was = seen.get(id);
      if (was?.coveredStart != null && state.coveredStart != null && state.coveredStart > was.coveredStart) {
        problem(`round ${index}: ${key.venue}/${key.contractId} proven range shrank`);
      }
      if (state.complete && !completeAt.has(id)) completeAt.set(id, at);
      // Once the year is proven, no later snapshot may drop it back to UNKNOWN. A venue that
      // withholds a settlement makes the window `partial` with a gap, which is ticket 03's job.
      if (was?.covered && !state.covered) problem(`round ${index}: ${key.venue}/${key.contractId} lost its 365-day span`);
      seen.set(id, state);
      if (leg?.review?.end != null) reviewed.set(id, leg.review.end);
    }
    if (steady && steadyRound === null) steadyRound = index;
    if (sampleEvery && index % sampleEvery === sampleEvery - 1) {
      const underlying = profile.coins[0]!;
      for (const venue of venues.slice(1)) {
        const result = cache.evaluate({ underlying, days: 365, short: { venue: venue.venue, contractId: underlying },
          long: { venue: venues[0]!.venue, contractId: underlying } }, at);
        samples.push({ index, at, venue: venue.venue, coverage: result?.coverage ?? 'unknown', fresh: result?.fresh ?? false,
          eligible: result?.historyEligible ?? false });
        const both = seen.get(legKey({ venue: venue.venue, contractId: underlying }))?.complete
          && seen.get(legKey({ venue: venues[0]!.venue, contractId: underlying }))?.complete;
        if (both && !(result?.coverage === 'complete' && result.fresh && result.historyEligible)) {
          problem(`round ${index}: ${venue.venue}/${underlying} pair ${result?.coverage ?? 'missing'} fresh=${result?.fresh ?? false} eligible=${result?.historyEligible ?? false}`);
        }
      }
    }
  }

  const legs = keys.map((key) => ({ venue: key.venue, contractId: key.contractId,
    completeAt: completeAt.get(legKey(key)) ?? null,
    completeRound: completeAt.has(legKey(key)) ? rounds.findIndex((round) => round.at === completeAt.get(legKey(key))) : null,
    reviewed: reviewed.get(legKey(key)) ?? null }));
  for (const leg of legs) {
    if (leg.completeAt === null) problem(`${leg.venue}/${leg.contractId}: 365-day window never completed`);
  }
  return { rounds, legs, samples, violations, steadyRound, elapsedMs: Math.round(performance.now() - startedReal) };
}
