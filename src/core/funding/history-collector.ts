/**
 * Bounded background collection of settled funding history into the read-only
 * cache. Every venue read goes through one budgeted `call`, so requests,
 * concurrency, timeouts and retries are capped per round; what does not fit is
 * reported, never promised. Venue IO lives behind `FundingHistorySource` ports.
 */
import {
  FundingHistoryCache,
  legKey,
  type CachedHistoryLeg,
  type HistoryAttemptReason,
  type HistoryLegKey,
  type HistoryRoundReport,
  type HistorySnapshot,
} from './history-cache';
import { snapshotCutoff, type FundingHistoryLeg } from './history';
import { gapDue, legDue, registerGaps, type HistoryGap, type SettlementHint } from './history-due';
import { legContext, placeholder, readRange, RoundStop, safeHistoryErrorDetail, segmentBefore, withTimeout,
  type LegContext } from './history-collection';
import { inferFundingCadence } from './cadence-inference';
import { appendRead, EMPTY_RECORDS, rangeAt, recordedEvents, sameRecords, type LegRecords } from './history-records';
import { HISTORY_BUDGET, makeCall, type FundingHistorySource, type HistoryBudget, type RoundState, type VenueState } from './history-call';

export { legDue, type SettlementHint } from './history-due';
export { HISTORY_BUDGET, HistoryQuotaWaitError, HistoryRateLimitError, VENUE_SPACING_MS, type FundingHistorySource, type HistoryBudget,
  type HistoryCall, type HistorySourcePage } from './history-call';

const DAY = 24 * 60 * 60_000;

function failedReport(startedAt: number, reason: NonNullable<HistoryRoundReport['reason']>): HistoryRoundReport {
  return { startedAt, finishedAt: Date.now(), cutoff: snapshotCutoff(startedAt), outcome: 'failed', reason, requests: 0, venues: {} };
}

export interface FundingHistoryRefresherDeps {
  /** Production accepts explicitly labelled data-derived schedules. Strict callers can omit this. */
  inferCadence?: boolean;
  cache: FundingHistoryCache;
  sources: FundingHistorySource[];
  /** The current CrossEx live contracts, mapped to venue-native IDs. */
  legs(): Promise<HistoryLegKey[]>;
  budget?: Partial<HistoryBudget>;
  random?: () => number;
  /** The venue feeds' current settlement timing, read once per round: a lookup by leg. */
  settlementHints?(): (key: HistoryLegKey) => SettlementHint | null;
  /** Called after each published round; a throw never fails the round. */
  persist?(snapshot: HistorySnapshot): void;
}

type Phase = 'incremental' | 'refill' | 'backfill' | 'review';

function failure(err: unknown): { reason: HistoryAttemptReason; detail?: string } {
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
function sameLegs(a: ReadonlyMap<string, CachedHistoryLeg>, b: ReadonlyMap<string, CachedHistoryLeg>): boolean {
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

/**
 * Each round reads, per venue and in this order, and across venues one phase at
 * a time, so a budget or deadline cut drops the last first: (1) every due leg
 * from a day before its newest record to the cutoff; (2) each gap whose backoff
 * is up, from the settlement expected before it to the one after; (3) one older segment at a
 * time, newest first, until each leg's confirmed records reach a year (or its
 * listing); (4) one segment of rolling review per leg each `reviewEveryMs`.
 * Nothing but the records carries over: a cut read is simply made again.
 */
export function createFundingHistoryRefresher(deps: FundingHistoryRefresherDeps) {
  const budget: HistoryBudget = { ...HISTORY_BUDGET, ...deps.budget };
  const sources = new Map(deps.sources.map((s) => [s.venue, s]));
  let snapshotSeq = 0;
  let inflight: Promise<HistoryRoundReport> | null = null;
  /**
   * The last round's working set, published or not. Review progress, gap backoff
   * and attempt times live in memory only, so an unchanged round still moves them.
   */
  let remembered: Map<string, CachedHistoryLeg> | null = null;

  /** The newest read's source, listing and rules, with cadence and listing inferred from all records when allowed. */
  function described(base: FundingHistoryLeg, records: LegRecords): FundingHistoryLeg {
    const head = records.head;
    if (!deps.inferCadence || !head) return base;
    const range = rangeAt(records.covered, head.cutoff) ?? { start: head.cutoff };
    const all = inferFundingCadence({ ...base, events: recordedEvents(records),
      pages: { complete: true, rangeStart: range.start, rangeEnd: head.cutoff, pages: head.pages, termination: 'records' } });
    return { ...base, rules: all.rules, cadence: all.cadence, listing: all.listing };
  }

  async function round(): Promise<HistoryRoundReport> {
    const startedAt = Date.now();
    /** The leg with its gaps registered at this round; the same object when they did not change, so its evaluation stays cached. */
    const withGaps = (was: CachedHistoryLeg): CachedHistoryLeg => {
      const gaps = registerGaps(was, startedAt);
      return JSON.stringify(gaps) === JSON.stringify(was.gaps ?? []) ? was : { ...was, gaps };
    };
    const cutoff = snapshotCutoff(startedAt);
    const deadline = startedAt + budget.deadlineMs;
    const hardStop = deadline + (budget.maxRetries + 1) * budget.timeoutMs + budget.maxRetries * budget.retryJitterMs[1];
    const state: RoundState = { cutoff, deadline, hardStop, globalLeft: budget.globalRequests, requests: 0, venues: new Map() };
    let keys: HistoryLegKey[];
    try {
      keys = await withTimeout(() => deps.legs(), budget.timeoutMs);
    } catch {
      return failedReport(startedAt, 'leg-list-failed');
    }
    const prior = remembered ?? deps.cache.snapshot()?.legs;
    const next = new Map<string, CachedHistoryLeg>();
    const current = (id: string) => next.get(id) ?? prior?.get(id);
    const hint = deps.settlementHints?.() ?? (() => null);
    const byVenue = new Map<string, HistoryLegKey[]>();
    const failed = (key: HistoryLegKey, reason: HistoryAttemptReason, detail?: string, sourceReason?: string): CachedHistoryLeg => {
      const was = current(legKey(key));
      const lastAttempt = { at: Date.now(), outcome: 'error' as const, reason, ...(detail ? { detail } : {}) };
      // A venue that says its historical policy changed revokes the leg's proof even when the read then fails.
      const source = (leg: FundingHistoryLeg) => (sourceReason ? { ...leg.source, reason: sourceReason } : leg.source);
      return was ? { ...was, leg: { ...was.leg, lastAttempt, source: source(was.leg) } }
        : { cutoff, leg: { ...placeholder(key, sources.get(key.venue)), lastAttempt }, records: EMPTY_RECORDS };
    };
    for (const key of new Map(keys.map((k) => [legKey(k), k])).values()) {
      const id = legKey(key);
      const was = prior?.get(id);
      // After a clock rollback, records read at a later hour are not this hour's evidence: read the leg again.
      if (was) next.set(id, was.records.head && was.records.head.cutoff > cutoff ? { cutoff, leg: was.leg, records: EMPTY_RECORDS } : was);
      if (sources.has(key.venue)) byVenue.set(key.venue, [...(byVenue.get(key.venue) ?? []), key]);
      else next.set(id, failed(key, 'no-history-source'));
    }
    const venues = [...byVenue].map(([venue, queue]) => {
      const tally: VenueState = { requests: 0, legs: queue.length, refreshed: 0, stopped: null, left: budget.venueRequests, nextAt: 0 };
      state.venues.set(venue, tally);
      return { venue, queue, tally, source: sources.get(venue)!, call: makeCall(state, venue, budget, deps.random ?? Math.random),
        contexts: new Map<string, Promise<LegContext>>() };
    });
    type Venue = typeof venues[number];
    const floorOf = (v: Venue) => cutoff - Math.min(v.source.maxDays ?? 365, 365) * DAY;

    /** One read for one leg; whether it landed. */
    async function read(v: Venue, key: HistoryLegKey, phase: Phase, range: { start: number; end: number }): Promise<boolean> {
      const id = legKey(key);
      const cold = !current(id)?.records.head;
      let context: LegContext | undefined;
      try {
        const contexts = v.contexts;
        if (!contexts.has(id)) contexts.set(id, legContext(key, v.source, v.call, state));
        context = await contexts.get(id)!;
        const leg = await readRange(key, v.source, v.call, state, context, range, deps.inferCadence);
        const was = current(id);
        const records = appendRead(was?.records ?? EMPTY_RECORDS, { cutoff: range.end, leg }, !deps.inferCadence);
        const lastAttempt = phase === 'incremental' || cold || !was ? { at: Date.now(), outcome: 'success' as const } : was.leg.lastAttempt;
        const meta = described({ ...leg, lastAttempt, events: [], pages: { ...leg.pages, complete: false } }, records);
        next.set(id, { ...was, cutoff: records.head?.cutoff ?? cutoff, leg: meta, records,
          // The review clock starts with the leg's first read; later reads do not reset it.
          ...(phase === 'review' ? { review: { at: Date.now(), end: range.start } } : was?.review ? {} : { review: { at: Date.now(), end: null } }),
          ...(phase === 'incremental' || cold ? {} : { background: { at: Date.now() } }) });
        if (phase === 'incremental' || cold) v.tally.refreshed += 1;
        return true;
      } catch (err) {
        const { reason, detail } = failure(err);
        if (phase === 'incremental' || cold) next.set(id, failed(key, reason, detail, context?.proofRejected));
        else {
          const was = current(id)!;
          next.set(id, { ...was, background: { at: Date.now(), reason, ...(detail ? { detail } : {}) },
            // A review cut by the venue's stop is retried next round; one the leg failed waits its interval.
            ...(phase === 'review' && !v.tally.stopped ? { review: { at: Date.now(), end: range.end } } : {}) });
        }
        return false;
      }
    }

    /**
     * Runs `step` for each venue's legs with its concurrency. A stopped venue starts
     * nothing more, except with `all`: each due leg still records why it was not read
     * (no request is sent), and a venue's revoked policy still reaches it.
     */
    const each = <T = HistoryLegKey>(step: (v: Venue, item: T) => Promise<boolean | void>, pick: (v: Venue) => T[], all = false) =>
      Promise.all(venues.map(async (v) => {
        const queue = pick(v);
        const worker = async () => {
          for (let key = queue.shift(); key && (all || !v.tally.stopped); key = queue.shift()) await step(v, key);
        };
        await Promise.all(Array.from({ length: budget.venueConcurrency }, worker));
      }));

    // (1) Incremental reads of due legs, least recently verified first.
    const verified = (key: HistoryLegKey) => { const head = prior?.get(legKey(key))?.records.head; return head && !head.restored ? head.verifiedAt : -Infinity; };
    await each(async (v, key) => {
      const records = current(legKey(key))!.records;
      let newest = records.records.size ? -Infinity : records.head!.cutoff;
      for (const variants of records.records.values()) newest = Math.max(newest, variants[0]!.event.settledAt);
      await read(v, key, 'incremental', { start: Math.min(newest, cutoff) - DAY, end: cutoff });
    }, (v) => v.queue.filter((key) => current(legKey(key))?.records.head && legDue(prior?.get(legKey(key)), cutoff, hint(key)))
      .sort((a, b) => verified(a) - verified(b) || legKey(a).localeCompare(legKey(b))), true);
    /** The snapshot readers currently see; an early publish below may replace it. */
    let published = deps.cache.snapshot();
    let publishedEarly = false;
    const nextSnapshot = (): HistorySnapshot => {
      snapshotSeq += 1;
      return { id: `fh-${cutoff}-${startedAt}-${snapshotSeq}`, cutoff, publishedAt: Date.now(), legs: new Map(next) };
    };
    // A new hour (or the first after a restart) publishes once its due reads land, not after minutes of backfill.
    if (published && (published.restored || published.cutoff < cutoff)) {
      published = nextSnapshot();
      publishedEarly = true;
      deps.cache.publish(published);
    }

    // (2) Refill: each leg's gaps found in an earlier round whose backoff is up, newest first; due gaps
    // whose ranges touch share one read. A failed read the venue's stop cut is not counted; one that
    // landed without the settlement is.
    type Refill = { key: HistoryLegKey; start: number; end: number; at: number[] };
    const refills = (key: HistoryLegKey): Refill[] => {
      const was = current(legKey(key));
      if (was?.records.head) next.set(legKey(key), withGaps(was));
      const due = (next.get(legKey(key))?.gaps ?? []).filter((gap) => gapDue(gap, startedAt, budget.intervalMs));
      return due.reduceRight<Refill[]>((out, gap) => {
        const last = out.at(-1);
        if (last && gap.after >= last.start) {
          last.start = gap.before;
          last.at.push(gap.settledAt);
        } else out.push({ key, start: gap.before, end: gap.after, at: [gap.settledAt] });
        return out;
      }, []);
    };
    const recorded = (id: string, at: number) => current(id)!.records.records.has(`${at}:regular`);
    await each<Refill>(async (v, refill) => {
      const id = legKey(refill.key);
      if (refill.at.every((at) => recorded(id, at))) return;
      const ok = await read(v, refill.key, 'refill', { start: refill.start, end: refill.end });
      if (!ok && v.tally.stopped) return;
      const was = current(id)!;
      next.set(id, { ...was, gaps: was.gaps?.map((g) => refill.at.includes(g.settledAt) && !recorded(id, g.settledAt)
        ? { ...g, triedAt: startedAt, attempts: g.attempts + 1 } : g) });
    }, (v) => v.queue.flatMap(refills));

    // (3) Backfill and confirmation: one segment per leg per pass, newest first. A leg
    // whose read fails or does not move its frontier waits for the next round.
    const parked = new Set<string>();
    const frontier = (v: Venue, key: HistoryLegKey): number | null => {
      const was = current(legKey(key));
      const listing = was?.leg.listing?.kind === 'inferred' ? null : was?.leg.listing?.at ?? null;
      const head = was?.records.head;
      const end = !head ? cutoff : rangeAt(was!.records.confirmed, head.cutoff)?.start ?? head.cutoff;
      return !parked.has(legKey(key)) && end > Math.max(floorOf(v), listing ?? -Infinity) ? end : null;
    };
    for (;;) {
      const work = venues.map((v) => v.queue.filter((key) => !v.tally.stopped && frontier(v, key) !== null));
      if (!work.some((list) => list.length)) break;
      await each(async (v, key) => {
        const end = frontier(v, key)!;
        const ok = await read(v, key, 'backfill', segmentBefore(end, cutoff, floorOf(v), v.source.maxSegmentDays ?? 365));
        if (!ok || frontier(v, key) === end) {
          parked.add(legKey(key));
        }
      }, (v) => work[venues.indexOf(v)]!);
    }

    // (4) Rolling review of proven history, one segment per leg when its interval is up.
    await each(async (v, key) => {
      const was = current(legKey(key))!;
      const head = was.records.head!;
      const lowest = rangeAt(was.records.covered, head.cutoff)!.start;
      const end = was.review?.end != null && was.review.end > lowest ? was.review.end : head.cutoff;
      await read(v, key, 'review', segmentBefore(end, cutoff, lowest, v.source.maxSegmentDays ?? 365));
    }, (v) => v.queue.filter((key) => {
      const was = current(legKey(key));
      return was?.records.head && rangeAt(was.records.covered, was.records.head.cutoff)
        && (was.review?.at ?? -Infinity) + budget.reviewEveryMs <= Date.now();
    }));

    for (const [id, was] of next) if (was.records.head) next.set(id, withGaps(was));
    // A new leg its venue stopped before reaching still shows why it has no history.
    for (const v of venues) for (const key of v.queue) if (!next.has(legKey(key))) next.set(legKey(key), failed(key, v.tally.stopped ?? 'budget-exhausted'));
    remembered = next;
    const report = Object.fromEntries([...state.venues].map(([venue, { left: _l, nextAt: _n, ...tally }]) => [venue, tally]));
    // Nothing a reader could act on moved: keep the published snapshot (and the previews bound to it).
    const settles = published !== null && !published.restored && published.cutoff === cutoff && sameLegs(published.legs, next);
    if (settles && !publishedEarly) {
      const unchanged: HistoryRoundReport = { startedAt, finishedAt: Date.now(), cutoff, outcome: 'unchanged', requests: state.requests, venues: report };
      deps.cache.publish(null, unchanged);
      return unchanged;
    }
    const finished: HistoryRoundReport = { startedAt, finishedAt: Date.now(), cutoff, outcome: 'published', requests: state.requests, venues: report };
    const snapshot: HistorySnapshot = settles && published ? published : nextSnapshot();
    deps.cache.publish(snapshot, finished);
    try { deps.persist?.(snapshot); } catch { /* the cache file is optional; the round stands */ }
    return finished;
  }

  function runOnce(): Promise<HistoryRoundReport> {
    if (inflight) return inflight;
    deps.cache.setRefreshing(true);
    const startedAt = Date.now();
    inflight = round().catch(() => failedReport(startedAt, 'round-error')).then((report) => {
      // A failed round only records why; the last published snapshot stays.
      if (report.outcome === 'failed') deps.cache.publish(null, report);
      return report;
    }).finally(() => {
      inflight = null;
      deps.cache.setRefreshing(false);
    });
    return inflight;
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Each interval plus the offset; a round still running absorbs the tick. */
  function schedule(): void {
    const now = Date.now();
    const at = Math.floor((now - budget.offsetMs) / budget.intervalMs) * budget.intervalMs + budget.intervalMs + budget.offsetMs;
    timer = setTimeout(() => {
      void runOnce();
      schedule();
    }, at - now);
    timer.unref?.();
  }

  return {
    runOnce,
    /** Runs a round now (unless a scheduled one is due within the offset), then on schedule. */
    start(): void {
      if (timer) return;
      if (Date.now() % budget.intervalMs >= budget.offsetMs) void runOnce();
      schedule();
    },
    stop(): void {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
