/**
 * Row encoding for the funding history cache file. Decoding validates every
 * field and throws on the first bad one: a cache that does not read back exactly
 * is discarded whole, never partly trusted.
 */
import type { CachedHistoryLeg } from '../../core/funding/history-cache';
import { recordedEvents } from '../../core/funding/history-records';
import type { FundingHistoryLeg, SettledFundingEvent } from '../../core/funding/history';

/**
 * One saved read of a leg: `leg` (its newest read's description, no records) or
 * `records:<start>` / `restored:<start>`, one proven range of its records, confirmed
 * by a read of the process that saved it or not. Files from before the
 * records model also hold `wider`, `retained:<n>` (reads) and `progress` (ignored).
 */
export interface SlotRecord {
  slot: string;
  cutoff: number;
  observedAt: number | null;
  verifiedAt: number | null;
  /** Everything but the records, as JSON; `restored` is never saved, it is re-derived on load. */
  body: string;
  events: SettledFundingEvent[];
}

export interface SettlementRow {
  slot: string;
  settled_at: number;
  raw_time: number | null;
  rate: string;
  interval_hours: number | null;
  status: string;
  kind: string;
  evidence: number;
  time_mapping_evidence: number | null;
}

export class CorruptHistoryCache extends Error {
  constructor(what: string) { super(`history-cache-corrupt: ${what}`); }
}

const legBody = ({ events: _events, restored: _restored, settlementProof: _proof, ...rest }: FundingHistoryLeg) => rest;

const readSlot = (slot: string, cutoff: number, leg: FundingHistoryLeg): SlotRecord => ({
  slot, cutoff, observedAt: leg.observedAt, verifiedAt: leg.verifiedAt, body: JSON.stringify(legBody(leg)), events: leg.events,
});

/** Saved ranges start on these boundaries, so growth appends to one slot and pruning rewrites only the oldest. */
const BUCKET_MS = 30 * 24 * 3_600_000;

export function encodeLeg(cached: CachedHistoryLeg): SlotRecord[] {
  const { leg, records, cutoff } = cached;
  const head = records.head;
  const out = [readSlot('leg', cutoff, { ...leg, events: [], pages: { ...leg.pages, complete: false } })];
  if (!head) return out;
  const events = recordedEvents(records);
  // Confirmed ranges stay confirmed across a restart; the rest is saved as `restored:<start>`.
  const cuts = records.confirmed.flatMap((r) => [r.start, r.end]);
  for (const range of records.covered) {
    for (let start = range.start; start < range.end;) {
      const end = Math.min(range.end, (Math.floor(start / BUCKET_MS) + 1) * BUCKET_MS, ...cuts.filter((c) => c > start));
      const confirmed = records.confirmed.some((r) => r.start <= start && end <= r.end);
      out.push(readSlot(`${confirmed ? 'records' : 'restored'}:${start}`, end, { ...leg, observedAt: head.observedAt, verifiedAt: head.verifiedAt,
        pages: { complete: true, rangeStart: start, rangeEnd: end, pages: head.pages, termination: 'records' },
        events: events.filter((e) => e.settledAt > start && e.settledAt <= end) }));
      start = end;
    }
  }
  return out;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const int = (v: unknown) => Number.isSafeInteger(v);
const intOrNull = (v: unknown) => v === null || int(v);
const str = (v: unknown) => typeof v === 'string';

function check(ok: boolean, what: string): void {
  if (!ok) throw new CorruptHistoryCache(what);
}

function parse(text: string, what: string): unknown {
  try { return JSON.parse(text); } catch { throw new CorruptHistoryCache(`${what} is not JSON`); }
}

function checkLeg(v: unknown, venue: string, contractId: string, what: string): asserts v is Omit<FundingHistoryLeg, 'events'> {
  check(isObject(v) && v.venue === venue && v.contractId === contractId, `${what} identity`);
  const leg = v as Json;
  const source = leg.source;
  check(isObject(source) && source.kind === 'settled-history' && str(source.api) && str(source.version)
    && ['verified', 'unknown', 'unsupported'].includes(source.status as string)
    && (source.reason === undefined || str(source.reason)), `${what} source`);
  check(intOrNull(leg.observedAt) && intOrNull(leg.verifiedAt), `${what} times`);
  const attempt = leg.lastAttempt;
  check(attempt === null || (isObject(attempt) && int(attempt.at) && ['success', 'error'].includes(attempt.outcome as string)
    && (attempt.reason === undefined || str(attempt.reason))), `${what} lastAttempt`);
  const listing = leg.listing;
  check(listing === null || (isObject(listing) && int(listing.at) && str(listing.evidence)), `${what} listing`);
  const pages = leg.pages;
  check(isObject(pages) && typeof pages.complete === 'boolean' && int(pages.rangeStart) && int(pages.rangeEnd)
    && str(pages.termination) && Array.isArray(pages.pages) && pages.pages.every((p) => isObject(p) && str(p.request)
      && str(p.rawHash) && int(p.count) && intOrNull(p.firstAt) && intOrNull(p.lastAt) && (p.cursor === null || str(p.cursor))), `${what} pages`);
  check(Array.isArray(leg.rules) && leg.rules.every((r) => isObject(r) && int(r.from) && int(r.until) && int(r.everyHours)
    && int(r.anchor) && str(r.evidence)), `${what} rules`);
  const cadence = leg.cadence;
  check(cadence === undefined || (isObject(cadence) && ['inferred', 'provided', 'unavailable'].includes(cadence.basis as string)
    && Array.isArray(cadence.intervals) && cadence.intervals.every(int) && int(cadence.samples)), `${what} cadence`);
}

export function decodeStrings(text: string, what: string): string[] {
  const strings = parse(text, `${what} strings`);
  check(Array.isArray(strings) && strings.every(str), `${what} strings`);
  return strings as string[];
}

export function decodeEvent(row: SettlementRow, strings: string[], what: string): SettledFundingEvent {
  check(int(row.settled_at) && intOrNull(row.raw_time) && str(row.rate) && intOrNull(row.interval_hours)
    && (row.status === 'settled' || row.status === 'predicted') && (row.kind === 'regular' || row.kind === 'special')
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

/** A saved read, marked `restored`: shown with its original timestamps, never fresh. */
export function decodeRead(body: string, events: SettledFundingEvent[], venue: string, contractId: string, what: string): FundingHistoryLeg {
  const leg = parse(body, what);
  checkLeg(leg, venue, contractId, what);
  return { ...leg, events, restored: true };
}
