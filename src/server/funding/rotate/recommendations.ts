import type { CrossexAccount, Symbol as RuleSymbol } from 'gate-api';
import { FUNDING_ASSETS } from '../../../core/coins';
import { feeEvidence } from '../../../core/funding/cost-evidence';
import { type HistoryLegKey } from '../../../core/funding/history-cache';
import { readyListings, type FundingMarketView } from '../../../core/funding/market';
import { filterAndRankRotationCandidates } from '../../../core/funding/rotate-ranking';
import type { RotateBorrowBucketInput } from '../../../core/funding/rotate-types';
import { underlyingOf } from '../../../core/funding/spreads';
import type { FeeEvidence, Side } from '../../../core/funding/scenario';
import { parseSymbol } from '../../../core/numbers';
import { type RateLike } from '../../../core/rebalance/plan';
import { toBorrowInputs } from './evidence';
import { isVenueDisabled } from '../../../core/venues';
import { fx, fxMin, fxStr } from '../../../engine/fx';
import { getPositionLimits } from '../../../core/orders';
import { readCrossEx, type AppDeps } from '../../app';
import { TTL } from '../../cache';
import { signedPositions } from '../../livePositions';
import type { VenueFeeRow } from '../../../core/estimate/fees';
import { readContractBookStats24h } from '../book-samples/exit-median';
import type { BookSampleStore } from '../book-samples/store';
import type { BoardHistory } from '../board';
import { toRuleInput, type RotateLedgerView } from './judge-helpers';
import { evaluateRotateCandidate, pairApr } from './recommend-candidate';
import type { RotateRecommendationRow, RotateRecommendationsResponse } from './request';

export type { RotateRecommendationRow, RotateRecommendationsResponse };

/**
 * Generates zero-live-book single-leg rotation recommendations from in-memory market,
 * history cache, `book-samples.sqlite`, and TTL-cached account/positions/rules/fees/rates.
 */
export async function buildRotateRecommendations(input: {
  deps: AppDeps;
  fromSliceId: string;
  ledger: RotateLedgerView;
  history: BoardHistory;
  market: FundingMarketView;
  legOf: (symbol: string) => HistoryLegKey | null;
  bookSamples?: Pick<BookSampleStore, 'read'>;
  now: number;
}): Promise<RotateRecommendationsResponse> {
  const { deps, fromSliceId, ledger, history, market, legOf, bookSamples, now } = input;
  const slice = ledger.allSlices().find((s) => s.id === fromSliceId);
  if (!slice || slice.kind !== 'funding-two-leg' || slice.legs.length !== 2) {
    throw new Error(`unknown or unsupported slice ${fromSliceId}`);
  }
  const shortLeg = slice.legs.find((l) => l.side === 'short')!;
  const longLeg = slice.legs.find((l) => l.side === 'long')!;
  const room = ledger.reducible(slice.id);
  const shortReducible = room[shortLeg.leg]?.reducible ?? '0';
  const longReducible = room[longLeg.leg]?.reducible ?? '0';
  const maxRotatableQty = fxStr(fxMin(fx(shortReducible), fx(longReducible)));

  const shortContract = shortLeg.contract.toUpperCase();
  const longContract = longLeg.contract.toUpperCase();
  const shortParsed = parseSymbol(shortContract);
  const underlying = underlyingOf(shortParsed.base).underlying;

  // Read strictly from TTL cache (NEVER `fresh: true`) and never hit live order books.
  const reads = deps.funding?.reads;
  const tryCache = <T>(key: string, ttl: number, fn: () => Promise<T>) =>
    deps.cache.get(key, ttl, fn).catch(() => null);

  const listings = readyListings(market.contracts).filter((l) => {
    if (!l.symbol) return false;
    if (isVenueDisabled(l.venue)) return false;
    const u = l.underlying?.id?.toUpperCase() ?? underlyingOf(parseSymbol(l.symbol).base).underlying;
    return u === underlying && FUNDING_ASSETS.includes(u) && underlyingOf(parseSymbol(l.symbol).base).multiplier === 1;
  });

  const candidateSymbols = [...new Set(listings.map((l) => l.symbol!.toUpperCase()))];
  const ruleSymbols = [...new Set([shortContract, longContract, ...candidateSymbols])];
  const cachedAllRules = deps.cache.peek<RuleSymbol[]>('rules:all');

  const [accRes, posRes, rateRes, ruleRes, feeRes] = await Promise.all([
    tryCache('account', TTL.live, () =>
      reads ? reads.account() : readCrossEx(deps, async (c) => (await c.getCrossexAccount()).body),
    ),
    tryCache('positions', TTL.live, () =>
      reads ? reads.positions() : readCrossEx(deps, async (c) => (await c.listCrossexPositions()).body),
    ),
    tryCache('interest:rate', TTL.static, () =>
      reads?.interestRates ? reads.interestRates() : readCrossEx(deps, async (c) => (await c.getCrossexInterestRate()).body),
    ),
    cachedAllRules
      ? Promise.resolve({ value: cachedAllRules.value, stale: cachedAllRules.stale })
      : tryCache(`rotate:rules:${underlying}:${ruleSymbols.join(',')}`, TTL.static, () =>
          reads ? reads.rules(ruleSymbols) : readCrossEx(deps, async (c) => (await c.listCrossexRuleSymbols()).body),
        ),
    tryCache('fees', TTL.static, () =>
      reads ? reads.fees() : readCrossEx(deps, async (c) => (await c.getCrossexFee()).body as VenueFeeRow[]),
    ),
  ]);

  const stale = Boolean(accRes?.stale || posRes?.stale || rateRes?.stale || ruleRes?.stale || feeRes?.stale);
  const account = (accRes?.value ?? null) as CrossexAccount | null;
  const rawPositions = posRes?.value ?? null;
  const rates = (rateRes?.value ?? null) as RateLike[] | null;
  const rules = (ruleRes?.value ?? null) as RuleSymbol[] | null;
  const feesRows = (feeRes?.value ?? null) as VenueFeeRow[] | null;

  let signedPos: Map<string, string> | null = null;
  const posDetails = new Map<string, { qty: string; im: string; value: string; leverage: string } | null>();
  let totalPortfolioNotional = 0;
  const byVenueNotional = new Map<string, number>();

  if (Array.isArray(rawPositions)) {
    try {
      signedPos = signedPositions(rawPositions);
    } catch {
      signedPos = null;
    }
    for (const p of rawPositions as Array<Record<string, unknown>>) {
      const sym = String(p.symbol ?? '').toUpperCase();
      if (!sym) continue;
      const rawQty = String(p.positionQty ?? '0').trim();
      const absQtyStr = rawQty.startsWith('-') ? rawQty.slice(1) : rawQty;
      const qty = Math.abs(Number(rawQty));
      const rawVal = p.positionValue == null ? '0' : String(p.positionValue).trim();
      const absValStr = rawVal.startsWith('-') ? rawVal.slice(1) : rawVal;
      const val = Math.abs(Number(rawVal));
      const imStr = p.initialMargin == null ? '0' : String(p.initialMargin).trim();
      const levStr = p.leverage == null ? '0' : String(p.leverage).trim();
      const im = Number(imStr);
      const lev = Number(levStr);
      if (val > 0) {
        totalPortfolioNotional += val;
        const ex = parseSymbol(sym).exchange;
        byVenueNotional.set(ex, (byVenueNotional.get(ex) ?? 0) + val);
      }
      if (!Number.isFinite(qty) || qty === 0) continue;
      if (posDetails.has(sym)) {
        posDetails.set(sym, null);
      } else if (im > 0 && val > 0 && lev > 0) {
        posDetails.set(sym, { qty: absQtyStr, im: imStr, value: absValStr, leverage: levStr });
      }
    }
  }

  const borrowBuckets: RotateBorrowBucketInput[] | null = account && rates ? toBorrowInputs(account, rates) : null;

  const feeFor = (symbol: string): FeeEvidence => feeEvidence(feesRows, symbol, { source: 'GET /crossex/fee', at: now });

  // Read cached max leverages for candidate symbols (never live per-candidate book reads)
  const levMaxRes = candidateSymbols.length
    ? await tryCache(`rotate:leverageMax:${underlying}:${candidateSymbols.join(',')}`, TTL.static, async () => {
        if (reads) return reads.leverageMax(candidateSymbols);
        const out = new Map<string, number>();
        for (const [sym, lim] of await readCrossEx(deps, (c) => getPositionLimits(c, candidateSymbols))) {
          if (lim) out.set(sym.toUpperCase(), lim.leverage);
        }
        return out;
      })
    : null;
  const levMaxMap = (levMaxRes?.value ?? null) as Map<string, number> | null;

  const rows: RotateRecommendationRow[] = [];

  for (const retainedSide of ['long', 'short'] as const) {
    const changedSide: Side = retainedSide === 'short' ? 'long' : 'short';
    const retSymbol = retainedSide === 'short' ? shortContract : longContract;
    const oldSymbol = changedSide === 'short' ? shortContract : longContract;
    const retParsed = parseSymbol(retSymbol);
    const oldParsed = parseSymbol(oldSymbol);
    const retKey = legOf(retSymbol);
    const oldKey = legOf(oldSymbol);
    const oldPairS = changedSide === 'short' ? oldKey : retKey;
    const oldPairL = changedSide === 'short' ? retKey : oldKey;
    const oldApr = pairApr(history, underlying, oldPairS, oldPairL, now);

    const [oldFees, retFees] = [feeFor(oldSymbol), feeFor(retSymbol)];
    const oldStats24 = readContractBookStats24h(bookSamples, {
      venue: oldParsed.exchange,
      base: underlying,
      quote: oldParsed.quote,
      nowMs: now,
    });
    const oldDetail = posDetails.get(oldSymbol) ?? null;
    const oldRule = toRuleInput(oldSymbol, rules);

    for (const candidate of listings) {
      const row = evaluateRotateCandidate({
        fromSliceId,
        underlying,
        maxRotatableQty,
        retainedSide,
        retSymbol,
        oldSymbol,
        retKey,
        oldKey,
        oldApr,
        oldFees,
        retFees,
        oldRule,
        oldDetail,
        oldStats24,
        candidate,
        rules,
        feeFor,
        account,
        posDetails,
        signedPos,
        levMaxMap,
        borrowBuckets,
        totalPortfolioNotional,
        byVenueNotional,
        history,
        market,
        bookSamples,
        ledger,
        now,
      });
      if (row) rows.push(row);
    }
  }

  return {
    fromSliceId,
    underlying,
    maxRotatableQty,
    sourceSlice: {
      shortContract,
      longContract,
      shortQty: shortLeg.qty,
      longQty: longLeg.qty,
      shortReducible,
      longReducible,
    },
    fullRotateNoticeKey: 'rotate.fullRotateHint',
    rows: filterAndRankRotationCandidates(rows),
    stale,
  };
}
