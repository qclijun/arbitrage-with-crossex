/** Bounded reads of whole ranges; only a range read through its last page is evidence. */
import type { FundingHistorySource, HistoryCall } from './history-collector';
import type { CachedHistoryLeg, HistoryAttemptReason, HistoryLegKey, HistoryRoundReport, HistoryStopReason } from './history-cache';
import { HISTORY_DAYS, snapshotCutoff, type FundingHistoryLeg, type HistoryPages, type SettledFundingEvent } from './history';
import { normalizeOfficialSettlement, sourceBoundary } from './history-sources';
import { inferFundingCadence, inferSettlementHour } from './cadence-inference';
import type { HistoryGap } from './history-due';
import { rangeAt, recordedEvents, sameRecords, type LegRecords } from './history-records';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function failedReport(startedAt: number, reason: NonNullable<HistoryRoundReport['reason']>): HistoryRoundReport {
  return { startedAt, finishedAt: Date.now(), cutoff: snapshotCutoff(startedAt), outcome: 'failed', reason, requests: 0, venues: {} };
}

export function failure(err: unknown): { reason: HistoryAttemptReason; detail?: string } {
  if (err instanceof RoundStop) return { reason: err.reason, ...(err.detail ? { detail: err.detail } : {}) };
  if (err instanceof Error && err.message === 'schedule-unverified') return { reason: 'schedule-unverified' };
  return { reason: 'source-error', detail: safeHistoryErrorDetail(err) };
}

const sameGaps = (a: HistoryGap[] = [], b: HistoryGap[] = []) =>
  a.length === b.length && a.every((gap) => b.some((other) => other.settledAt === gap.settledAt));

/**
 * Whether two published leg sets say the same thing a reader can act on. Read and
 * attempt times, review progress and gap backoff do not count: a snapshot only
 * changes when its records (or what they are judged against) do.
 */
export function sameLegs(a: ReadonlyMap<string, CachedHistoryLeg>, b: ReadonlyMap<string, CachedHistoryLeg>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, was] of a) {
    const now = b.get(id);
    if (!now || !sameRecords(was.records, now.records) || !sameGaps(was.gaps, now.gaps)
      || was.leg.source.status !== now.leg.source.status || was.leg.source.reason !== now.leg.source.reason
      || JSON.stringify(was.leg.rules) !== JSON.stringify(now.leg.rules)
      || JSON.stringify(was.leg.listing) !== JSON.stringify(now.leg.listing)) return false;
  }
  return true;
}

/** The newest read's source, listing and rules, with cadence and listing inferred from all records when allowed. */
export function described(base: FundingHistoryLeg, records: LegRecords, inferCadence?: boolean): FundingHistoryLeg {
  const head = records.head;
  if (!inferCadence || !head) return base;
  const range = rangeAt(records.covered, head.cutoff) ?? { start: head.cutoff };
  const all = inferFundingCadence({ ...base, events: recordedEvents(records),
    pages: { complete: true, rangeStart: range.start, rangeEnd: head.cutoff, pages: head.pages, termination: 'records' } });
  return { ...base, rules: all.rules, cadence: all.cadence, listing: all.listing };
}

export class RoundStop extends Error {
  constructor(readonly reason: HistoryStopReason, readonly detail?: string) {
    super(reason);
  }
}

/** Keep useful error codes while removing URLs and unbounded or secret-bearing messages. */
export function safeHistoryErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return 'non-error-throwable';
  const cause = typeof err.cause === 'object' && err.cause !== null ? err.cause as { code?: unknown } : null;
  const code = typeof cause?.code === 'string' ? cause.code.replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, 40) : undefined;
  const message = err.message.replace(/(?:https?:\/\/|\/)\S+/gi, 'URL')
    .replace(/\b(authorization|token|secret|api[_-]?key)\b\s*[:=]\s*(?:bearer\s+)?\S+/gi, '$1=[redacted]')
    .replace(/[^A-Za-z0-9._: -]/g, '?').replace(/\s+/g, ' ').trim();
  return `${err.name}${code ? `(${code})` : ''}: ${message}`.slice(0, 160);
}


/** Bounds a read even when the source ignores the abort signal. */
export async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number,
  reason: HistoryStopReason = 'timeout'): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new RoundStop(reason));
    }, ms);
  });
  try {
    return await Promise.race([run(abort.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}


export function placeholder(key: HistoryLegKey, source: FundingHistorySource | undefined): FundingHistoryLeg {
  return {
    venue: key.venue, contractId: key.contractId,
    source: source
      ? { kind: 'settled-history', api: source.api, version: source.version, status: sourceBoundary(source.venue, source.api, 7) }
      : { kind: 'settled-history', api: '', version: '', status: 'unknown', reason: 'no-history-source' },
    observedAt: null, verifiedAt: null, lastAttempt: null, listing: null,
    pages: { complete: false, rangeStart: 0, rangeEnd: 0, pages: [], termination: '' }, rules: [], events: [],
  };
}

/**
 * The older segment ending at `end`: at most `days` long, never below `floor`,
 * and never across a window mark before `cutoff`, so each shorter window is
 * proven first and OKX and Gate switch from REST to their archives (at 90 and
 * 180 days) between reads, not inside one.
 */
export function segmentBefore(end: number, cutoff: number, floor: number, days: number): { start: number; end: number } {
  const boundary = Math.max(...HISTORY_DAYS.map((d) => cutoff - d * DAY).filter((t) => t < end), -Infinity);
  return { start: Math.max(end - days * DAY, boundary, floor), end };
}

export type LegContext = NonNullable<Awaited<ReturnType<FundingHistorySource['context']>>>;

/** The leg's listing and rules; a source without them cannot read history (`schedule-unverified`). */
export async function legContext(key: HistoryLegKey, source: FundingHistorySource, call: HistoryCall,
  state: { hardStop: number }): Promise<LegContext> {
  const context = await withTimeout(() => source.context(key.contractId, call), Math.max(0, state.hardStop - Date.now()), 'deadline');
  if (!context) throw new Error('schedule-unverified');
  return context;
}

/** Reads (range.start, range.end] through every page into one proven read. */
export async function readRange(key: HistoryLegKey, source: FundingHistorySource, call: HistoryCall,
  state: { hardStop: number }, context: LegContext, range: { start: number; end: number }, inferCadence = false): Promise<FundingHistoryLeg> {
  const bounded = <T>(run: () => Promise<T>) => withTimeout(run, Math.max(0, state.hardStop - Date.now()), 'deadline');
  const ruleAt = (t: number) => context.rules.find((r) => r.from <= t && t < r.until);
  const ref = { venue: source.venue, api: source.api, contractId: key.contractId };
  const events: SettledFundingEvent[] = [];
  const pages: HistoryPages['pages'] = [];
  let cursor: string | null = null;
  let observedAt: number | null = null;
  for (;;) {
    let request = '';
    const page = await bounded(() => source.page(key.contractId, range, cursor, (req, run) => {
      request = req;
      return call(req, run);
    }));
    if (!page.done && (page.cursor === null || page.cursor === cursor)) throw new RoundStop('pagination-stalled');
    const evidence = `${request}#${page.rawHash}`;
    for (const row of page.rows) {
      const mapping = source.timeMapping?.(row);
      const at = normalizeOfficialSettlement(ref, row, null, evidence, mapping)?.settledAt;
      const rule = at === undefined ? undefined : ruleAt(at);
      const normalized = normalizeOfficialSettlement(ref, row, rule?.everyHours ?? null, evidence, mapping);
      if (!normalized) throw new RoundStop('settlement-unnormalized');
      const event = inferCadence ? inferSettlementHour(normalized) : normalized;
      if (event.settledAt > range.start && event.settledAt <= range.end) events.push(event);
    }
    observedAt ??= Date.now();
    pages.push({ request, firstAt: page.firstAt, lastAt: page.lastAt, count: page.rows.length, cursor: page.cursor, rawHash: page.rawHash });
    cursor = page.cursor;
    if (page.done) break;
  }
  const base = placeholder(key, source);
  return { ...base, source: { ...base.source, reason: context.proofRejected }, listing: context.listing, rules: context.rules,
    observedAt, verifiedAt: Date.now(), events,
    pages: { complete: true, rangeStart: range.start, rangeEnd: range.end, pages, termination: 'range-done' } };
}
