/**
 * The opportunities page's read model (ticket 18): ticket 10's ranking over
 * the published history and the in-memory market, projected to what the page
 * shows. Pure. Execution limits are listed per row and never touch rank or
 * eligibility; costs are not here (tickets 11/13 wire them through a preview).
 */
import type { FundingContractFailure, FundingMappingRejection } from '../../core/funding/contract-identity';
import { FUNDING_ASSETS } from '../../core/coins';
import { divideRounded, HISTORY_DAYS, parseDecimal, scale, type HistoryDays, type LegHistoryResult, type ReadableDays } from '../../core/funding/history';
import { legKey, type FundingHistoryCache, type HistoryCacheView } from '../../core/funding/history-cache';
import { readyListings, type FundingContractListing, type FundingMarketView, type MarketFeedStatus } from '../../core/funding/market';
import {
  enumerateFundingCandidates,
  rankFundingCandidates,
  type CurrentContrast,
  type FundingCandidate,
  type RankingPage,
  type RankingRow,
  type RankingWindow,
  type UnpairedContract,
} from '../../core/funding/ranking';
import { underlyingOf } from '../../core/funding/spreads';
import { parseSymbol } from '../../core/numbers';
import type { AdmissionState } from '../../engine/admission';
import { legDiagnostics, type LegDiagnostics } from './leg-diagnostics';

export type BoardHistory = Pick<FundingHistoryCache, 'evaluate' | 'snapshot' | 'view'>;

export interface BoardQuery {
  days: HistoryDays;
  compareDays: HistoryDays;
  underlyings?: string[];
  venues?: string[];
  positiveOnly: boolean;
  offset: number;
  limit: number;
  /** The fingerprint of the ranking the caller is paging through. */
  rankingId?: string;
  /** The candidate the caller has selected; returned as `selected` when it is off the page. */
  selectedId?: string;
}

export interface BoardLeg {
  venue: string;
  contractId: string;
  /** The CrossEx symbol trading it; null when unproven. */
  symbol: string | null;
  /** Record coverage, gaps, conflicts and the last rolling re-read for this leg. */
  diagnostics: LegDiagnostics;
}

export interface BoardLegConflict {
  settledAt: number;
  kind: 'regular' | 'special';
  /** The values reads returned for this settlement; they disagree until one wins twice. Rates can tie while intervals differ. */
  values: Array<{ rate: string; intervalHours: number | null }>;
}

export interface BoardLegHistory {
  cadence?: LegHistoryResult['cadence'];
  observed?: LegHistoryResult['observed'];
  coverage: LegHistoryResult['coverage'];
  fresh: boolean;
  total: string | null;
  annualized: string | null;
  source: LegHistoryResult['source'];
  verifiedAt: number | null;
  lastAttempt: LegHistoryResult['lastAttempt'];
  reasons: string[];
  missingEvents: number;
  missingRanges: LegHistoryResult['missingRanges'];
  conflicts: BoardLegConflict[];
  specialEvents: number;
}

export interface BoardWindow {
  /** Returned settlements only. Never used by ranking, filters or admission. */
  observed?: { netTotal: string; netAnnualized: string; fresh: boolean } | null;
  days: ReadableDays;
  eligible: boolean;
  coverage: RankingWindow['coverage'];
  netTotal: string | null;
  netAnnualized: string | null;
  reasons: string[];
  /** The window's own range; null when the cache has nothing to evaluate. */
  start: number | null;
  cutoff: number | null;
  legs: { short: BoardLegHistory; long: BoardLegHistory } | null;
}

export interface BoardRow {
  id: string;
  underlying: string;
  rateEstimate?: FundingCandidate['rateEstimate'];
  short: BoardLeg;
  long: BoardLeg;
  rank: number | null;
  windows: BoardWindow[];
  /** The trailing day on the same legs; shown beside the ranked windows, never scored. */
  recent: BoardWindow;
  current: CurrentContrast | null;
  executionBlockers: string[];
}

export interface FundingBoard extends Omit<RankingPage, 'rows' | 'fingerprint' | 'pinned'> {
  evaluatedAt: number;
  /**
   * The caller's selected pair when it is not among `rows` (re-ranked off the
   * page or filtered out), with current figures; null when it is no longer a
   * candidate. Absent when nothing is selected or it is on this page.
   */
  selected?: BoardRow | null;
  rankingId: string;
  /** The caller's `rankingId` no longer matches: this is page one of the new ranking. */
  rankingChanged: boolean;
  rows: BoardRow[];
  options: { underlyings: string[]; venues: string[] };
  history: HistoryCacheView;
  /** Record-table health across the published snapshot, for the status chips. */
  recordDiagnostics: BoardRecordDiagnostics;
  contracts: { state: FundingMarketView['contracts']['state']; at: number | null; lastAttempt: { at: number; ok: boolean } | null;
    count: number; unpaired: UnpairedContract[]; rejected?: FundingMappingRejection[];
    failures?: Record<string, FundingContractFailure> };
  feeds: MarketFeedStatus[];
  /** The new-open switch (ticket 19); null without an engine. Observation never opens anything. */
  admission: AdmissionState | null;
}

const SIDES = ['short', 'long'] as const;

/** Record health summed over the published snapshot; counts come from the records, not the page. */
export interface BoardRecordDiagnostics { legs: number; gaps: number; retriedGaps: number; conflictingSettlements: number }

function legHistory(leg: LegHistoryResult): BoardLegHistory {
  return {
    coverage: leg.coverage, fresh: leg.fresh, total: leg.total, annualized: leg.annualized, source: leg.source,
    verifiedAt: leg.verifiedAt, lastAttempt: leg.lastAttempt, reasons: leg.reasons, missingEvents: leg.missingEvents.length,
    missingRanges: leg.missingRanges, specialEvents: leg.specialEvents.length,
    conflicts: leg.conflicts.map((conflict) => ({ settledAt: conflict.settledAt, kind: conflict.kind,
      values: conflict.variants.map((variant) => ({ rate: variant.rate, intervalHours: variant.intervalHours })) })),
    observed: leg.observed ?? null, cadence: leg.cadence,
  };
}

function observedWindow(w: RankingWindow): BoardWindow['observed'] {
  const { result } = w;
  const short = result?.short.observed;
  const long = result?.long.observed;
  if (!short || !long) return null;
  const a = parseDecimal(short.total)!;
  const b = parseDecimal(long.total)!;
  const places = Math.max(a.places, b.places);
  const amount = { coefficient: scale(a, places) - scale(b, places), places };
  const aprPlaces = Math.max(places, 18);
  return { netTotal: divideRounded(amount.coefficient, 1n, places),
    netAnnualized: divideRounded(scale(amount, aprPlaces) * 365n, BigInt(w.days), aprPlaces),
    fresh: result!.short.fresh && result!.long.fresh };
}

function boardWindow(w: RankingWindow): BoardWindow {
  const { result } = w;
  return {
    observed: observedWindow(w),
    days: w.days, eligible: w.eligible, coverage: w.coverage, netTotal: w.netTotal, netAnnualized: w.netAnnualized, reasons: w.reasons,
    start: result?.start ?? null, cutoff: result?.cutoff ?? null,
    legs: result ? { short: legHistory(result.short), long: legHistory(result.long) } : null,
  };
}

/** Why this pair could not be opened as shown, whatever its history: unproven symbol, unit or coin. */
function executionBlockers(candidate: FundingCandidate, listings: Map<string, FundingContractListing>): string[] {
  const out: string[] = [];
  if (!FUNDING_ASSETS.includes(candidate.underlying)) out.push('coin-unsupported');
  for (const side of SIDES) {
    const symbol = listings.get(legKey(candidate[side]))?.symbol ?? null;
    if (!symbol) out.push(`${side}:symbol-unmapped`);
    else {
      const { underlying, multiplier } = underlyingOf(parseSymbol(symbol).base);
      if (multiplier !== 1 || underlying !== candidate.underlying) out.push(`${side}:unit-unsupported`);
    }
  }
  return out;
}

export function buildFundingBoard(input: {
  query: BoardQuery;
  history: BoardHistory;
  market: FundingMarketView;
  admission: AdmissionState | null;
  now: number;
}): FundingBoard {
  const { query, history, market, now } = input;
  const snapshot = history.snapshot();
  const recordHealth = new Map<string, LegDiagnostics>([...(snapshot?.legs ?? [])]
    .map(([key, cached]) => [key, legDiagnostics(cached)]));
  const health = (leg: { venue: string; contractId: string }) => recordHealth.get(legKey(leg)) ?? legDiagnostics(undefined);
  const recordDiagnostics: BoardRecordDiagnostics = { legs: 0, gaps: 0, retriedGaps: 0, conflictingSettlements: 0 };
  for (const leg of recordHealth.values()) {
    recordDiagnostics.legs += 1;
    recordDiagnostics.gaps += leg.gaps;
    recordDiagnostics.retriedGaps += leg.retriedGaps;
    recordDiagnostics.conflictingSettlements += leg.conflicts;
  }
  const listings = readyListings(market.contracts);
  const byLeg = new Map(listings.map((l) => [legKey(l), l]));
  const { candidates, unpaired } = enumerateFundingCandidates(listings);
  const rank = (offset: number) => rankFundingCandidates({
    candidates, history, now, days: query.days, compareDays: query.compareDays,
    filter: { underlyings: query.underlyings, venues: query.venues, positiveOnly: query.positiveOnly },
    page: { offset, limit: query.limit }, current: market.current,
    executionBlockers: (c) => executionBlockers(c, byLeg),
    pinned: query.selectedId,
  });
  let page = rank(query.offset);
  const rankingChanged = query.rankingId !== undefined && query.rankingId !== page.fingerprint;
  if (rankingChanged && query.offset !== 0) page = rank(0);
  const { rows, fingerprint, pinned, ...summary } = page;
  const leg = (key: FundingCandidate['short']): BoardLeg =>
    ({ ...key, symbol: byLeg.get(legKey(key))?.symbol ?? null, diagnostics: health(key) });
  const boardRow = (row: RankingRow): BoardRow => ({
    ...(row.candidate.rateEstimate ? { rateEstimate: row.candidate.rateEstimate } : {}),
    id: row.candidate.id, underlying: row.candidate.underlying, short: leg(row.candidate.short), long: leg(row.candidate.long),
    rank: row.rank, windows: row.windows.map(boardWindow), recent: boardWindow(row.recent), current: row.current,
    executionBlockers: row.executionBlockers,
  });
  const contracts = market.contracts;
  return {
    ...summary,
    evaluatedAt: now,
    rankingId: fingerprint,
    rankingChanged,
    rows: rows.map(boardRow),
    ...(pinned !== undefined ? { selected: pinned && boardRow(pinned) } : {}),
    options: {
      underlyings: [...new Set(candidates.map((c) => c.underlying))].sort(),
      venues: [...new Set(candidates.flatMap((c) => [c.short.venue, c.long.venue]))].sort(),
    },
    history: history.view(now),
    recordDiagnostics,
    contracts: {
      state: contracts.state,
      at: contracts.state === 'ready' ? contracts.at : null,
      lastAttempt: contracts.state === 'unwired' ? null : contracts.lastAttempt,
      count: listings.length,
      rejected: contracts.state === 'ready' ? contracts.rejected ?? [] : [],
      ...(contracts.state === 'ready' && contracts.failures ? { failures: contracts.failures } : {}),
      unpaired,
    },
    feeds: market.feeds,
    admission: input.admission,
  };
}

export const isHistoryDays = (n: number): n is HistoryDays => (HISTORY_DAYS as readonly number[]).includes(n);
