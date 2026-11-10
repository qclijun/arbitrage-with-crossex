/** Bounded reads of whole ranges; only a range read through its last page is evidence. */
import type { FundingHistorySource, HistoryCall } from './history-collector';
import type { HistoryLegKey, HistoryStopReason } from './history-cache';
import { HISTORY_DAYS, type FundingHistoryLeg, type HistoryPages, type SettledFundingEvent } from './history';
import { normalizeOfficialSettlement, sourceBoundary } from './history-sources';
import { inferSettlementHour } from './cadence-inference';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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
