/**
 * The opportunity order draft (ticket 13): what the user types, kept as typed.
 * A fresh draft is previewable as it stands: the short leg rests as maker and
 * the scenario holds 30 days here, at $10k capital per leg like the
 * Opportunities page. The preview sizes the capital at the short leg's mid and
 * levers each leg at its max, both as last read. A value out of range is an
 * error, never clamped.
 */
import type { HistoryDays } from '../../../../src/core/funding/history';
import { normalizeEntryFloorBp } from '../../../../src/core/funding/entry-floor';
import type { Side } from '../../../../src/core/funding/scenario';
import { TIMEOUT_DEFAULT_S, TIMEOUT_MAX_S, TIMEOUT_MIN_S } from '../../../../src/server/funding/timeouts';
import type { FundingPreviewRequest } from '../../api/fundingIntents';
import type { BoardRow } from '../../api/fundingOpportunities';
import { sigFigsDirectional, stripZeros } from '../../lib/ticks';

export interface OrderDraft {
  /** USDT notional per leg. */
  capitalUsd: string;
  makerLeg: Side;
  /** Blank: rest at the maker leg's own-side best, read and bound by the preview. */
  makerPrice: string;
  timeoutSec: string;
  entryFloorBp: string;
  holdDays: string;
}

/** The capital per leg a fresh draft is sized at — the Opportunities page's default. */
export const DEFAULT_NOTIONAL_USD = 10_000;

export const DEFAULT_DRAFT: OrderDraft = {
  capitalUsd: String(DEFAULT_NOTIONAL_USD), makerLeg: 'short', makerPrice: '', entryFloorBp: '', timeoutSec: String(TIMEOUT_DEFAULT_S), holdDays: '30',
};

/** The live reads a draft is sized and levered from: the short leg's mid and each leg's max leverage. */
export interface DraftMarket { mid: number | undefined; leverage: Record<Side, string | null> }

/** A draft field, or `leverage` when a leg has no usable leverage cap. */
export type DraftErrors = Partial<Record<keyof OrderDraft | 'leverage', string>>;

/**
 * `notionalUsd` worth of the underlying at `price`, floored to four significant
 * figures so the default never sizes above the notional; null when unpriceable.
 */
export function quantityFor(notionalUsd: number, price: number | undefined): string | null {
  if (!price || !Number.isFinite(price) || price <= 0) return null;
  const q = notionalUsd / price;
  const places = Math.min(12, Math.max(0, 4 - Math.ceil(Math.log10(q))));
  const text = stripZeros(sigFigsDirectional(q, 4, 'down').toFixed(places));
  return positive(text) ? text : null;
}

/** A symbol's max leverage as the whole number the leverage field takes; null when unknown. */
export function leverageFor(max: number | undefined): string | null {
  const whole = max === undefined ? NaN : Math.floor(max);
  return LEVERAGE.test(String(whole)) ? String(whole) : null;
}

const DECIMAL = /^\d+(\.\d{1,12})?$/;
const positive = (v: string) => DECIMAL.test(v) && /[1-9]/.test(v);
const LEVERAGE = /^[1-9]\d{0,2}$/;
const quantityOf = (d: OrderDraft, m: DraftMarket) => quantityFor(Number(d.capitalUsd), m.mid);
export const TIMEOUT_RANGE = { min: TIMEOUT_MIN_S, max: TIMEOUT_MAX_S, default: TIMEOUT_DEFAULT_S };

/** Why the draft cannot be previewed yet, per field; empty when it can. */
export function draftErrors(d: OrderDraft, m: DraftMarket): DraftErrors {
  const out: DraftErrors = {};
  if (!positive(d.capitalUsd)) out.capitalUsd = 'a positive decimal, at most 12 decimals';
  else if (!m.mid) out.capitalUsd = 'no short-leg price read';
  else if (quantityOf(d, m) === null) out.capitalUsd = 'too small to size at the short mid';
  const noCap = (['short', 'long'] as const).filter((side) => !m.leverage[side]);
  if (noCap.length) out.leverage = `CrossEx sent no leverage cap for the ${noCap.join(' and ')} leg`;
  if (d.makerPrice !== '' && !positive(d.makerPrice)) out.makerPrice = 'blank, or a positive decimal';
  if (d.entryFloorBp !== '' && normalizeEntryFloorBp(d.entryFloorBp) === null) out.entryFloorBp = 'blank, or a signed decimal of at most 18 decimals';
  const t = /^\d+$/.test(d.timeoutSec) ? Number(d.timeoutSec) : NaN;
  if (!(t >= TIMEOUT_RANGE.min && t <= TIMEOUT_RANGE.max)) out.timeoutSec = `whole seconds from ${TIMEOUT_RANGE.min} to ${TIMEOUT_RANGE.max}`;
  if (!positive(d.holdDays)) out.holdDays = 'a positive number of days (scenario only)';
  return out;
}

/** The exact request for this candidate; call only on a draft without errors. */
export function previewRequest(row: BoardRow, days: HistoryDays, snapshotId: string, d: OrderDraft, m: DraftMarket): FundingPreviewRequest {
  return {
    underlying: row.underlying,
    short: { venue: row.short.venue, contractId: row.short.contractId, symbol: row.short.symbol! },
    long: { venue: row.long.venue, contractId: row.long.contractId, symbol: row.long.symbol! },
    snapshotId,
    windowDays: days,
    quantity: quantityOf(d, m)!,
    makerLeg: d.makerLeg,
    leverage: { short: m.leverage.short!, long: m.leverage.long! },
    makerPrice: d.makerPrice === '' ? null : d.makerPrice,
    timeoutSec: Number(d.timeoutSec),
    ...(d.entryFloorBp === '' ? {} : { entryFloorBp: normalizeEntryFloorBp(d.entryFloorBp)! }),
    holdDays: d.holdDays,
  };
}
