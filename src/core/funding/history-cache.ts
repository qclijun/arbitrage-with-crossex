/**
 * Read-only side of settled funding history. The background refresher is the
 * only writer; readers get the last PUBLISHED snapshot and never trigger a
 * fetch, so a page request cannot reach a venue. Rebuildable: a restart either
 * restores the last saved snapshot as observation-only `restored` reads (original
 * timestamps, never fresh) or is a cold start (UNKNOWN).
 */
import {
  evaluateFundingHistory,
  snapshotCutoff,
  type FundingHistoryLeg,
  type FundingHistoryResult,
  type ReadableDays,
} from './history';
import { recordsLeg, restoredBetween, type LegRecords } from './history-records';
import type { HistoryGap } from './history-due';

export interface HistoryLegKey {
  venue: string;
  /** Venue-native contract ID. */
  contractId: string;
}

export const legKey = (key: HistoryLegKey): string => `${key.venue}\u0000${key.contractId}`;

export interface HistoryWindowEvidence { cutoff: number; leg: FundingHistoryLeg; }

export interface CachedHistoryLeg {
  /** The cutoff of the leg's newest read; older than the snapshot's when its refresh failed or was not due. */
  cutoff: number;
  /** The newest read, or the placeholder before one: source, listing, rules, cadence and the last attempt. */
  leg: FundingHistoryLeg;
  /** Every settlement the leg's reads returned, and the ranges they proved. */
  records: LegRecords;
  /** Rolling re-read: the next one ends at `end` (null: start again at the newest read), after `at` plus the review interval. */
  review?: { at: number; end: number | null };
  /** The last backfill, refill or review read: its time and why it failed, if it did. */
  background?: { at: number; reason?: string; detail?: string };
  /** Missing settlements and their refill backoff, saved with the leg so a restart resumes it. */
  gaps?: HistoryGap[];
}

const DAY = 24 * 60 * 60_000;

const views = new WeakMap<CachedHistoryLeg, Map<number, ReturnType<typeof recordsLeg>>>();

/** The leg's window evidence at up to `cutoff`, from its records (see `recordsLeg`); built once per published leg. */
export function recordEvidence(cached: CachedHistoryLeg, days: ReadableDays, cutoff: number): HistoryWindowEvidence {
  let at = views.get(cached);
  if (!at) views.set(cached, at = new Map());
  let read = at.get(cutoff);
  if (!read) at.set(cutoff, read = recordsLeg(cached.leg, cached.records, cutoff));
  const restored = !read.leg.restored && restoredBetween(cached.records, read.cutoff - days * DAY, read.cutoff);
  return restored ? { ...read, leg: { ...read.leg, restored: true } } : read;
}

export interface HistorySnapshot {
  id: string;
  /** Common cutoff of every comparable result in this snapshot. */
  cutoff: number;
  publishedAt: number;
  legs: ReadonlyMap<string, CachedHistoryLeg>;
  /** Loaded from the local cache at startup, as saved at `savedAt`; no round has published since. */
  restored?: { savedAt: number };
}

/** Why a leg's read ended early; also a venue's `stopped` reason. */
export type HistoryStopReason = 'rate-limited' | 'budget-exhausted' | 'deadline' | 'timeout' | 'error'
  | 'pagination-stalled' | 'settlement-unnormalized';
/** A leg attempt's failure: a stop, or why no read was made. */
export type HistoryAttemptReason = HistoryStopReason | 'schedule-unverified' | 'no-history-source'
  | 'no-history-read' | 'source-error';

export interface HistoryVenueReport {
  requests: number;
  legs: number;
  /** Legs whose full requested range was read and verified this round. */
  refreshed: number;
  /** Why this venue stopped early (rate-limited, budget-exhausted, deadline), if it did. */
  stopped: HistoryStopReason | null;
}

export interface HistoryRoundReport {
  startedAt: number;
  finishedAt: number;
  cutoff: number;
  /** `unchanged`: nothing a reader could act on moved, so the published snapshot stands. */
  outcome: 'published' | 'unchanged' | 'failed';
  reason?: 'leg-list-failed' | 'round-error';
  requests: number;
  venues: Record<string, HistoryVenueReport>;
}

export interface HistoryPairRequest {
  underlying: string;
  short: HistoryLegKey;
  long: HistoryLegKey;
  days: ReadableDays;
}

/** The local history cache: what startup restored, and how the latest save went. */
export interface HistoryPersistenceView {
  restore: { at: number; outcome: 'restored' | 'empty' | 'discarded' | 'unavailable'; reason?: string; legs?: number } | null;
  lastSave: { at: number; outcome: 'saved' | 'failed'; reason?: string } | null;
}

export type HistoryCacheView =
  | { state: 'cold'; snapshotId: null; cutoff: null; cutoffBehind: null; publishedAt: null; restored: null;
    refreshing: boolean; lastRound: HistoryRoundReport | null; persistence: HistoryPersistenceView }
  | { state: 'ready'; snapshotId: string; cutoff: number; cutoffBehind: boolean; publishedAt: number;
    restored: { savedAt: number } | null;
    refreshing: boolean; lastRound: HistoryRoundReport | null; persistence: HistoryPersistenceView };

export type HistoryAdmission =
  | { admitted: true; result: FundingHistoryResult }
  | { admitted: false; reason: 'history-cold-start' | 'history-snapshot-superseded'
    | 'history-cutoff-behind' | 'history-leg-missing' | 'history-restored' | 'history-ineligible'; result?: FundingHistoryResult };

export class FundingHistoryCache {
  private current: HistorySnapshot | null = null;
  private round: HistoryRoundReport | null = null;
  private running = false;
  private persistence: HistoryPersistenceView = { restore: null, lastSave: null };

  snapshot(): HistorySnapshot | null {
    return this.current;
  }

  /** Refresher only. */
  setRefreshing(running: boolean): void {
    this.running = running;
  }

  /** Startup only: shows the saved snapshot until the first round publishes; never replaces a published one. */
  restore(snapshot: HistorySnapshot & { restored: { savedAt: number } }): void {
    if (!this.current) this.current = snapshot;
  }

  setPersistence(change: Partial<HistoryPersistenceView>): void {
    this.persistence = { ...this.persistence, ...change };
  }

  /** Refresher only: swaps the whole snapshot at once, so no reader sees a half-built round. No report: mid-round. */
  publish(snapshot: HistorySnapshot | null, report?: HistoryRoundReport): void {
    if (snapshot) this.current = snapshot;
    if (report) this.round = report;
  }

  view(now: number): HistoryCacheView {
    const snap = this.current;
    if (!snap) {
      return { state: 'cold', snapshotId: null, cutoff: null, cutoffBehind: null, publishedAt: null, restored: null,
        refreshing: this.running, lastRound: this.round, persistence: this.persistence };
    }
    return { state: 'ready', snapshotId: snap.id, cutoff: snap.cutoff, cutoffBehind: snap.cutoff < snapshotCutoff(now),
      publishedAt: snap.publishedAt, restored: snap.restored ?? null, refreshing: this.running, lastRound: this.round,
      persistence: this.persistence };
  }

  /**
   * Both legs' records at the snapshot cutoff. A leg whose records stop at an
   * older cutoff binds the pair to that cutoff: stale, observation only.
   */
  evaluate(pair: HistoryPairRequest, now: number): FundingHistoryResult | null {
    const snap = this.current;
    const short = snap?.legs.get(legKey(pair.short));
    const long = snap?.legs.get(legKey(pair.long));
    // A reader clock behind the snapshot has no window to evaluate.
    if (!snap || !short || !long || snap.cutoff > snapshotCutoff(now)) return null;
    let a = recordEvidence(short, pair.days, snap.cutoff);
    let b = recordEvidence(long, pair.days, snap.cutoff);
    const cutoff = Math.min(a.cutoff, b.cutoff);
    if (a.cutoff !== cutoff) a = recordEvidence(short, pair.days, cutoff);
    if (b.cutoff !== cutoff) b = recordEvidence(long, pair.days, cutoff);
    return evaluateFundingHistory({ snapshotId: snap.id, underlying: pair.underlying, cutoff, days: pair.days,
      short: a.leg, long: b.leg, now });
  }

  /** Server-side history admission: the caller's snapshot must still be current, at the current cutoff, and eligible now. */
  recheck(request: HistoryPairRequest & { snapshotId: string }, now: number): HistoryAdmission {
    const snap = this.current;
    if (!snap) return { admitted: false, reason: 'history-cold-start' };
    if (snap.id !== request.snapshotId) {
      // Counted to decide whether content-derived snapshot ids are worth building (ids carry the cutoff).
      console.warn(`funding history-snapshot-superseded: preview=${request.snapshotId} current=${snap.id}`);
      return { admitted: false, reason: 'history-snapshot-superseded' };
    }
    if (snap.cutoff !== snapshotCutoff(now)) return { admitted: false, reason: 'history-cutoff-behind' };
    const result = this.evaluate(request, now);
    if (!result) return { admitted: false, reason: 'history-leg-missing' };
    if (result.short.restored || result.long.restored) return { admitted: false, reason: 'history-restored', result };
    if (!result.historyEligible || result.cutoff !== snap.cutoff) return { admitted: false, reason: 'history-ineligible', result };
    return { admitted: true, result };
  }
}
