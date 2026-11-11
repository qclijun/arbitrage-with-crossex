/**
 * A leg's append-only settlement records, kept across reads and cutoffs. A
 * window is proven when proven read ranges cover it and every expected
 * settlement in it has a record; the records may come from different reads.
 * Spec: .scratch/funding-history-records/spec.md (tickets 01, 04).
 */
import { lastSettlement, parseDecimal, scale, schedule, type FundingHistoryLeg, type FundingRuleSegment,
  type HistoryPages, type SettledFundingEvent } from './history';
import { inferFundingCadence } from './cadence-inference';

const DAY = 24 * 3_600_000;
/** Kept before the newest read's cutoff: the 365-day window still has its whole basis. */
export const RECORD_RETENTION_MS = 366 * DAY;

export interface SettlementRecord {
  event: SettledFundingEvent;
  /** Observation time of the first read that returned this value. */
  firstSeenAt: number;
  /** Verification time and cutoff of the newest read that returned it. */
  confirmedAt: number;
  confirmedCutoff: number;
  /** Only restored reads have returned it: shown, never fresh. */
  restored?: true;
}

export interface RecordRevision { settledAt: number; kind: SettledFundingEvent['kind']; from: string[]; to: string; adoptedAt: number }

export interface LegRecords {
  /** The newest verified read: it binds freshness and the window end. */
  head: { cutoff: number; observedAt: number; verifiedAt: number; pages: HistoryPages['pages']; restored?: true } | null;
  /** Merged proven ranges (start, end], oldest first. */
  covered: Array<{ start: number; end: number }>;
  /** The part of `covered` proven by reads of this process, not restored ones. */
  confirmed: Array<{ start: number; end: number }>;
  /** By `settledAt:kind`: one variant, or several while their conflict is unresolved. */
  records: ReadonlyMap<string, SettlementRecord[]>;
  /** Per conflicting key: the value consecutive independent reads returned alone, and how many reads. */
  streaks: ReadonlyMap<string, { event: SettledFundingEvent; count: number; verifiedAt: number }>;
  revisions: RecordRevision[];
}

/** Every recorded value, conflicting variants included, oldest first. */
export const recordedEvents = (table: LegRecords): SettledFundingEvent[] =>
  [...table.records.values()].flat().map((r) => r.event).sort((a, b) => a.settledAt - b.settledAt);

export const EMPTY_RECORDS: LegRecords = { head: null, covered: [], confirmed: [], records: new Map(), streaks: new Map(), revisions: [] };

const key = (event: SettledFundingEvent) => `${event.settledAt}:${event.kind}`;

function sameValue(a: SettledFundingEvent, b: SettledFundingEvent, compareIntervals: boolean): boolean {
  const x = parseDecimal(a.rate);
  const y = parseDecimal(b.rate);
  const places = Math.max(x?.places ?? 0, y?.places ?? 0);
  const rate = x && y ? scale(x, places) === scale(y, places) : a.rate === b.rate;
  return rate && a.status === b.status && (!compareIntervals || a.intervalHours === null || b.intervalHours === null
    || a.intervalHours === b.intervalHours);
}

/** A complete, verified read with valid page evidence; anything less proves nothing. */
function proven(leg: FundingHistoryLeg): boolean {
  const { pages } = leg;
  return leg.verifiedAt !== null && leg.observedAt !== null && leg.verifiedAt >= leg.observedAt && pages.complete
    && !!pages.termination && pages.rangeStart <= pages.rangeEnd && pages.pages.length > 0
    && pages.pages.every((page) => page.request && page.rawHash && Number.isSafeInteger(page.count) && page.count >= 0);
}

const newer = (a: { cutoff: number; verifiedAt: number; restored?: true }, b: typeof a) =>
  a.cutoff - b.cutoff || Number(b.restored === true) - Number(a.restored === true) || a.verifiedAt - b.verifiedAt;

/**
 * Appends one read. A value that differs from the record is kept beside it as a
 * conflict; it replaces the record only once two consecutive independent reads
 * return it alone, leaving a revision. A record a complete read omits stays.
 */
export function appendRead(table: LegRecords, read: { cutoff: number; leg: FundingHistoryLeg }, compareIntervals = true): LegRecords {
  const { leg } = read;
  if (!proven(leg)) return table;
  const verifiedAt = leg.verifiedAt!;
  const restored = leg.restored === true;
  const { rangeStart, rangeEnd } = leg.pages;
  const records = new Map(table.records);
  const streaks = new Map(table.streaks);
  const revisions = [...table.revisions];
  const returned = new Map<string, SettledFundingEvent[]>();
  for (const event of leg.events) {
    if (event.settledAt <= rangeStart || event.settledAt > rangeEnd) continue;
    const values = returned.get(key(event)) ?? [];
    if (!values.some((v) => sameValue(v, event, compareIntervals))) values.push(event);
    returned.set(key(event), values);
  }
  const confirm = (record: SettlementRecord, event: SettledFundingEvent): SettlementRecord => {
    const { restored: _r, ...rest } = record;
    return { ...rest, event: record.event.intervalHours === null && event.intervalHours !== null ? event : record.event,
      confirmedAt: Math.max(record.confirmedAt, verifiedAt), confirmedCutoff: Math.max(record.confirmedCutoff, read.cutoff),
      ...(restored && record.restored ? { restored: true as const } : {}) };
  };
  const fresh = (event: SettledFundingEvent): SettlementRecord => ({ event, firstSeenAt: leg.observedAt!, confirmedAt: verifiedAt,
    confirmedCutoff: read.cutoff, ...(restored ? { restored: true as const } : {}) });
  for (const [k, values] of returned) {
    const variants = [...(records.get(k) ?? [])];
    for (const event of values) {
      const i = variants.findIndex((r) => sameValue(r.event, event, compareIntervals));
      if (i >= 0) variants[i] = confirm(variants[i]!, event);
      else variants.push(fresh(event));
    }
    const streak = streaks.get(k);
    const alone = values.length === 1 ? values[0]! : null;
    if (variants.length < 2 || !alone) streaks.delete(k);
    else if (streak && sameValue(streak.event, alone, compareIntervals) && streak.verifiedAt !== verifiedAt) {
      streaks.set(k, { event: alone, count: streak.count + 1, verifiedAt });
    } else if (!streak || !sameValue(streak.event, alone, compareIntervals)) streaks.set(k, { event: alone, count: 1, verifiedAt });
    const adopt = streaks.get(k);
    if (adopt && adopt.count >= 2) {
      const kept = variants.find((r) => sameValue(r.event, adopt.event, compareIntervals))!;
      revisions.push({ settledAt: kept.event.settledAt, kind: kept.event.kind, to: kept.event.rate, adoptedAt: verifiedAt,
        from: variants.filter((r) => r !== kept).map((r) => r.event.rate) });
      streaks.delete(k);
      records.set(k, [kept]);
    } else records.set(k, variants);
  }
  const range = { start: rangeStart, end: rangeEnd };
  const covered = mergeRanges([...table.covered, range]);
  const confirmed = restored ? table.confirmed : mergeRanges([...table.confirmed, range]);
  const candidate = { cutoff: read.cutoff, observedAt: leg.observedAt!, verifiedAt, pages: leg.pages.pages,
    ...(restored ? { restored: true as const } : {}) };
  const head = !table.head || newer(candidate, table.head) > 0 ? candidate : table.head;
  return prune({ head, covered, confirmed, records, streaks, revisions });
}

function mergeRanges(ranges: LegRecords['covered']): LegRecords['covered'] {
  return [...ranges].sort((a, b) => a.start - b.start).reduce<LegRecords['covered']>((out, range) => {
    const last = out.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else out.push({ ...range });
    return out;
  }, []);
}

/** The merged range of `ranges` reaching `at`, if any: the proven span ending at or after it. */
export const rangeAt = (ranges: LegRecords['covered'], at: number) => ranges.find((r) => r.start < at && r.end >= at);

function prune(table: LegRecords): LegRecords {
  const horizon = table.head!.cutoff - RECORD_RETENTION_MS;
  const records = new Map([...table.records].filter(([, variants]) => variants[0]!.event.settledAt > horizon));
  return { ...table, records, streaks: new Map([...table.streaks].filter(([k]) => records.has(k))),
    revisions: table.revisions.filter((r) => r.settledAt > horizon),
    covered: clipRanges(table.covered, horizon), confirmed: clipRanges(table.confirmed, horizon) };
}

/** Proven ranges cut at `horizon`: nothing before it is kept or claimed. */
export function clipRanges(ranges: LegRecords['covered'], horizon: number): LegRecords['covered'] {
  return ranges.filter((r) => r.end > horizon).map((r) => ({ start: Math.max(r.start, horizon), end: r.end }));
}

/**
 * The newest cadence taken to continue until the next read. The proof below is
 * what shows no settlement in between went unrecorded, so this never hides one.
 */
function extending(rules: FundingRuleSegment[], cutoff: number): FundingRuleSegment[] {
  const latest = [...rules].sort((a, b) => b.from - a.from)[0];
  if (!latest || latest.until > cutoff) return rules;
  return rules.map((rule) => (rule === latest ? { ...rule, until: cutoff + 1 } : rule));
}

/**
 * The records as one leg for the evaluator at up to `cutoff`. The evaluator only
 * needs the records to reach the newest settlement it expects at or before
 * `cutoff`, confirmed after that settlement by a read of this process; a leg
 * whose records stop before one stays at its newest read's cutoff. An inferred
 * cadence and listing are inferred again from all records, not the newest read.
 * `restored` here covers only the newest read; see `restoredBetween`.
 */
export function recordsLeg(meta: FundingHistoryLeg, table: LegRecords, cutoff: number):
  { cutoff: number; leg: FundingHistoryLeg } {
  const head = table.head;
  if (!head) {
    const { restored: _r, settlementProof: _p, ...base } = meta;
    return { cutoff, leg: base };
  }
  const range = rangeAt(table.covered, head.cutoff) ?? { start: head.cutoff, end: head.cutoff };
  const { restored: _r, settlementProof: _p, ...base } = meta;
  let leg: FundingHistoryLeg = { ...base, observedAt: head.observedAt, verifiedAt: head.verifiedAt,
    pages: { complete: true, rangeStart: range.start, rangeEnd: head.cutoff, pages: head.pages, termination: 'records' },
    events: recordedEvents(table), ...(head.restored ? { restored: true as const } : {}) };
  if (meta.cadence?.basis === 'inferred') {
    leg = inferFundingCadence({ ...leg, listing: meta.listing?.kind === 'inferred' ? null : meta.listing });
  }
  leg = { ...leg, rules: extending(leg.rules, cutoff) };
  // The last settlement the evaluator will expect at this cutoff: a record of it,
  // confirmed after it by a read of this process, is what proves the cutoff reached.
  const newest = lastSettlement(leg, cutoff);
  const record = newest === null ? undefined : table.records.get(`${newest}:regular`)
    ?.find((candidate) => !candidate.restored && candidate.confirmedAt > newest);
  const settlementProof = newest !== null && record ? { settledAt: newest, confirmedAt: record.confirmedAt } : null;
  return { cutoff: settlementProof || head.cutoff >= cutoff ? cutoff : head.cutoff, leg: { ...leg, settlementProof } };
}

/**
 * Expected settlements inside proven ranges that have no regular record: what
 * leaves a window `partial`. Each comes with its expected neighbours (or the
 * range's bounds), so a refill reads only (before, after]. Rules that do not
 * cover a range explain nothing there; the evaluator reports them instead.
 */
export function missingSettlements(table: LegRecords, rules: FundingRuleSegment[]):
  Array<{ settledAt: number; before: number; after: number }> {
  const from = Math.min(...rules.map((r) => r.from));
  return table.covered.flatMap((range) => {
    const times = schedule(rules, Math.max(range.start, from), range.end) ?? [];
    return times.flatMap((settledAt, i) => table.records.has(`${settledAt}:regular`) ? []
      : [{ settledAt, before: times[i - 1] ?? range.start, after: times[i + 1] ?? range.end }]);
  });
}

/** Whether (start, end] reaches past what reads of this process proved: shown, never fresh. */
export function restoredBetween(table: LegRecords, start: number, end: number): boolean {
  if (!table.head) return false;
  const range = rangeAt(table.confirmed, Math.min(end, table.head.cutoff));
  return !range || range.start > start;
}

/**
 * Whether two record tables hold the same evidence a reader can act on: recorded
 * values (conflicts included), proven spans and live confirmation. Read and
 * confirmation times alone do not count, so an unchanged round may keep its snapshot.
 */
export function sameRecords(a: LegRecords, b: LegRecords): boolean {
  const sameEvent = (x: SettledFundingEvent, y: SettledFundingEvent) => x.settledAt === y.settledAt && x.kind === y.kind
    && sameValue(x, y, true);
  const sameRanges = (x: LegRecords['covered'], y: LegRecords['covered']) => x.length === y.length
    && x.every((range, i) => range.start === y[i]!.start && range.end === y[i]!.end);
  if (Number(a.head?.restored === true) !== Number(b.head?.restored === true)) return false;
  if (!sameRanges(a.covered, b.covered) || !sameRanges(a.confirmed, b.confirmed)) return false;
  if (a.records.size !== b.records.size) return false;
  for (const [key, variants] of a.records) {
    const other = b.records.get(key);
    if (!other || other.length !== variants.length) return false;
    if (!variants.every((record) => other.some((candidate) => Number(candidate.restored === true)
      === Number(record.restored === true) && sameEvent(candidate.event, record.event)))) return false;
  }
  return true;
}

/** Records folded from whole reads, oldest first: a read of this process beats a restored one at the same cutoff. */
export function recordsFromReads(reads: Array<{ cutoff: number; leg: FundingHistoryLeg }>, compareIntervals = true): LegRecords {
  return [...reads].sort((a, b) => a.cutoff - b.cutoff || Number(b.leg.restored === true) - Number(a.leg.restored === true)
    || (a.leg.verifiedAt ?? -Infinity) - (b.leg.verifiedAt ?? -Infinity))
    .reduce((table, read) => appendRead(table, read, compareIntervals), EMPTY_RECORDS);
}
