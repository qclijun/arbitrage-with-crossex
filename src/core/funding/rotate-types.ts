import type { BookEvidence, FeeEvidence } from './scenario';

export type RotateSide = 'short' | 'long';
export type RotateExecution = 'maker' | 'both-taker';
export type RotateLeadLeg = 'old' | 'new';

export type RotateMarginStatus =
  | 'IMPROVING'
  | 'PASS'
  | 'RISK_REDUCTION_ONLY'
  | 'WARN'
  | 'BLOCKED'
  | 'UNKNOWN';

export type RotateCategory =
  | 'IMPROVING'
  | 'PASS'
  | 'RISK_REDUCTION_ONLY'
  | 'WARN'
  | 'HOLD'
  | 'BLOCKED'
  | 'UNKNOWN';

export type RotatePaybackStatus = 'FINITE' | 'IMMEDIATE' | 'NO_CARRY_GAIN' | 'UNKNOWN';

export type RotateRiskTag =
  | 'high-borrow-thin-bucket'
  | 'expands-usdt-debt'
  | 'concentration'
  | 'im-warn-zone'
  | 'retained-venue-disabled'
  | 'exit-live-fallback'
  | 'apr-unknown';

export interface RotateRuleInput {
  symbol: string;
  state?: string | null;
  businessType?: string | null;
  lotSize?: unknown;
  minSize?: unknown;
  minNotional?: unknown;
  tickSize?: unknown;
  maxMarketSize?: unknown;
  maxLimitSize?: unknown;
}

export interface RotateLegSpec {
  contract: string;
  side: 'BUY' | 'SELL';
  lot: string;
  minSize: string;
  minNotional: string;
  tick: string;
  maxMarketSize: string | null;
  maxLimitSize: string | null;
}

export type RotateSizingWarningCode = 'old-slice-remnant-unclosable' | 'retained-slice-remnant-unclosable';

export interface RotateSizingWarning {
  code: RotateSizingWarningCode;
  remainingQty: string;
  minSize: string;
  minNotional: string;
  message: string;
}

export interface RotateSizingBlocker {
  code: string;
  message: string;
}

export interface RotateSizingResult {
  qty: string | null;
  commonStep: string | null;
  rounding: string | null;
  oldSpec: RotateLegSpec | null;
  newSpec: RotateLegSpec | null;
  remnantWarnings: RotateSizingWarning[];
  blockers: RotateSizingBlocker[];
}

export interface RotateBorrowBucketInput {
  venue: string;
  coin: string;
  equity: string;
  borrow: string;
  ratePerYear: string | null;
}

export interface RotateBorrowLegInput {
  venue: string;
  quote: string;
  side: RotateSide;
  feeUsd: string;
  notionalUsd: string;
}

export interface RotateBorrowBucketDetail {
  venue: string;
  coin: string;
  equityBeforeUsd: string;
  borrowBeforeUsd: string;
  borrowAfterUsd: string;
  debtDeltaUsd: string;
  annualInterestDeltaUsd: string;
  rateAprPct: string;
}

export interface RotateBorrowScenario {
  debtDeltaUsd: string;
  annualInterestDeltaUsd: string;
  buckets: RotateBorrowBucketDetail[];
}

export type RotateBorrowResult =
  | {
      status: 'known';
      flat: RotateBorrowScenario;
      down10: RotateBorrowScenario;
      up10: RotateBorrowScenario;
      highBorrowThinBuckets: Array<{ venue: string; coin: string; equityUsd: string; borrowUsd: string; rateAprPct: string }>;
      expandsUsdtDebt: boolean;
      usdtDebtDeltaFlatUsd: string;
      usdtDebtDeltaWorstStressUsd: string;
    }
  | { status: 'unknown'; reason: string };

export interface RotateMarginInput {
  marginBalanceUsd: string | null;
  initialMarginUsd: string | null;
  availableMarginUsd: string | null;
  oldPosition: { qty: string; initialMarginUsd: string } | null;
  existingNewPosition?: { qty: string; positionValueUsd: string; initialMarginUsd: string; leverage: string } | null;
  rotateQty: string | null;
  newNotionalUsd: string | null;
  newLegLeverage: string | null;
  entryReserveUsd: string | null;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg;
  maxClipQty?: string | null;
}

export interface RotateMarginResult {
  status: RotateMarginStatus;
  beforeImUsd: string | null;
  peakImUsd: string | null;
  afterImUsd: string | null;
  releasedImUsd: string | null;
  newLegImUsd: string | null;
  entryReserveUsd: string | null;
  availableBeforeUsd: string | null;
  availableAfterReserveUsd: string | null;
  beforeCoverage: string | null;
  peakCoverage: string | null;
  afterCoverage: string | null;
  buffer105: { before: string | null; peak: string | null; after: string | null };
  buffer115: { before: string | null; peak: string | null; after: string | null };
  reason: string | null;
}

export interface RotatePairAprInput {
  apr30d: string | null;
  apr7d: string | null;
}

export interface RotateEconomicsInput {
  qty: string;
  changedSide: RotateSide;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg;
  makerPrice: string | null;
  oldBook: BookEvidence;
  newBook: BookEvidence;
  retainedBook: BookEvidence;
  oldFees: FeeEvidence;
  newFees: FeeEvidence;
  retainedFees: FeeEvidence;
  oldPairApr: RotatePairAprInput;
  newPairApr: RotatePairAprInput;
  oldExit7dMedBp: string | null;
  newExit7dMedBp: string | null;
  flatAnnualInterestDeltaUsd: string | null;
}

export type RotateEconomicsResult =
  | {
      status: 'known';
      oldExecPrice: string;
      newExecPrice: string;
      retainedMidPrice: string;
      notionalUsd: string;
      oldFeeUsd: string;
      newFeeUsd: string;
      basisCostUsd: string;
      transitionCostUsd: string;
      conversionTransitionCostUsd: string;
      oldExitCostUsd: string;
      newExitCostUsd: string;
      exitCostDiffUsd: string;
      exitSource: '7d-book-samples' | 'live-book-taker-fallback';
      incrementalCostUsd: string;
      aprStatus: 'known' | 'unknown';
      oldConservativeAprPct: string | null;
      newConservativeAprPct: string | null;
      dailyDeltaUsd: string | null;
      paybackStatus: RotatePaybackStatus;
      paybackDays: string | null;
      periods: Record<'7' | '14' | '30', { holdUsd: string; switchUsd: string; deltaUsd: string } | null>;
    }
  | { status: 'unknown'; reason: string };
