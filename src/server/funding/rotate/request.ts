import { createHash } from 'node:crypto';
import { CoreError } from '../../../core/errors';
import { normalizeEntryFloorBp } from '../../../core/funding/entry-floor';
import { exact, sign } from '../../../core/funding/exact';
import type {
  RotateBorrowResult,
  RotateCategory,
  RotateEconomicsResult,
  RotateExecution,
  RotateLeadLeg,
  RotateMarginResult,
  RotateMarginStatus,
  RotatePaybackStatus,
  RotateRiskTag,
  RotateSizingWarning,
} from '../../../core/funding/rotate-types';
import type { Side } from '../../../core/funding/scenario';
import { parseSymbol } from '../../../core/numbers';
import type { EntryMedian } from '../book-samples/median';
import { TIMEOUT_DEFAULT_S, TIMEOUT_MAX_S, TIMEOUT_MIN_S } from '../timeouts';

export interface RotateNewLegRequest {
  venue: string;
  contractId: string | null;
  symbol: string;
}

export interface RotatePreviewRequest {
  fromSliceId: string;
  retainedSide: Side;
  newLeg: RotateNewLegRequest;
  quantity: string;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg | null;
  newLegLeverage: string;
  makerPrice: string | null;
  timeoutSec: number;
  entryFloorBp?: string;
  targetMode?: 'new' | 'add';
  targetSliceId?: string | null;
}

export interface TargetSliceOption {
  sliceId: string;
  shortContract: string;
  longContract: string;
  shortQty: string;
  longQty: string;
  eligible: boolean;
  disabledReason: string | null;
}

export interface RotateRecommendationRow {
  candidateId: string;
  underlying: string;
  retainedSide: Side;
  changedSide: Side;
  retainedLeg: { venue: string; contractId: string | null; symbol: string };
  oldLeg: { venue: string; contractId: string | null; symbol: string };
  newLeg: { venue: string; contractId: string; symbol: string };
  category: RotateCategory;
  marginStatus: RotateMarginStatus;
  recommendedQty: string | null;
  notionalUsd: string | null;
  oldApr30d: string | null;
  oldApr7d: string | null;
  newApr30d: string | null;
  newApr7d: string | null;
  aprNow: string | null;
  transitionCostUsd: string | null;
  exitCostDiffUsd: string | null;
  dailyDeltaUsd: string | null;
  paybackStatus: RotatePaybackStatus;
  paybackDays: string | null;
  afterCoverage: string | null;
  peakCoverage: string | null;
  afterBuffer115Usd: string | null;
  buffer115DeltaUsd: string | null;
  riskTags: RotateRiskTag[];
  missingReason: string | null;
  targetSliceOptions: TargetSliceOption[];
  defaultTargetMode: 'new' | 'add';
  defaultTargetSliceId: string | null;
}

export interface RotateRecommendationsResponse {
  fromSliceId: string;
  underlying: string;
  maxRotatableQty: string;
  sourceSlice: {
    shortContract: string;
    longContract: string;
    shortQty: string;
    longQty: string;
    shortReducible: string;
    longReducible: string;
  };
  fullRotateNoticeKey: 'rotate.fullRotateHint';
  rows: RotateRecommendationRow[];
  stale: boolean;
}

export interface RotateAcceptBody {
  intentId: string;
  previewId: string;
  contentHash: string;
  authorizeConversion: boolean;
  acknowledgeRisks: boolean;
}

export interface RotatePreviewDto {
  previewId: string | null;
  expiresAt: number;
  readAt: number;
  contentHash: string;
  content: RotatePreviewContent;
  blockers: Array<{ code: string; message: string }>;
  executionTime: Record<'old' | 'new', { samples: number; medianMs: number; maxMs: number } | null>;
}

export interface RotateEntrySpreadSnapshotDto {
  observedAt: number;
  quantity: string;
  spreadBp: string | null;
  pauseReason: string | null;
  quoteFailure: unknown;
  floor: string;
  mode: string;
}

export interface RotateOrderDto {
  clientId: string;
  leg: 'A' | 'B';
  kind: 'maker' | 'taker';
  side: 'BUY' | 'SELL';
  qty: string;
  cumQty: string;
  avgFillPrice: string | null;
  state: 'PENDING' | 'OPEN' | 'CLOSED' | 'DEAD';
  closeReason: string | null;
  quarantinedStatus: string | null;
  venueReason: string | null;
}

export interface RotateReceiptDto {
  intentId: string;
  dealId: string;
  fromSliceId: string;
  toSliceId: string;
  toAction: 'open' | 'add';
  acceptedAt: number;
  content: RotatePreviewContent;
  deal: {
    entryFloorBp?: string;
    entrySpread?: RotateEntrySpreadSnapshotDto | null;
    mode: 'OPENING' | 'CONVERTING' | 'STOPPING' | 'HALTED' | 'DONE';
    deadlineAt: number | null;
    targetQty: string;
    aFilled: string;
    bFilled: string;
    aAvgFill: string | null;
    bAvgFill: string | null;
    oldFilled: string;
    newFilled: string;
    migratedQty: string;
    aReserved: string;
    bReserved: string;
    aUnfilled: string;
    filledGap: string;
    unhedged: string;
    haltReason: string | null;
    leverage: unknown;
    report: unknown;
    orders: RotateOrderDto[];
  };
}

export interface RotatePreviewContent {
  fromSliceId: string;
  targetMode: 'new' | 'add';
  targetSliceId: string | null;
  targetSliceOptions: TargetSliceOption[];
  defaultTargetMode: 'new' | 'add';
  defaultTargetSliceId: string | null;
  underlying: string;
  retainedSide: Side;
  changedSide: Side;
  candidateId: string;
  legs: {
    old: { venue: string; contractId: string | null; symbol: string; side: 'BUY' | 'SELL'; role: 'maker' | 'hedge'; reducible: string };
    new: { venue: string; contractId: string | null; symbol: string; side: 'BUY' | 'SELL'; role: 'maker' | 'hedge'; leverage: string; currentLeverage: string | null };
    retained: { venue: string; contractId: string | null; symbol: string; side: Side; reducible: string };
  };
  sourceSliceQty: string;
  maxRotatableQty: string;
  quantityInput: string;
  quantity: string | null;
  commonStep: string | null;
  rounding: string | null;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg;
  makerPricing: 'best' | 'fixed' | 'none';
  makerPrice: string | null;
  timeoutSec: number;
  onExpiry: 'convert-to-taker' | 'immediate-taker';
  entrySpreadBp: string | null;
  entryMedian: EntryMedian;
  entryFloorBp: string | null;
  currency: string;
  fees: Record<'old' | 'new' | 'retained', { maker: string; taker: string } | null>;
  fx: string;
  economics: RotateEconomicsResult;
  borrow: RotateBorrowResult;
  margin: RotateMarginResult;
  remnantWarnings: RotateSizingWarning[];
  riskTags: RotateRiskTag[];
  warnings: string[];
}

const bad = (message: string): never => {
  throw new CoreError(message, 'validation');
};

const text = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > 80) throw new CoreError(`${what} is required`, 'validation');
  return v.trim();
};

const positive = (v: unknown, what: string): string => {
  const value = typeof v === 'string' && /^\d+(\.\d{1,12})?$/.test(v) ? exact(v) : null;
  if (!value || sign(value) <= 0) throw new CoreError(`${what} must be a positive decimal string of at most 12 decimals`, 'validation');
  return v as string;
};

export function rotateCurrencyOf(symbols: readonly string[]): string {
  const quotes = [...new Set(symbols.map((s) => parseSymbol(s.toUpperCase()).quote))];
  return quotes.length === 1 ? quotes[0]! : 'USDT';
}

export function parseRotatePreviewRequest(body: unknown): RotatePreviewRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const fromSliceId = text(b.fromSliceId, 'fromSliceId');
  const retainedSide = b.retainedSide;
  if (retainedSide !== 'short' && retainedSide !== 'long') return bad("retainedSide must be 'short' or 'long'");
  const newRaw = (b.newLeg ?? {}) as Record<string, unknown>;
  const newSymbol = text(newRaw.symbol, 'newLeg.symbol').toUpperCase();
  const parsedVenue = parseSymbol(newSymbol).exchange;
  const venue = typeof newRaw.venue === 'string' && newRaw.venue.trim() ? newRaw.venue.trim().toUpperCase() : parsedVenue;
  if (!venue) return bad('newLeg.venue is required');
  if (venue !== parsedVenue) return bad('newLeg.venue does not match newLeg.symbol');
  const contractId = typeof newRaw.contractId === 'string' && newRaw.contractId.trim() ? newRaw.contractId.trim() : null;

  const execution = b.execution === undefined ? 'maker' : b.execution;
  if (execution !== 'maker' && execution !== 'both-taker') return bad("execution must be 'maker' or 'both-taker'");

  const leadLeg = b.leadLeg === undefined || b.leadLeg === null ? null : b.leadLeg;
  if (leadLeg !== null && leadLeg !== 'old' && leadLeg !== 'new') return bad("leadLeg must be 'old', 'new', or null");

  const newLegLeverage = b.newLegLeverage;
  if (typeof newLegLeverage !== 'string' || !/^[1-9]\d{0,2}$/.test(newLegLeverage)) {
    return bad('newLegLeverage must be a whole number from 1');
  }
  const timeoutSec = b.timeoutSec === undefined ? TIMEOUT_DEFAULT_S : b.timeoutSec;
  if (!Number.isInteger(timeoutSec) || (timeoutSec as number) < TIMEOUT_MIN_S || (timeoutSec as number) > TIMEOUT_MAX_S) {
    return bad(`timeoutSec must be a whole number of seconds from ${TIMEOUT_MIN_S} to ${TIMEOUT_MAX_S}`);
  }
  let entryFloorBp: string | undefined;
  if (b.entryFloorBp !== undefined) {
    const floor = normalizeEntryFloorBp(b.entryFloorBp);
    if (floor === null) return bad('entryFloorBp must be a signed decimal string of at most 18 decimals');
    entryFloorBp = floor;
  }
  const targetMode = b.targetMode === undefined ? undefined : b.targetMode;
  if (targetMode !== undefined && targetMode !== 'new' && targetMode !== 'add') {
    return bad("targetMode must be 'new' or 'add'");
  }
  const targetSliceId = b.targetSliceId === undefined || b.targetSliceId === null
    ? null
    : text(b.targetSliceId, 'targetSliceId');
  if (targetMode === 'add' && !targetSliceId) return bad("targetSliceId is required when targetMode is 'add'");

  return {
    fromSliceId,
    retainedSide,
    newLeg: { venue, contractId, symbol: newSymbol },
    quantity: positive(b.quantity, 'quantity'),
    execution,
    leadLeg,
    newLegLeverage,
    makerPrice: execution === 'both-taker' || b.makerPrice === undefined || b.makerPrice === null
      ? null
      : positive(b.makerPrice, 'makerPrice'),
    timeoutSec: timeoutSec as number,
    ...(entryFloorBp === undefined ? {} : { entryFloorBp }),
    ...(targetMode === undefined ? {} : { targetMode }),
    ...(targetSliceId === null ? {} : { targetSliceId }),
  };
}

export const rotateContentHash = (content: RotatePreviewContent): string =>
  createHash('sha256').update(JSON.stringify(content)).digest('hex');

/** Volatile market estimates are excluded while order terms, fees, target slice, FX, and structural warnings must stay identical. */
function orderTerms(content: RotatePreviewContent) {
  const {
    entrySpreadBp: _spread,
    entryMedian: _median,
    economics: _econ,
    borrow: _borrow,
    margin: _margin,
    targetSliceOptions: _opts,
    defaultTargetMode: _dm,
    defaultTargetSliceId: _ds,
    legs,
    ...rest
  } = content;
  return {
    ...rest,
    makerPrice: content.makerPricing === 'fixed' ? content.makerPrice : null,
    legs: {
      old: legs.old,
      retained: legs.retained,
      new: { ...legs.new, currentLeverage: null },
    },
  };
}

export const sameRotateOrderTerms = (a: RotatePreviewContent, b: RotatePreviewContent): boolean =>
  JSON.stringify(orderTerms(a)) === JSON.stringify(orderTerms(b));
