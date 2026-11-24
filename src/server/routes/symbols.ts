import type { Symbol as RuleSymbol } from 'gate-api';
import type { FastifyInstance } from 'fastify';
import { isFundingOpenCoin, isSupportedCoin } from '../../core/coins';
import { CoreError } from '../../core/errors';
import { nativeFundingId, reviewedContractEvidence } from '../../core/funding/contract-evidence';
import { isQuoteTwin, parseSymbol } from '../../core/numbers';
import { readCrossEx, type AppDeps } from '../app';
import { TTL } from '../cache';
import { positionLimitFor } from './leverage';

interface SymbolInfo {
  symbol: string;
  exchange: string;
  base: string;
  quote: string;
  tickSize: string;
  lotSize: string;
  minSize: string;
  /** Live-API truth: Gate returns null on symbols without the limit (the SDK's
   * `string` typing lies) — null means "no limit" everywhere downstream. */
  minNotional: string | null;
  maxMarketSize: string | null;
  maxLimitSize: string | null;
  contractSize: string | null;
  state: string;
}

interface SymbolsQuery {
  q?: string;
  base?: string;
  exchange?: string;
  multiOnly?: string;
  fresh?: string;
}

function toInfo(rule: RuleSymbol): SymbolInfo {
  const { exchange, base, quote } = parseSymbol(rule.symbol);
  return {
    symbol: rule.symbol,
    exchange,
    base,
    quote,
    tickSize: rule.tickSize,
    lotSize: rule.lotSize,
    minSize: rule.minSize,
    minNotional: rule.minNotional,
    maxMarketSize: rule.maxMarketSize,
    maxLimitSize: rule.maxLimitSize,
    contractSize: rule.contractSize,
    state: rule.state,
  };
}

/** A USDC twin with a reviewed funding product proof (Binance's, 2026-11-19): the funding page lists and trades it. */
function isReviewedFundingTwin(s: SymbolInfo): boolean {
  const contractId = nativeFundingId(s.exchange, s.base, s.quote);
  return contractId !== null && reviewedContractEvidence(s.exchange, contractId, s.base, '').underlying !== null;
}

/** Cached full rule list mapped to SymbolInfo, filtered to live FUTURE perps
 * (minus the excluded USDC twins `keepTwin` does not take back) on the bases `acceptsBase` allows. */
export async function livePerps(
  deps: AppDeps,
  fresh: boolean,
  acceptsBase: (base: string) => boolean = isSupportedCoin,
  keepTwin: (s: SymbolInfo) => boolean = () => false,
): Promise<{ list: SymbolInfo[]; stale: boolean }> {
  const { value, stale } = await deps.cache.get(
    'rules:all',
    TTL.static,
    () => readCrossEx(deps, async (c) => (await c.listCrossexRuleSymbols()).body),
    { fresh },
  );
  const list = value
    .filter((r) => r.businessType === 'FUTURE' && r.state === 'live' && Number(r.delistTime ?? '0') === 0)
    .map(toInfo)
    .filter((s) => !isQuoteTwin(s.exchange, s.quote) || keepTwin(s))
    .filter((s) => acceptsBase(s.base));
  return { list, stale };
}

export function symbolsRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/symbols', async (req, reply) => {
      const q = req.query as SymbolsQuery;
      const fresh = q.fresh === '1';
      // The listing stays on SUPPORTED_COINS on purpose: only /symbols/:symbol
      // serves the funding assets, and only for the funding form's defaults.
      const { list, stale } = await livePerps(deps, fresh);

      // Venue counts come from the FULL live list so ?q= etc. don't skew multiOnly.
      const venuesByBase = new Map<string, Set<string>>();
      for (const s of list) {
        const set = venuesByBase.get(s.base) ?? new Set<string>();
        set.add(s.exchange);
        venuesByBase.set(s.base, set);
      }

      let out = list;
      if (q.q) {
        const needle = q.q.toUpperCase();
        out = out.filter((s) => s.base.includes(needle) || s.symbol.includes(needle));
      }
      if (q.base) {
        const base = q.base.toUpperCase();
        out = out.filter((s) => s.base === base);
      }
      if (q.exchange) {
        const exchange = q.exchange.toUpperCase();
        out = out.filter((s) => s.exchange === exchange);
      }
      if (q.multiOnly === '1') {
        out = out.filter((s) => (venuesByBase.get(s.base)?.size ?? 0) >= 2);
      }
      return reply.ok(out, { stale });
    });

    app.get('/symbols/:symbol', async (req, reply) => {
      const symbol = (req.params as { symbol: string }).symbol.toUpperCase();
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      // Funding opens trade FUNDING_ASSETS too, and their form reads each leg's max leverage here,
      // including on the Binance USDC perps the funding page lists (never in the /symbols pickers).
      const { list, stale } = await livePerps(deps, fresh, isFundingOpenCoin, isReviewedFundingTwin);
      const info = list.find((s) => s.symbol === symbol);
      if (!info) throw new CoreError(`${symbol} is not on CrossEx`, 'symbol-invalid');
      const limit = await positionLimitFor(deps, symbol, fresh).catch((err: unknown) => {
        if (err instanceof CoreError && err.category === 'leverage') return null;
        throw err;
      });
      return reply.ok({ ...info, leverageMax: limit?.leverage ?? 0, positionMaxUsd: limit?.maxUsd ?? 0 }, { stale });
    });
  };
}
