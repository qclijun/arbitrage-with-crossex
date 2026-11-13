/**
 * Displayed order terms and estimates (ticket 12): common-currency amounts
 * to 2 decimals, payback to 1. Estimates may move on fresh evidence; order
 * parameters, fee rates, FX status and execution warnings must stay equal.
 */
import { decimal, exact, mul, sign, sub } from '../../core/funding/exact';
import { divideRounded } from '../../core/funding/history';
import type { Amount, BorrowEvidence, FeeEvidence, FundingScenario, Payback, Side } from '../../core/funding/scenario';
import { entrySpreadBp } from '../../engine/entry-spread';
import { entryMedianOf } from './book-samples/median';
import { defaultEntryFloorBp } from './entry-floor';
import { sameLeverage } from '../../engine/leverage';
import type { FundingEvidence } from './evidence';
import { candidateIdOf, type PreviewContent, type PreviewRequest } from './request';
import { SIDE, type Sizing } from './sizing';

/** Risks every confirmation acknowledges, whatever the numbers. */
export const ACKNOWLEDGED = [
  'maker-expiry-converts-remainder-to-taker',
  'taker-ioc-has-no-price-or-cost-cap',
  'one-leg-exposure-until-hedged',
  'trading-permission-inferred-from-signed-reads',
  'risk-exempts-only-reconciled-floating-quantity',
];

function shown(amount: Amount | undefined, places: number): string | null {
  if (!amount || amount.status !== 'known') return null;
  const e = exact(amount.value)!;
  return divideRounded(e.n * 10n ** BigInt(places), e.d, places);
}

/** Initial margin at the leg's leverage, in the common currency, as the margin gate counts it. */
function margin(notional: Amount | undefined, leverage: string): string | null {
  const lev = exact(leverage);
  if (!notional || notional.status !== 'known' || !lev || lev.n <= 0n) return null;
  const e = exact(notional.value)!;
  return divideRounded(e.n * lev.d * 100n, e.d * lev.n, 2);
}

const payback = (p: Payback | undefined): string =>
  !p ? 'unknown' : p.kind === 'days' ? shown({ status: 'known', value: p.days }, 1)! : p.kind;

/** The leg's leverage as read this round; null when unread. */
export function currentLeverage(ev: FundingEvidence, symbol: string): string | null {
  const v = ev.leverage?.[symbol];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
}

function warnings(req: PreviewRequest, ev: FundingEvidence, scenario: FundingScenario | null): string[] {
  const out = [...ACKNOWLEDGED];
  for (const side of ['short', 'long'] as const) {
    const now = currentLeverage(ev, req[side].symbol);
    const target = req.leverage[side];
    if (now !== null && !sameLeverage(now, target)) out.push(`leverage-change:${req[side].symbol}:${now}->${target}`);
  }
  // Keep trading-cost warnings bound even if borrow pricing changes or is absent.
  const gross = scenario?.grossDaily;
  const oneTime = scenario?.normal.oneTime;
  const beforeBorrowHold = gross?.status === 'known' && oneTime?.status === 'known'
    ? shown({ status: 'known', value: decimal(sub(mul(exact(gross.value)!, exact(req.holdDays)!), exact(oneTime.value)!)) }, 2) : null;
  const nonPositive = (values: (string | null)[]) => values.some((v) => v !== null && sign(exact(v)!) <= 0);
  if (nonPositive([shown(gross, 2), beforeBorrowHold])) out.push('scenario-not-positive');
  else if (nonPositive([shown(scenario?.daily, 2), shown(scenario?.normal.holdResult, 2)])) out.push('scenario-borrow-not-positive');
  return out;
}

export interface ContentInput {
  req: PreviewRequest;
  ev: FundingEvidence;
  sizing: Sizing;
  price: string | null;
  currency: string;
  borrow: BorrowEvidence;
  scenario: FundingScenario | null;
}

export function contentOf({ req, ev, sizing, price, currency, borrow, scenario }: ContentInput): PreviewContent {
  const leg = (side: Side) => ({ ...req[side], side: SIDE[side], role: side === req.makerLeg ? 'maker' as const : 'hedge' as const,
    leverage: req.leverage[side], margin: margin(scenario?.legs[side].notional, req.leverage[side]) });
  const fee = (f: FeeEvidence) => (f.status === 'known' ? { maker: f.maker, taker: f.taker } : null);
  const daily = shown(scenario?.daily, 2);
  const normalHold = shown(scenario?.normal.holdResult, 2);
  const hedge = req.makerLeg === 'short' ? 'long' : 'short';
  const hedgePrice = scenario?.normal.lines.find((line) => line.item === 'book' && line.phase === 'open' && line.leg === hedge)?.price;
  const spread = entrySpreadBp(SIDE[req.makerLeg], price, hedgePrice);
  const entryMedian = entryMedianOf(ev.spreadHistory, SIDE[req.makerLeg], sizing.qty);
  return {
    entrySpreadBp: spread, entryMedian,
    entryFloorBp: req.entryFloorBp ?? defaultEntryFloorBp(spread, entryMedian.status === 'known' ? entryMedian.medianBp : null),
    candidateId: candidateIdOf(req), underlying: req.underlying, snapshotId: req.snapshotId,
    cutoff: ev.history.admitted ? ev.history.result.cutoff : null, windowDays: req.windowDays,
    legs: { short: leg('short'), long: leg('long') },
    quantityInput: req.quantity, quantity: sizing.qty, rounding: sizing.rounding, makerPrice: price,
    makerPricing: req.makerPrice === null ? 'best' : 'fixed',
    timeoutSec: req.timeoutSec, onExpiry: 'convert-to-taker', holdDays: req.holdDays, currency,
    fees: { short: fee(ev.costs.short.fees), long: fee(ev.costs.long.fees) },
    fx: ev.fx === null ? 'unknown' : ev.fx.length ? `parity:${[...new Set(ev.fx.flatMap((r) => [r.from, r.to]))].sort().join('=')}` : 'none',
    borrow: borrow.status === 'known' ? `known:${borrow.currency}` : borrow.status,
    amounts: {
      normalOneTime: shown(scenario?.normal.oneTime, 2),
      conversionOneTime: shown(scenario?.conversion.oneTime, 2),
      daily,
      normalHold,
      conversionHold: shown(scenario?.conversion.holdResult, 2),
    },
    payback: { normal: payback(scenario?.normal.payback), conversion: payback(scenario?.conversion.payback) },
    warnings: [...warnings(req, ev, scenario), ...(borrow.status === 'unknown' ? ['borrow-cost-unknown'] : [])],
  };
}
