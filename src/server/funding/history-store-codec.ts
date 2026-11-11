/**
 * Row encoding for the funding history cache file. Version 2 stores the record
 * table itself: one row per settlement variant, plus each leg's proven ranges,
 * revisions, gaps and read state. The legacy version-1 rows (reads and the
 * settlements they returned) are only read, to migrate them. Decoding validates
 * every field and throws on the first bad one: a cache that does not read back
 * exactly is discarded whole, never partly trusted.
 */
import type { CachedHistoryLeg } from '../../core/funding/history-cache';
import { clipRanges, RECORD_RETENTION_MS, type LegRecords, type RecordRevision, type SettlementRecord } from '../../core/funding/history-records';
import type { HistoryGap } from '../../core/funding/history-due';
import type { FundingHistoryLeg, SettledFundingEvent } from '../../core/funding/history';

export class CorruptHistoryCache extends Error {
  constructor(what: string) { super(`history-cache-corrupt: ${what}`); }
}

/** One leg as saved: its description and read state, plus every evidence row below. */
export interface LegRows {
  cutoff: number;
  /** The newest read's description (source, listing, rules, cadence, last attempt), no records. */
  body: string;
  head: string | null;
  review: string | null;
  background: string | null;
  records: Array<SettlementRecord & { variant: number }>;
  revisions: RecordRevision[];
  covered: LegRecords['covered'];
  confirmed: LegRecords['confirmed'];
  gaps: HistoryGap[];
}

export interface LegRow { id: number; venue: string; contract_id: string; cutoff: number; body: string;
  head: string | null; review: string | null; background: string | null }
export interface RecordRow { leg_id: number; settled_at: number; kind: string; variant: number; rate: string;
  raw_time: number | null; time_mapping_evidence: string | null; interval_hours: number | null; status: string;
  evidence: string; first_seen_at: number; confirmed_at: number; confirmed_cutoff: number; restored: number }
export interface RevisionRow { leg_id: number; seq: number; settled_at: number; kind: string; from_rates: string;
  to_rate: string; adopted_at: number }
export interface RangeRow { leg_id: number; kind: string; start: number; end: number }
export interface GapRow { leg_id: number; settled_at: number; before: number; after: number; found_at: number;
  tried_at: number | null; attempts: number }

const legBody = ({ events: _events, restored: _restored, settlementProof: _proof, ...rest }: FundingHistoryLeg) => rest;

/**
 * One leg's rows. Retention is enforced on the way to disk: records older than
 * 366 days before the newest read go, with their revisions, ranges and gaps.
 * `retain: false` describes what a file already holds, for the save diff.
 */
export function encodeLeg(cached: CachedHistoryLeg, retain = true): LegRows {
  const { leg, records } = cached;
  const head = records.head;
  const horizon = head && retain ? head.cutoff - RECORD_RETENTION_MS : -Infinity;
  const rows: LegRows['records'] = [];
  for (const variants of records.records.values()) {
    variants.forEach((record, variant) => {
      if (record.event.settledAt > horizon) rows.push({ ...record, variant });
    });
  }
  rows.sort((a, b) => a.event.settledAt - b.event.settledAt || a.event.kind.localeCompare(b.event.kind) || a.variant - b.variant);
  return {
    cutoff: cached.cutoff,
    body: JSON.stringify({ ...legBody(leg), events: [], pages: { ...leg.pages, complete: false } }),
    head: head ? JSON.stringify(head) : null,
    review: cached.review ? JSON.stringify(cached.review) : null,
    background: cached.background ? JSON.stringify(cached.background) : null,
    records: rows,
    revisions: records.revisions.filter((revision) => revision.settledAt > horizon),
    covered: clipRanges(records.covered, horizon),
    confirmed: clipRanges(records.confirmed, horizon),
    gaps: (cached.gaps ?? []).filter((gap) => gap.settledAt > horizon),
  };
}

/** One saved leg, read back into the cache's shape. Only the newest read is marked restored. */
export function decodeLeg(row: LegRow, parts: { records: RecordRow[]; revisions: RevisionRow[];
  ranges: RangeRow[]; gaps: GapRow[] }): CachedHistoryLeg {
  const what = `${row.venue}/${row.contract_id}`;
  check(Number.isSafeInteger(row.cutoff), `${what} cutoff`);
  const body = describe(fromJson(row.body, `${what} body`), row.venue, row.contract_id, `${what} body`);
  const head = row.head === null ? null : decodeHead(fromJson(row.head, `${what} head`), what);
  if (!head && parts.records.length) throw new CorruptHistoryCache(`${what} records without a head`);
  if (head && head.cutoff !== row.cutoff) throw new CorruptHistoryCache(`${what} head cutoff`);
  const records = new Map<string, SettlementRecord[]>();
  for (const record of parts.records) {
    const event = decodeRecord(record, what);
    const key = `${event.event.settledAt}:${event.event.kind}`;
    const variants = records.get(key) ?? [];
    if (record.variant !== variants.length) throw new CorruptHistoryCache(`${what} ${key} variants`);
    variants.push(event);
    records.set(key, variants);
  }
  const ranges = decodeRanges(parts.ranges, what);
  return {
    cutoff: row.cutoff,
    leg: { ...body, events: [], pages: { ...body.pages, complete: false } },
    records: {
      head: head ? { ...head, restored: true as const } : null,
      covered: ranges.covered,
      confirmed: ranges.confirmed,
      records,
      // A conflict still unresolved before the restart is re-proved by two new reads.
      streaks: new Map(),
      revisions: parts.revisions.map((revision) => ({
        settledAt: num(revision.settled_at, `${what} revision time`),
        kind: oneOf(revision.kind, ['regular', 'special'], `${what} revision kind`),
        from: decodeStringList(fromJson(revision.from_rates, `${what} revision`), `${what} revision from`),
        to: str(revision.to_rate, `${what} revision to`),
        adoptedAt: num(revision.adopted_at, `${what} revision adoptedAt`),
      })),
    },
    ...(row.review === null ? {} : { review: decodeReview(fromJson(row.review, `${what} review`), what) }),
    ...(row.background === null ? {} : { background: decodeBackground(fromJson(row.background, `${what} background`), what) }),
    ...(parts.gaps.length ? { gaps: parts.gaps.map((gap) => decodeGap(gap, what)) } : {}),
  };
}

// --- version 1: reads, and the settlements each returned. Read only, to migrate them.

export interface ReadRow { slot: string; cutoff: number; body: string; strings: string }
export interface ReadSettlementRow { slot: string; settled_at: number; raw_time: number | null; rate: string;
  interval_hours: number | null; status: string; kind: string; evidence: number; time_mapping_evidence: number | null }

export const decodeStrings = (raw: string, what: string): string[] =>
  decodeStringList(fromJson(raw, `${what} strings`), `${what} strings`);

export function decodeV1Event(row: ReadSettlementRow, strings: string[], what: string): SettledFundingEvent {
  check(int(row.settled_at) && (row.raw_time === null || int(row.raw_time)) && text(row.rate)
    && (row.interval_hours === null || int(row.interval_hours))
    && (row.status === 'settled' || row.status === 'predicted')
    && (row.kind === 'regular' || row.kind === 'special')
    && int(row.evidence) && strings[row.evidence] !== undefined
    && (row.time_mapping_evidence === null || (int(row.time_mapping_evidence) && strings[row.time_mapping_evidence] !== undefined)),
  `${what} settlement`);
  return {
    settledAt: row.settled_at, ...(row.raw_time !== null ? { rawTime: row.raw_time } : {}),
    ...(row.time_mapping_evidence !== null ? { timeMappingEvidence: strings[row.time_mapping_evidence] } : {}),
    rate: row.rate, intervalHours: row.interval_hours, status: row.status as SettledFundingEvent['status'],
    kind: row.kind as SettledFundingEvent['kind'], evidence: strings[row.evidence]!,
  };
}

/** A v1 read, restored whether or not its file marked it confirmed: migration re-proves every row. */
export function decodeV1Read(body: string, events: SettledFundingEvent[], venue: string, contractId: string, what: string): FundingHistoryLeg {
  return { ...describe(fromJson(body, what), venue, contractId, what), events, restored: true };
}

// --- validation shared by both formats.

type Json = Record<string, unknown>;
const int = (value: unknown): value is number => Number.isSafeInteger(value);
const text = (value: unknown): value is string => typeof value === 'string';
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const check = (ok: boolean, what: string): void => { if (!ok) throw new CorruptHistoryCache(what); };
const fail = (what: string): never => { throw new CorruptHistoryCache(what); };
const num = (value: unknown, what: string): number => (int(value) ? value : fail(what));
const numOrNull = (value: unknown, what: string): number | null => (value === null ? null : num(value, what));
const str = (value: unknown, what: string): string => (text(value) ? value : fail(what));
const optional = (value: unknown, what: string): string | undefined =>
  (value === undefined || value === null ? undefined : str(value, what));
const obj = (value: unknown, what: string): Json => (isObject(value) ? value : fail(what));
const oneOf = <T extends string>(value: unknown, allowed: T[], what: string): T =>
  (allowed.includes(value as T) ? value as T : fail(what));

function fromJson(raw: string, what: string): unknown {
  try { return JSON.parse(raw); } catch { throw new CorruptHistoryCache(`${what} is not JSON`); }
}

function decodeStringList(value: unknown, what: string): string[] {
  check(Array.isArray(value) && value.every(text), what);
  return value as string[];
}

const page = (value: unknown, what: string): boolean => isObject(value) && text(value.request) && text(value.rawHash)
  && int(value.count) && value.count >= 0 && (value.firstAt === null || int(value.firstAt))
  && (value.lastAt === null || int(value.lastAt)) && (value.cursor === null || text(value.cursor));

function decodeHead(value: unknown, what: string): NonNullable<LegRecords['head']> {
  const head = obj(value, `${what} head`);
  const list = Array.isArray(head.pages) ? head.pages : fail(`${what} head pages`);
  check(list.length > 0 && list.every((item) => page(item, what)), `${what} head pages`);
  return { cutoff: num(head.cutoff, `${what} head time`), observedAt: num(head.observedAt, `${what} head times`),
    verifiedAt: num(head.verifiedAt, `${what} head times`),
    pages: list as NonNullable<LegRecords['head']>['pages'],
    ...(head.restored === true ? { restored: true as const } : {}) };
}

function decodeRecord(row: RecordRow, what: string): SettlementRecord {
  const event: SettledFundingEvent = {
    settledAt: num(row.settled_at, `${what} record time`),
    kind: oneOf(row.kind, ['regular', 'special'], `${what} record kind`),
    ...(row.raw_time === null ? {} : { rawTime: num(row.raw_time, `${what} record raw time`) }),
    ...(row.time_mapping_evidence === null ? {} : { timeMappingEvidence: str(row.time_mapping_evidence, `${what} record mapping`) }),
    rate: str(row.rate, `${what} record rate`),
    intervalHours: row.interval_hours === null ? null : (int(row.interval_hours) && row.interval_hours > 0
      ? row.interval_hours : fail(`${what} record interval`)),
    status: oneOf(row.status, ['settled', 'predicted'], `${what} record status`),
    evidence: text(row.evidence) && row.evidence.length > 0 ? row.evidence : fail(`${what} record evidence`),
  };
  check(int(row.first_seen_at) && int(row.confirmed_at) && int(row.confirmed_cutoff) && row.confirmed_at >= row.first_seen_at
    && (row.restored === 0 || row.restored === 1), `${what} record confirmation`);
  return { event, firstSeenAt: row.first_seen_at, confirmedAt: row.confirmed_at, confirmedCutoff: row.confirmed_cutoff,
    ...(row.restored === 1 ? { restored: true as const } : {}) };
}

function decodeRanges(rows: RangeRow[], what: string): Pick<LegRecords, 'covered' | 'confirmed'> {
  const parsed = rows.map((row) => ({ kind: oneOf(row.kind, ['covered', 'confirmed'], `${what} range kind`),
    start: num(row.start, `${what} range start`), end: num(row.end, `${what} range end`) }));
  const pick = (kind: 'covered' | 'confirmed') => {
    const ranges = parsed.filter((row) => row.kind === kind).map(({ start, end }) => ({ start, end }))
      .sort((a, b) => a.start - b.start);
    check(ranges.every((range, i) => range.start < range.end && (i === 0 || ranges[i - 1]!.end < range.start)),
      `${what} ${kind} ranges`);
    return ranges;
  };
  return { covered: pick('covered'), confirmed: pick('confirmed') };
}

function decodeReview(value: unknown, what: string): NonNullable<CachedHistoryLeg['review']> {
  const review = obj(value, `${what} review`);
  return { at: num(review.at, `${what} review`), end: numOrNull(review.end, `${what} review`) };
}

function decodeBackground(value: unknown, what: string): NonNullable<CachedHistoryLeg['background']> {
  const background = obj(value, `${what} background`);
  const reason = optional(background.reason, `${what} background`);
  const extra = optional(background.detail, `${what} background`);
  return { at: num(background.at, `${what} background`), ...(reason ? { reason } : {}), ...(extra ? { detail: extra } : {}) };
}

function decodeGap(row: GapRow, what: string): HistoryGap {
  check(int(row.before) && int(row.after) && row.before <= row.after && int(row.found_at) && int(row.attempts)
    && row.attempts >= 0, `${what} gap`);
  return { settledAt: num(row.settled_at, `${what} gap time`), before: row.before, after: row.after,
    foundAt: row.found_at, triedAt: numOrNull(row.tried_at, `${what} gap`), attempts: row.attempts };
}

/** A leg's description from a v1 read body or a v2 leg body: the same shape, the same checks. */
function describe(value: unknown, venue: string, contractId: string, what: string): FundingHistoryLeg {
  const leg = obj(value, what);
  check(leg.venue === venue && leg.contractId === contractId, `${what} identity`);
  const source = leg.source;
  check(isObject(source) && source.kind === 'settled-history' && text(source.api) && text(source.version)
    && ['verified', 'unknown', 'unsupported'].includes(source.status as string)
    && (source.reason === undefined || text(source.reason)), `${what} source`);
  check((leg.observedAt === null || int(leg.observedAt)) && (leg.verifiedAt === null || int(leg.verifiedAt)), `${what} times`);
  const attempt = leg.lastAttempt;
  check(attempt === null || (isObject(attempt) && int(attempt.at) && ['success', 'error'].includes(attempt.outcome as string)
    && (attempt.reason === undefined || text(attempt.reason)) && (attempt.detail === undefined || text(attempt.detail))), `${what} lastAttempt`);
  const listing = leg.listing;
  check(listing === null || (isObject(listing) && int(listing.at) && text(listing.evidence)
    && (listing.kind === undefined || ['listed-at', 'listed-by', 'inferred'].includes(listing.kind as string))), `${what} listing`);
  const pages = leg.pages;
  check(isObject(pages) && typeof pages.complete === 'boolean' && int(pages.rangeStart) && int(pages.rangeEnd)
    && text(pages.termination) && Array.isArray(pages.pages) && pages.pages.every((item) => page(item, what)), `${what} pages`);
  check(Array.isArray(leg.rules) && leg.rules.every((rule) => isObject(rule) && int(rule.from) && int(rule.until)
    && int(rule.everyHours) && int(rule.anchor) && text(rule.evidence)), `${what} rules`);
  const cadence = leg.cadence;
  check(cadence === undefined || (isObject(cadence) && ['inferred', 'provided', 'unavailable'].includes(cadence.basis as string)
    && Array.isArray(cadence.intervals) && cadence.intervals.every(int) && int(cadence.samples)), `${what} cadence`);
  return leg as unknown as FundingHistoryLeg;
}

/** The saved snapshot metadata, or a corrupt file when it is absent or unreadable. */
export function decodeSnapshot(meta: { value: string } | undefined): { id: string; cutoff: number; publishedAt: number; savedAt: number } {
  if (!meta) throw new CorruptHistoryCache('snapshot metadata missing');
  const value = fromJson(meta.value, 'snapshot metadata');
  check(isObject(value) && text(value.id) && [value.cutoff, value.publishedAt, value.savedAt].every(int), 'snapshot metadata');
  return value as unknown as { id: string; cutoff: number; publishedAt: number; savedAt: number };
}
