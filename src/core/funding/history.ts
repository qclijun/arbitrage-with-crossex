/** Pure settled-funding evidence checks. Adapters must supply proven history, never current quotes. */
import { sourceBoundary } from './history-sources';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const HISTORY_DAYS = [7, 30, 90, 180, 365] as const;
export type HistoryDays = typeof HISTORY_DAYS[number];
/**
 * The trailing day, read beside the ranked windows so a row shows whether the
 * spread its history ranks is still being earned. It is the same settled evidence
 * under the same gate, but never a window that is ranked, previewed or collected:
 * `HISTORY_DAYS` alone stays the list the collector proves and the preview accepts.
 */
export const RECENT_DAYS = 1 as const;
/** A window the settled evidence can be read over: a ranked one, or the trailing day. */
export type ReadableDays = HistoryDays | typeof RECENT_DAYS;
export const isReadableDays = (n: number): n is ReadableDays =>
  n === RECENT_DAYS || (HISTORY_DAYS as readonly number[]).includes(n);
export type Coverage = 'complete' | 'partial' | 'unknown' | 'unsupported';

export interface SettledFundingEvent {
  settledAt: number;
  /** Source timestamp before a separately proved settlement-hour mapping. */
  rawTime?: number;
  timeMappingEvidence?: string;
  rate: string;
  /** Null when the historical cadence has not been independently established. */
  intervalHours: number | null;
  status: 'settled' | 'predicted';
  /** A special economic event can share a timestamp with the regular settlement. */
  kind: 'regular' | 'special';
  evidence: string;
}

export interface FundingRuleSegment {
  /** Effective settlement-time range [from, until). */
  from: number;
  until: number;
  everyHours: number;
  /** A proven settlement time on this segment's cadence. */
  anchor: number;
  evidence: string;
}

export interface HistoryPages {
  /** Collector proves request pagination before setting complete; the evaluator checks its window binding. */
  complete: boolean;
  rangeStart: number;
  rangeEnd: number;
  pages: Array<{ request: string; firstAt: number | null; lastAt: number | null;
    count: number; cursor: string | null; rawHash: string }>;
  termination: string;
}

export interface FundingHistoryLeg {
  cadence?: { basis: 'inferred' | 'provided' | 'unavailable'; intervals: number[]; samples: number };
  venue: string;
  contractId: string;
  source: { kind: 'settled-history'; api: string; version: string;
    status: 'verified' | 'unknown' | 'unsupported'; reason?: string };
  observedAt: number | null;
  verifiedAt: number | null;
  lastAttempt: { at: number; outcome: 'success' | 'error'; reason?: string; detail?: string } | null;
  /** `listed-by` is an upper bound proved by an old settlement, not an exact listing date. */
  listing: { at: number; evidence: string; kind?: 'listed-at' | 'listed-by' | 'inferred' } | null;
  pages: HistoryPages;
  rules: FundingRuleSegment[];
  events: SettledFundingEvent[];
  /**
   * Loaded from the local cache at startup. Its timestamps are the original ones,
   * but nothing in this process re-proved it, so it is observation only: never fresh.
   */
  restored?: true;
  /**
   * From the record table: the newest expected settlement at or before the window
   * end, and when a live read of this process confirmed it. Null when no record
   * reaches the window end. Absent on a raw read, whose own observedAt and
   * verifiedAt are its proof.
   */
  settlementProof?: { settledAt: number; confirmedAt: number } | null;
}

export interface LegHistoryResult {
  cadence?: FundingHistoryLeg['cadence'];
  venue: string;
  contractId: string;
  source: FundingHistoryLeg['source'];
  observedAt: number | null;
  verifiedAt: number | null;
  lastAttempt: FundingHistoryLeg['lastAttempt'];
  coverage: Coverage;
  fresh: boolean;
  /** The read came from the startup cache and has not been re-read yet. */
  restored?: true;
  reasons: string[];
  missingEvents: number[];
  missingRanges: Array<{ start: number; end: number; reason: string }>;
  conflicts: Array<{ settledAt: number; kind: SettledFundingEvent['kind']; variants: SettledFundingEvent[] }>;
  specialEvents: SettledFundingEvent[];
  total: string | null;
  annualized: string | null;
  /** Actual returned records only; never a ranking value or completeness proof. */
  observed?: { total: string; annualized: string; events: number; firstAt: number; lastAt: number } | null;
}

export interface FundingHistoryResult {
  snapshotId: string;
  underlying: string;
  cutoff: number;
  start: number;
  days: ReadableDays;
  short: LegHistoryResult;
  long: LegHistoryResult;
  coverage: Coverage;
  fresh: boolean;
  historyEligible: boolean;
  executionBlockers: string[];
  netTotal: string | null;
  netAnnualized: string | null;
  /** Independent execution checks (fees, units, whitelist, balance) belong to the caller. */
}

/** The leg's latest rule, when valid. */
function latestRule(leg: Pick<FundingHistoryLeg, 'rules'>): FundingRuleSegment | null {
  const rule = [...leg.rules].sort((a, b) => b.from - a.from)[0];
  return rule && Number.isSafeInteger(rule.everyHours) && rule.everyHours > 0 && Number.isSafeInteger(rule.anchor) ? rule : null;
}

/**
 * The first settlement after `after` on the leg's latest rule, extrapolated past
 * its read; null without a valid rule reaching `after`.
 */
export function nextSettlement(leg: Pick<FundingHistoryLeg, 'rules'>, after: number): number | null {
  const rule = latestRule(leg);
  if (!rule || rule.until <= after) return null;
  const period = rule.everyHours * HOUR;
  return rule.anchor + (Math.floor((after - rule.anchor) / period) + 1) * period;
}

/** The last settlement at or before `at` on the leg's latest rule; null outside that rule. */
export function lastSettlement(leg: Pick<FundingHistoryLeg, 'rules'>, at: number): number | null {
  const rule = latestRule(leg);
  if (!rule || rule.until <= at) return null;
  const period = rule.everyHours * HOUR;
  const last = rule.anchor + Math.floor((at - rule.anchor) / period) * period;
  return last >= rule.from ? last : null;
}

export function snapshotCutoff(now: number): number {
  if (!Number.isSafeInteger(now)) throw new Error('Invalid snapshot time');
  return Math.floor(now / HOUR) * HOUR;
}

export interface Decimal { coefficient: bigint; places: number }

export function parseDecimal(value: string): Decimal | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  const places = match[3]?.length ?? 0;
  return { coefficient: BigInt(`${match[1]}${match[2]}${match[3] ?? ''}`), places };
}

export function scale(value: Decimal, places: number): bigint {
  return value.coefficient * 10n ** BigInt(places - value.places);
}

function format(coefficient: bigint, places: number): string {
  const sign = coefficient < 0n ? '-' : '';
  const digits = (coefficient < 0n ? -coefficient : coefficient).toString().padStart(places + 1, '0');
  const whole = places ? digits.slice(0, -places) : digits;
  const fraction = places ? digits.slice(-places).replace(/0+$/, '') : '';
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** `numerator / divisor` (a positive divisor) at `places` decimals, rounded half away from zero. */
export function divideRounded(numerator: bigint, divisor: bigint, places: number): string {
  const quotient = numerator / divisor;
  const remainder = numerator % divisor;
  const rounded = quotient + (2n * (remainder < 0n ? -remainder : remainder) >= divisor
    ? numerator < 0n ? -1n : 1n : 0n);
  return format(rounded, places);
}

function annualized(value: Decimal, days: number): string {
  // Exact totals are kept separately; ranking orders by them, not by this rounded rate.
  const places = Math.max(value.places, 18);
  return divideRounded(scale(value, places) * 365n, BigInt(days), places);
}

/** The settlements `rules` expect in (start, cutoff], oldest first; null when the rules do not cover it. */
export function schedule(rules: FundingRuleSegment[], start: number, cutoff: number): number[] | null {
  const sorted = [...rules].sort((a, b) => a.from - b.from);
  if (!sorted.length || sorted[0].from > start) return null;
  const expected: number[] = [];
  let coveredUntil = sorted[0].from;
  for (const rule of sorted) {
    if (rule.from !== coveredUntil || rule.until <= rule.from || !rule.evidence
      || !Number.isSafeInteger(rule.anchor) || !Number.isSafeInteger(rule.everyHours)
      || rule.everyHours <= 0 || !Number.isSafeInteger(rule.from) || !Number.isSafeInteger(rule.until)) return null;
    coveredUntil = rule.until;
    const period = rule.everyHours * HOUR;
    const lower = Math.max(start + 1, rule.from);
    const upper = Math.min(cutoff, rule.until - 1);
    const first = rule.anchor + Math.ceil((lower - rule.anchor) / period) * period;
    for (let time = first; time <= upper; time += period) {
      expected.push(time);
      if (expected.length > 10_000) return null;
    }
    if (coveredUntil > cutoff) break;
  }
  return coveredUntil > cutoff ? expected : null;
}

/** Whether the evidence holds a valid settled regular settlement at `at`. */
function settledRecord(leg: FundingHistoryLeg, at: number): boolean {
  return leg.events.some((event) => event.settledAt === at && event.kind === 'regular' && event.status === 'settled'
    && !!event.evidence && parseDecimal(event.rate) !== null);
}

function evaluateLeg(leg: FundingHistoryLeg, start: number, cutoff: number, now: number,
  days: ReadableDays): LegHistoryResult {
  const reasons: string[] = [];
  const conflicts: LegHistoryResult['conflicts'] = [];
  const specialEvents: SettledFundingEvent[] = [];
  const missingEvents: number[] = [];
  const missingRanges: LegHistoryResult['missingRanges'] = [];
  const expected = schedule(leg.rules, start, cutoff);
  // Evidence only has to reach the newest settlement the window expects: settlements
  // fall on the hour, so a read at this hour's cutoff stays fresh until the next one.
  const newest = expected?.at(-1) ?? null;
  const read = newest ?? cutoff;
  const recorded = newest !== null && settledRecord(leg, newest);
  // A record table proves the window ends by its last record, confirmed after that
  // settlement by a live read; a raw read proves it with its own observation times.
  // With no verified schedule, only a read at the cutoff itself proves currentness.
  const confirmed = newest === null
    ? leg.observedAt !== null && leg.verifiedAt !== null && leg.observedAt >= cutoff && leg.verifiedAt >= cutoff
    : leg.settlementProof === undefined
      ? leg.observedAt !== null && leg.verifiedAt !== null && leg.observedAt >= newest && leg.verifiedAt >= newest
      : leg.settlementProof !== null && leg.settlementProof.settledAt === newest && leg.settlementProof.confirmedAt > newest;
  const fresh = !leg.restored && leg.verifiedAt !== null && leg.verifiedAt <= now
    && leg.observedAt !== null && leg.observedAt <= now
    && leg.verifiedAt >= leg.observedAt && snapshotCutoff(now) === cutoff
    && confirmed && (newest === null || recorded);
  const base = {
    venue: leg.venue, contractId: leg.contractId, source: leg.source,
    observedAt: leg.observedAt, verifiedAt: leg.verifiedAt, lastAttempt: leg.lastAttempt,
    fresh, reasons, missingEvents, missingRanges, conflicts, specialEvents, observed: null, cadence: leg.cadence,
    ...(leg.restored ? { restored: true as const } : {}),
  };
  const boundary = sourceBoundary(leg.venue, leg.source.api, days);
  if (boundary === 'unsupported' || (boundary === 'verified' && leg.source.status === 'unsupported')) {
    return { ...base, coverage: 'unsupported', total: null, annualized: null,
      reasons: [leg.source.reason ?? 'historical-source-unsupported'] };
  }
  if (boundary !== 'verified' || leg.source.status !== 'verified' || !leg.source.version) reasons.push('source-unverified');
  if (leg.source.reason === 'historical-policy-changed' && leg.cadence?.basis !== 'inferred') reasons.push('historical-policy-changed');
  if (!leg.listing?.evidence || leg.listing.at > start) {
    reasons.push('listing-history-insufficient');
    if (leg.listing && leg.listing.at > start) {
      missingRanges.push({ start, end: Math.min(leg.listing.at, cutoff), reason: 'listing-history-insufficient' });
    }
  }
  if (!leg.pages.complete || !leg.pages.termination || leg.pages.rangeStart > start
    || leg.pages.rangeEnd < read || !leg.pages.pages.length
    || leg.pages.pages.some((page) => !page.request || !page.rawHash
      || !Number.isSafeInteger(page.count) || page.count < 0)) reasons.push('page-incomplete');
  if (leg.observedAt === null || leg.verifiedAt === null || leg.observedAt > now
    || leg.verifiedAt > now || leg.observedAt < read || leg.verifiedAt < leg.observedAt) {
    reasons.push('verification-missing');
  }
  if (expected === null) reasons.push(leg.cadence?.basis === 'unavailable' ? 'cadence-sample-insufficient' : 'schedule-unverified');
  const expectedSet = new Set(expected ?? []);
  const byKey = new Map<string, SettledFundingEvent>();
  const conflictByKey = new Map<string, SettledFundingEvent[]>();
  for (const event of leg.events) {
    if (event.settledAt <= start || event.settledAt > cutoff) continue;
    const key = `${event.settledAt}:${event.kind}`;
    const existing = byKey.get(key);
    const rate = parseDecimal(event.rate);
    if (!rate || event.status !== 'settled' || !Number.isSafeInteger(event.settledAt)
      || (event.intervalHours !== null && (!Number.isSafeInteger(event.intervalHours) || event.intervalHours <= 0))
      || (event.kind !== 'regular' && event.kind !== 'special')
      || !event.evidence || (event.rawTime !== undefined && event.rawTime !== event.settledAt
        && !event.timeMappingEvidence)) {
      reasons.push('invalid-settlement');
      continue;
    }
    if (existing) {
      const prior = parseDecimal(existing.rate)!;
      const places = Math.max(prior.places, rate.places);
      if (scale(prior, places) !== scale(rate, places) || (existing.intervalHours !== null && event.intervalHours !== null
        && existing.intervalHours !== event.intervalHours)) {
        const variants = conflictByKey.get(key) ?? [existing];
        variants.push(event);
        conflictByKey.set(key, variants);
      } else if (existing.intervalHours === null && event.intervalHours !== null) byKey.set(key, event);
    } else byKey.set(key, event);
  }
  for (const time of expected ?? []) if (!byKey.has(`${time}:regular`)) missingEvents.push(time);
  for (const event of byKey.values()) {
    const time = event.settledAt;
    const rule = leg.rules.find((item) => item.from <= time && time < item.until);
    if (event.kind === 'special') {
      specialEvents.push(event);
      // Binance's 2026-07-23 fundingRate changelog defines Special as extra funding.
      // Other venues have no equivalent proven economic type in the source contract.
      if (leg.venue !== 'BINANCE') reasons.push('special-settlement-semantics-unverified');
    }
    if (event.kind === 'regular' && event.intervalHours === null && !reasons.includes('schedule-unverified')
      && !reasons.includes('settlement-interval-unverified')) reasons.push('settlement-interval-unverified');
    if (expected !== null && event.kind === 'regular' && (!expectedSet.has(time) || rule?.everyHours !== event.intervalHours)) {
      reasons.push('settlement-rule-mismatch');
    }
  }
  for (const variants of conflictByKey.values()) {
    conflicts.push({ settledAt: variants[0].settledAt, kind: variants[0].kind, variants });
  }
  if (conflicts.length) reasons.push('settlement-conflict');
  if (missingEvents.length) reasons.push('missing-settlement');
  const coverage: Coverage = conflicts.length || reasons.some((reason) => reason !== 'missing-settlement')
    ? 'unknown' : missingEvents.length ? byKey.size ? 'partial' : 'unknown' : 'complete';
  const rates = [...byKey.values()].map((event) => parseDecimal(event.rate)!);
  const places = Math.max(0, ...rates.map((rate) => rate.places));
  const amount: Decimal = { coefficient: rates.reduce((sum, rate) => sum + scale(rate, places), 0n), places };
  const total = format(amount.coefficient, places);
  const apr = annualized(amount, (cutoff - start) / DAY);
  const times = [...byKey.values()].map((event) => event.settledAt);
  // A completed raw read can be useful even when listing/cadence is unknown.
  // Failed pagination, conflicting/invalid records and unverified sources have no figure.
  const blocked = ['source-unverified', 'page-incomplete', 'verification-missing', 'invalid-settlement',
    'settlement-conflict', 'special-settlement-semantics-unverified'];
  const observed = times.length && !reasons.some((reason) => blocked.includes(reason))
    ? { total, annualized: apr, events: times.length, firstAt: Math.min(...times), lastAt: Math.max(...times) } : null;
  if (coverage !== 'complete') return { ...base, observed, coverage, total: null, annualized: null };
  return { ...base, observed, coverage, total, annualized: apr };
}

/** Single-venue observation uses the same integrity checks as paired admission. */
export function evaluateFundingLeg(leg: FundingHistoryLeg, cutoff: number, days: ReadableDays, now: number): LegHistoryResult {
  if (!isReadableDays(days) || !Number.isSafeInteger(cutoff)
    || cutoff % HOUR !== 0 || cutoff > snapshotCutoff(now)) throw new Error('Invalid history window');
  return evaluateLeg(leg, cutoff - days * DAY, cutoff, now, days);
}

export function evaluateFundingHistory(input: {
  snapshotId: string;
  underlying: string;
  cutoff: number;
  days: ReadableDays;
  short: FundingHistoryLeg;
  long: FundingHistoryLeg;
  now: number;
  executionBlockers?: string[];
}): FundingHistoryResult {
  if (!isReadableDays(input.days) || !Number.isSafeInteger(input.cutoff)
    || input.cutoff % HOUR !== 0 || input.cutoff > snapshotCutoff(input.now)) throw new Error('Invalid history window');
  const start = input.cutoff - input.days * DAY;
  const short = evaluateLeg(input.short, start, input.cutoff, input.now, input.days);
  const long = evaluateLeg(input.long, start, input.cutoff, input.now, input.days);
  const coverage: Coverage = short.coverage === 'complete' && long.coverage === 'complete' ? 'complete'
    : short.coverage === 'unsupported' || long.coverage === 'unsupported' ? 'unsupported'
      : short.coverage === 'unknown' || long.coverage === 'unknown' ? 'unknown' : 'partial';
  const fresh = short.fresh && long.fresh;
  let netTotal: string | null = null;
  let netAnnualized: string | null = null;
  if (coverage === 'complete') {
    const a = parseDecimal(short.total!)!;
    const b = parseDecimal(long.total!)!;
    const places = Math.max(a.places, b.places);
    const amount = { coefficient: scale(a, places) - scale(b, places), places };
    netTotal = format(amount.coefficient, places);
    netAnnualized = annualized(amount, input.days);
  }
  return {
    snapshotId: input.snapshotId, underlying: input.underlying, cutoff: input.cutoff, start,
    days: input.days, short, long, coverage, fresh,
    historyEligible: coverage === 'complete' && fresh,
    executionBlockers: [...(input.executionBlockers ?? [])], netTotal, netAnnualized,
  };
}

export function evaluateFundingWindows(input: Omit<Parameters<typeof evaluateFundingHistory>[0], 'days'>): FundingHistoryResult[] {
  return HISTORY_DAYS.map((days) => evaluateFundingHistory({ ...input, days }));
}
