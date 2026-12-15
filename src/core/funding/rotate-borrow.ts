import { ZERO, add, cmp, decimal, exact, mul, sign, sub, type Exact } from './exact';
import type {
  RotateBorrowBucketDetail,
  RotateBorrowBucketInput,
  RotateBorrowLegInput,
  RotateBorrowResult,
  RotateBorrowScenario,
} from './rotate-types';

const HYPERLIQUID_FREE_BORROW_USDC = 10_000;
const HL_FREE_EXACT = exact(String(HYPERLIQUID_FREE_BORROW_USDC))!;
const THIN_EQUITY_THRESHOLD = exact('500')!;
const HIGH_RATE_THRESHOLD = exact('0.10')!;
const HUNDRED = exact('100')!;

function chargedBorrow(venue: string, coin: string, borrow: Exact): Exact {
  if (venue === 'HYPERLIQUID' && coin === 'USDC') {
    const excess = sub(borrow, HL_FREE_EXACT);
    return sign(excess) > 0 ? excess : ZERO;
  }
  return borrow;
}

function maxExact(a: Exact, b: Exact): Exact {
  return cmp(a, b) >= 0 ? a : b;
}

interface ParsedBucket {
  venue: string;
  coin: string;
  equity: Exact;
  borrow: Exact;
  ratePerYear: Exact;
}

function resolveBucket(
  buckets: Map<string, ParsedBucket>,
  venueRaw: string,
  quoteRaw: string,
): ParsedBucket | null {
  const venue = venueRaw.toUpperCase();
  const quote = quoteRaw.toUpperCase();
  const direct = buckets.get(`${venue}|${quote}`);
  if (direct) return direct;
  if (quote === 'USDT') return buckets.get('CROSSEX|USDT') ?? null;
  return null;
}

function simulateScenario(
  changes: Map<string, { bucket: ParsedBucket; change: Exact }>,
): RotateBorrowScenario {
  let debtDelta = ZERO;
  let annualDelta = ZERO;
  const details: RotateBorrowBucketDetail[] = [];

  for (const { bucket, change } of changes.values()) {
    const negEq = sub(ZERO, bucket.equity);
    const afterNegEq = sub(negEq, change);
    const rawDelta = sub(maxExact(ZERO, afterNegEq), maxExact(ZERO, negEq));
    const minDelta = sub(ZERO, bucket.borrow);
    const delta = maxExact(minDelta, rawDelta);
    const borrowAfter = add(bucket.borrow, delta);

    const chargedBefore = chargedBorrow(bucket.venue, bucket.coin, bucket.borrow);
    const chargedAfter = chargedBorrow(bucket.venue, bucket.coin, borrowAfter);
    const annual = mul(sub(chargedAfter, chargedBefore), bucket.ratePerYear);

    debtDelta = add(debtDelta, delta);
    annualDelta = add(annualDelta, annual);
    details.push({
      venue: bucket.venue,
      coin: bucket.coin,
      equityBeforeUsd: decimal(bucket.equity, 2),
      borrowBeforeUsd: decimal(bucket.borrow, 2),
      borrowAfterUsd: decimal(borrowAfter, 2),
      debtDeltaUsd: decimal(delta, 4),
      annualInterestDeltaUsd: decimal(annual, 4),
      rateAprPct: decimal(mul(bucket.ratePerYear, HUNDRED), 2),
    });
  }

  return {
    debtDeltaUsd: decimal(debtDelta, 4),
    annualInterestDeltaUsd: decimal(annualDelta, 4),
    buckets: details,
  };
}

/**
 * Simulates borrow bucket changes for a single-leg rotation:
 * - flat: only transition fees hit the old & new changed leg buckets.
 * - down10 / up10: transition fees plus ±10% mark move PnL on the post-rotation pair (retained + new).
 */
export function simulateRotationBorrow(input: {
  buckets: RotateBorrowBucketInput[] | null;
  oldLeg: RotateBorrowLegInput;
  newLeg: RotateBorrowLegInput;
  retainedLeg: RotateBorrowLegInput;
}): RotateBorrowResult {
  if (!input.buckets) {
    return { status: 'unknown', reason: 'borrow buckets unavailable' };
  }

  const parsedMap = new Map<string, ParsedBucket>();
  const highBorrowThinBuckets: Array<{ venue: string; coin: string; equityUsd: string; borrowUsd: string; rateAprPct: string }> = [];

  for (const b of input.buckets) {
    const venue = b.venue.toUpperCase();
    const coin = b.coin.toUpperCase();
    const equity = exact(b.equity);
    const borrow = exact(b.borrow);
    const ratePerYear = b.ratePerYear === null ? null : exact(b.ratePerYear);
    if (!equity || !borrow || !ratePerYear) {
      return { status: 'unknown', reason: `incomplete borrow bucket ${venue}/${coin}` };
    }
    const item: ParsedBucket = { venue, coin, equity, borrow, ratePerYear };
    parsedMap.set(`${venue}|${coin}`, item);
    if (cmp(ratePerYear, HIGH_RATE_THRESHOLD) >= 0 && cmp(equity, THIN_EQUITY_THRESHOLD) < 0) {
      highBorrowThinBuckets.push({
        venue,
        coin,
        equityUsd: decimal(equity, 2),
        borrowUsd: decimal(borrow, 2),
        rateAprPct: decimal(mul(ratePerYear, HUNDRED), 2),
      });
    }
  }

  const oldBucket = resolveBucket(parsedMap, input.oldLeg.venue, input.oldLeg.quote);
  const newBucket = resolveBucket(parsedMap, input.newLeg.venue, input.newLeg.quote);
  const retBucket = resolveBucket(parsedMap, input.retainedLeg.venue, input.retainedLeg.quote);
  if (!oldBucket || !newBucket || !retBucket) {
    const missing = !oldBucket
      ? `${input.oldLeg.venue}/${input.oldLeg.quote}`
      : !newBucket
        ? `${input.newLeg.venue}/${input.newLeg.quote}`
        : `${input.retainedLeg.venue}/${input.retainedLeg.quote}`;
    return { status: 'unknown', reason: `missing borrow bucket for ${missing}` };
  }

  const oldFee = exact(input.oldLeg.feeUsd);
  const newFee = exact(input.newLeg.feeUsd);
  const newNotional = exact(input.newLeg.notionalUsd);
  const retNotional = exact(input.retainedLeg.notionalUsd);
  if (!oldFee || !newFee || !newNotional || !retNotional) {
    return { status: 'unknown', reason: 'invalid rotation leg fee or notional for borrow simulation' };
  }

  const buildChanges = (moveStr: string | null) => {
    const changes = new Map<string, { bucket: ParsedBucket; change: Exact }>();
    const addChange = (bucket: ParsedBucket, delta: Exact) => {
      const k = `${bucket.venue}|${bucket.coin}`;
      const prev = changes.get(k);
      changes.set(k, { bucket, change: prev ? add(prev.change, delta) : delta });
    };
    addChange(oldBucket, sub(ZERO, oldFee));
    addChange(newBucket, sub(ZERO, newFee));
    if (moveStr !== null) {
      const move = exact(moveStr)!;
      const newSigned = input.newLeg.side === 'short' ? sub(ZERO, mul(newNotional, move)) : mul(newNotional, move);
      const retSigned = input.retainedLeg.side === 'short' ? sub(ZERO, mul(retNotional, move)) : mul(retNotional, move);
      addChange(newBucket, newSigned);
      addChange(retBucket, retSigned);
    }
    return changes;
  };

  const flat = simulateScenario(buildChanges(null));
  const down10 = simulateScenario(buildChanges('-0.1'));
  const up10 = simulateScenario(buildChanges('0.1'));

  const usdtSum = (s: RotateBorrowScenario): Exact =>
    s.buckets.filter((b) => b.coin === 'USDT').reduce((acc, b) => add(acc, exact(b.debtDeltaUsd)!), ZERO);

  const usdtFlat = usdtSum(flat);
  const usdtWorst = maxExact(usdtFlat, maxExact(usdtSum(down10), usdtSum(up10)));

  return {
    status: 'known',
    flat,
    down10,
    up10,
    highBorrowThinBuckets,
    expandsUsdtDebt: sign(usdtWorst) > 0,
    usdtDebtDeltaFlatUsd: decimal(usdtFlat, 4),
    usdtDebtDeltaWorstStressUsd: decimal(usdtWorst, 4),
  };
}
