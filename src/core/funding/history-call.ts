/**
 * The budgeted venue call behind every history read: per-round request, venue,
 * spacing, timeout and retry caps, and the source port the venues implement.
 */
import type { FundingHistoryLeg, FundingRuleSegment } from './history';
import type { HistoryStopReason, HistoryVenueReport } from './history-cache';
import { RoundStop, safeHistoryErrorDetail, withTimeout } from './history-collection';

const MINUTE = 60_000;

/**
 * Internal per-round guards from 07's research — not venue capacity promises.
 * Lower venue limits apply through `VENUE_SPACING_MS`: OKX 10 req/2 s per IP and
 * contract; Hyperliquid 1200 weight/min with weight growing with response size;
 * Lighter 60 requests/min per IP across every endpoint.
 */
export const HISTORY_BUDGET = {
  /**
   * How often a round checks which legs are due. A leg is read only when a
   * settlement is due since its last read (or that read failed or is pending),
   * so most rounds send nothing.
   */
  intervalMs: 10 * MINUTE,
  /** Rounds start this long after each interval, so the hour's settlement has posted. */
  offsetMs: MINUTE,
  deadlineMs: 4 * MINUTE,
  globalRequests: 240,
  venueRequests: 80,
  venueConcurrency: 2,
  timeoutMs: 5_000,
  maxRetries: 1,
  retryJitterMs: [250, 1_000] as const,
  /** A leg re-reads one older segment this often, so a year is reviewed in about one to two weeks. */
  reviewEveryMs: 12 * 60 * MINUTE,
};
export type HistoryBudget = typeof HISTORY_BUDGET;

/** Minimum gap between request starts per venue; a venue whose limit 07 could not find gets the slow default. */
export const VENUE_SPACING_MS: Record<string, number> = { BINANCE: 0, BYBIT: 0, OKX: 250, HYPERLIQUID: 2_500, LIGHTER: 3_000 };
const DEFAULT_SPACING_MS = 1_000;

/**
 * Budgeted venue read: `request` is the canonical request recorded as evidence.
 * `run` must honour the abort signal, or a timed-out read still occupies the venue.
 * Throw `HistoryRateLimitError` (or an error with `response.status` 429/418) to stop the venue.
 */
export type HistoryCall = <T>(request: string, run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export interface HistorySourcePage {
  rows: Array<Record<string, unknown>>;
  rawHash: string;
  firstAt: number | null;
  lastAt: number | null;
  /** Next-page cursor; required unless `done`. */
  cursor: string | null;
  /** The source proved no further rows exist in the requested range. */
  done: boolean;
}

export interface FundingHistorySource {
  venue: string;
  api: string;
  version: string;
  /** Longest window the endpoint can serve, when shorter than a year. */
  maxDays?: number;
  /** Days per backfill or review read, when a venue caps rows per page; reads always split at window boundaries. */
  maxSegmentDays?: number;
  /** Known contract context. Missing listing/cadence blocks eligibility, but not collection of actual rates. */
  context(contractId: string, call: HistoryCall): Promise<{ listing: FundingHistoryLeg['listing']; rules: FundingRuleSegment[];
    proofRejected?: 'historical-policy-changed' } | null>;
  /** One page of settled history in (range.start, range.end]. */
  page(contractId: string, range: { start: number; end: number }, cursor: string | null, call: HistoryCall): Promise<HistorySourcePage>;
  /** Settlement hour and evidence for an off-hour processing timestamp (HL/Aster). */
  timeMapping?(row: Record<string, unknown>): { settlementAt: number; evidence: string } | undefined;
}

/** A venue said "slow down" in any form (429, ban, insufficient weight): stop it for the round. */
export class HistoryRateLimitError extends Error {
  constructor(message = 'history-rate-limit', readonly retryAfterMs?: number) { super(message); }
}

/** A local preflight reservation did not send a request; wait without consuming the wire budget. */
export class HistoryQuotaWaitError extends HistoryRateLimitError {
  constructor(readonly waitMs: number) { super('public-quota-wait', waitMs); }
}


export interface RoundState {
  cutoff: number;
  /** No request starts after this. */
  deadline: number;
  /** Nothing of the round runs past this: the deadline plus one request's worst case. */
  hardStop: number;
  globalLeft: number;
  requests: number;
  venues: Map<string, VenueState>;
}

export type VenueState = HistoryVenueReport & { left: number; nextAt: number };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 429, and Binance's 418 IP ban: stop the venue for the round rather than retry into it. */
function rateLimited(err: unknown): boolean {
  if (err instanceof HistoryRateLimitError) return true;
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 429 || status === 418;
}


export function makeCall(state: RoundState, venue: string, budget: HistoryBudget, random: () => number): HistoryCall {
  const v = state.venues.get(venue)!;
  const spacing = VENUE_SPACING_MS[venue] ?? DEFAULT_SPACING_MS;
  const checkBudget = () => {
    if (!v.stopped && Date.now() >= state.deadline) v.stopped = 'deadline';
    if (!v.stopped && (state.globalLeft <= 0 || v.left <= 0)) v.stopped = 'budget-exhausted';
    if (v.stopped) throw new RoundStop(v.stopped);
  };
  return async (_request, run) => {
    let failure: HistoryStopReason = 'error';
    let detail: string | undefined;
    for (let attempt = 0; attempt <= budget.maxRetries; attempt += 1) {
      checkBudget();
      if (attempt > 0) {
        const [low, high] = budget.retryJitterMs;
        await sleep(low + Math.floor(random() * (high - low)));
      }
      const wait = v.nextAt - Date.now();
      v.nextAt = Math.max(Date.now(), v.nextAt) + spacing;
      if (wait > 0) await sleep(wait);
      checkBudget();
      state.globalLeft -= 1;
      v.left -= 1;
      v.requests += 1;
      state.requests += 1;
      try {
        return await withTimeout(run, budget.timeoutMs);
      } catch (err) {
        if (err instanceof HistoryQuotaWaitError) {
          // The public reader rejected before HTTP. Keep both the request and
          // retry allowances, then wait inside the round's existing deadline.
          state.globalLeft += 1; v.left += 1; state.requests -= 1; v.requests -= 1;
          if (v.stopped === 'budget-exhausted' && state.globalLeft > 0 && v.left > 0) v.stopped = null;
          if (!Number.isFinite(err.waitMs) || err.waitMs <= 0) throw new RoundStop('error');
          if (Date.now() + err.waitMs >= state.deadline) {
            v.stopped = 'deadline'; throw new RoundStop('deadline');
          }
          await sleep(err.waitMs);
          attempt -= 1;
          continue;
        }
        if (rateLimited(err)) {
          v.stopped = 'rate-limited';
          throw new RoundStop('rate-limited');
        }
        failure = err instanceof RoundStop ? err.reason : 'error';
        detail = err instanceof RoundStop ? err.detail : safeHistoryErrorDetail(err);
      }
    }
    throw new RoundStop(failure, detail);
  };
}
