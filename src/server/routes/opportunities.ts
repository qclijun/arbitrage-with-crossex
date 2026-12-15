/**
 * GET /api/opportunities — the forward-looking scan: every Boros arb group
 * (same collateral + maturity + underlying) priced at a chosen notional, with
 * the perp legs costed from the live CrossEx symbol universe, the venue fee
 * schedule and the venues' public books.
 *
 * Boros /markets is the only hard dependency. Gate being unconfigured or down
 * degrades to a Boros-only 200 — this is a market view, not an account view, so
 * it must never 503 behind credentials. Every other input (Boros books, perp
 * books, fee rows, risk-limit leverage caps) degrades per item to null, which
 * the math turns into a plain-language reason rather than a missing opportunity.
 */
import type { CrossExApi, Symbol as RuleSymbol } from 'gate-api';
import type { FastifyInstance } from 'fastify';
import { publicCrossEx } from '../../core/clients';
import {
  fetchBorosMarkets,
  fetchBorosOrderBook,
  resolveBorosFetch,
  resolveCollateralPricesUsd,
  type BorosOrderBook,
  type FetchLike,
} from '../../core/boros/client';
import {
  buildOpportunities,
  groupBorosMarkets,
  normalizeUnderlying,
  type BorosEntryMode,
  type EntryMode,
  type ExitMode,
  type OpportunityWarningEvidence,
} from '../../core/boros/opportunities';
import { normalizeVenue } from '../../core/boros/venue';
import { isSupportedCoin } from '../../core/coins';
import { BOOK_VENUES, fetchVenueBookWithDiagnostics, type NormalizedBook, type VenueBookFailure } from '../../core/estimate/books';
import {
  feeRowsForTier,
  feeTierLabel,
  parseFeeTier,
  type CrossexFeeTier,
} from '../../core/estimate/crossexFeeTiers';
import type { VenueFeeRow } from '../../core/estimate/fees';
import { primaryQuote } from '../../core/funding/primary-quote';
import { classifyGateError, CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import { isVenueDisabled } from '../../core/venues';
import { getPositionLimits } from '../../core/orders';
import type { PositionLimit } from '../../core/positionLimit';
import { readCrossEx, type AppDeps } from '../app';
import { TTL } from '../cache';
import { requirePositionLimit } from './leverage';

const DEFAULT_NOTIONAL_USD = 10_000;
const MIN_NOTIONAL_USD = 1_000;
const MAX_NOTIONAL_USD = 100_000_000;
const MIN_CAPITAL_USD = 100;
const MAX_CAPITAL_USD = 100_000_000;

/** Quote ranking for a hedge symbol. Venues list several quotes per base
 * (Hyperliquid is USDC-quoted) and the pick decides which fee row and book
 * apply, so an arbitrary one would make costs flip between refreshes. */
const QUOTE_PREFERENCE = ['USDT', 'USDC', 'USD'];

interface OpportunitiesQuery {
  notionalUsd?: string;
  capitalUsd?: string;
  borosEntry?: string;
  entryMode?: string;
  exitMode?: string;
  feeTier?: string;
  leverageShare?: string;
  fresh?: string;
}

function parseNotionalUsd(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_NOTIONAL_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_NOTIONAL_USD || n > MAX_NOTIONAL_USD) {
    throw new CoreError(
      `invalid notionalUsd (expected ${MIN_NOTIONAL_USD}–${MAX_NOTIONAL_USD})`,
      'validation',
    );
  }
  return n;
}

/** The capital every pair is sized to; absent = size by `notionalUsd`. */
function parseCapitalUsd(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_CAPITAL_USD || n > MAX_CAPITAL_USD) {
    throw new CoreError(
      `invalid capitalUsd (expected ${MIN_CAPITAL_USD}–${MAX_CAPITAL_USD})`,
      'validation',
    );
  }
  return n;
}

/** Share of each venue's max leverage, in (0, 1]; absent = max leverage. */
function parseLeverageShare(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1) {
    throw new CoreError('invalid leverageShare (expected a share in (0, 1])', 'validation');
  }
  return n;
}

function parseMode<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  if (raw === undefined || raw === '') return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new CoreError(`invalid ${name} (expected ${allowed.join(' or ')})`, 'validation');
  }
  return raw as T;
}

/** `VENUE:BASE` → the live FUTURE symbol a perp leg would trade there. */
function resolveHedgeSymbols(rules: RuleSymbol[]): Map<string, string> {
  const best = new Map<string, { symbol: string; rank: number }>();
  for (const rule of rules) {
    if (rule.businessType !== 'FUTURE' || rule.state !== 'live') continue;
    const { exchange, base, quote } = parseSymbol(rule.symbol);
    if (isVenueDisabled(exchange)) continue;
    const quoteRank = QUOTE_PREFERENCE.indexOf(quote);
    const rank = quoteRank === -1 ? QUOTE_PREFERENCE.length : quoteRank;
    const key = `${exchange}:${base}`;
    const prev = best.get(key);
    if (!prev || rank < prev.rank) best.set(key, { symbol: rule.symbol, rank });
  }
  return new Map([...best].map(([key, { symbol }]) => [key, symbol]));
}

/**
 * The CrossEx client for the two PUBLIC rule endpoints. The account's own client
 * when there is one (same data, and its interceptors/rate budget already apply);
 * the unsigned public client when there isn't — `/crossex/rule/symbols` and
 * `/crossex/rule/risk_limits` need no credentials, so the market view serves the
 * real universe and the real leverage caps with or without keys.
 */
export async function withRuleClient<T>(
  deps: Pick<AppDeps, 'getClients' | 'withReadClient'>,
  fn: (client: CrossExApi) => Promise<T>,
): Promise<T> {
  try {
    deps.getClients();
  } catch {
    return fn(publicCrossEx());
  }
  return readCrossEx(deps, fn);
}

/**
 * CrossEx symbol → venue max leverage and largest position, which size each
 * perp leg's initial margin and cap its notional. Cached on the same `risk:<symbol>` keys
 * `/api/leverage` and `/api/symbols` read (so a scan warms the ticket flow), but
 * filled from ONE comma-joined `getPositionLimits` rather than a call per symbol.
 *
 * A failed read or a symbol with no row leaves that symbol absent, which nulls
 * only that pair's capital — the notional-basis numbers still price.
 *
 * Returns a warning when the read failed for EVERY symbol. One shared
 * `getPositionLimits` call backs them all, so a single outage empties the whole
 * map — and with no leverage cap anywhere, no pair can model its capital, no
 * pair prices an APR on capital, and the terminal shows an empty list. Silence
 * there reads as "no opportunities at this notional", sending the reader to
 * re-tune a size that was never the problem.
 */
async function loadPositionLimits(
  deps: AppDeps,
  symbols: string[],
  fresh: boolean,
  out: Map<string, PositionLimit>,
  observe: (result: { observedAt: number; stale: boolean }) => void,
): Promise<string | null> {
  let batch: Promise<Map<string, PositionLimit | null>> | undefined;
  let failure: unknown;
  await Promise.all(
    symbols.map(async (symbol) => {
      try {
        const snapshot = await deps.cache.get(
          `risk:${symbol}`,
          TTL.static,
          async () => {
            batch ??= withRuleClient(deps, (c) => getPositionLimits(c, symbols));
            return requirePositionLimit(await batch, symbol);
          },
          { fresh },
        );
        observe(snapshot);
        out.set(symbol, snapshot.value);
      } catch (err) {
        // Omit the symbol; the math turns that into a reason naming the venue.
        failure ??= err;
      }
    }),
  );
  if (symbols.length === 0 || out.size > 0 || failure === undefined) return null;
  const { category } = classifyGateError(failure);
  return `Couldn't load CrossEx leverage limits (${category}), so no pair can be ranked. This fixes itself on the next refresh.`;
}

export function opportunitiesRoutes(deps: AppDeps) {
  const fetchImpl: FetchLike = resolveBorosFetch(deps.borosFetch);
  // Ops knob: force the Boros taker-fee rate in the cost model. Resolved once
  // here — the opportunity math is a pure module and never reads the environment.
  const envTakerFee = Number(process.env.BOROS_TAKER_FEE_OVERRIDE);
  const takerFeeOverride = Number.isFinite(envTakerFee) ? envTakerFee : undefined;

  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/opportunities', async (req, reply) => {
      const query = req.query as OpportunitiesQuery;
      const notionalUsd = parseNotionalUsd(query.notionalUsd);
      const capitalUsd = parseCapitalUsd(query.capitalUsd);
      const borosEntry = parseMode<BorosEntryMode>(
        query.borosEntry,
        ['mark', 'market'],
        'market',
        'borosEntry',
      );
      const entryMode = parseMode<EntryMode>(
        query.entryMode,
        ['both-market', 'maker-hedge'],
        'both-market',
        'entryMode',
      );
      const exitMode = parseMode<ExitMode>(query.exitMode, ['close', 'roll'], 'close', 'exitMode');
      const feeTier: CrossexFeeTier | undefined = parseFeeTier(query.feeTier);
      const leverageShare = parseLeverageShare(query.leverageShare);
      // fresh=1 also busts the keys shared with /api/strategy, /api/symbols,
      // /api/leverage and /api/fees — deliberate: a manual refresh here means
      // "re-read upstream".
      const fresh = query.fresh === '1';

      const { value: allMarkets, stale, observedAt: marketObservedAt } = await deps.cache.get(
        'boros:markets',
        TTL.boros,
        () => fetchBorosMarkets(fetchImpl),
        { fresh },
      );
      let inputsStale = stale;
      let observedAt = marketObservedAt;
      const freshness = {
        marketData: { observedAt: marketObservedAt as number | null, stale },
        staticData: { observedAt: null as number | null, stale: false },
      };
      const observe = (
        result: { observedAt: number; stale: boolean },
        category: keyof typeof freshness,
      ) => {
        observedAt = Math.min(observedAt, result.observedAt);
        inputsStale ||= result.stale;
        const evidence = freshness[category];
        evidence.observedAt = evidence.observedAt === null
          ? result.observedAt
          : Math.min(evidence.observedAt, result.observedAt);
        evidence.stale ||= result.stale;
      };
      const markets = allMarkets.filter((m) => isSupportedCoin(normalizeUnderlying(m.base)));

      // The CrossEx universe decides which Boros market can carry a perp leg.
      // Losing it (no keys, rate limit, outage) leaves the Boros spreads intact,
      // so it warns instead of failing — and without symbols the fee schedule
      // has nothing to price, so it isn't fetched either.
      // The symbol universe and the risk-limit table are public, so they load
      // with or without credentials — the market view's listings and leverage
      // caps are always the real ones.
      const warnings: string[] = [];
      const warningEvidence: OpportunityWarningEvidence[] = [];
      let symbolsByVenueBase = new Map<string, string>();
      let rulesAvailable = false;
      let feeRows: VenueFeeRow[] | null = null;
      try {
        const snapshot = await deps.cache.get(
          'rules:all',
          TTL.static,
          () => withRuleClient(deps, async (c) => (await c.listCrossexRuleSymbols()).body),
          { fresh },
        );
        observe(snapshot, 'staticData');
        symbolsByVenueBase = resolveHedgeSymbols(snapshot.value);
        rulesAvailable = true;
      } catch (err) {
        const { category } = classifyGateError(err);
        warningEvidence.push({ code: 'symbol-list-unavailable' });
        warnings.push(
          `Couldn't load the CrossEx market list (${category}). Prices use public books until the next refresh.`,
        );
      }
      const crossexVenues: ReadonlySet<string> = rulesAvailable
        ? new Set([...symbolsByVenueBase.keys()].map((key) => key.split(':')[0]))
        : new Set([...BOOK_VENUES].filter((v) => !isVenueDisabled(v)));

      // Fees are the ONE genuinely per-account input (/crossex/fee is auth-only).
      // An explicit tier is a deliberate what-if and always wins; otherwise read
      // the account's schedule and fall back to VIP 0 when there is no account.
      let assumedTier: CrossexFeeTier | undefined;
      if (feeTier !== undefined) {
        feeRows = feeRowsForTier(feeTier, crossexVenues);
        assumedTier = feeTier;
      } else {
        try {
          const snapshot = await deps.cache.get(
            'fees',
            TTL.static,
            () => readCrossEx(deps, async (c) => (await c.getCrossexFee()).body),
            { fresh },
          );
          observe(snapshot, 'staticData');
          feeRows = snapshot.value as VenueFeeRow[];
        } catch {
          feeRows = feeRowsForTier('vip0', crossexVenues);
          assumedTier = 'vip0';
        }
      }
      if (assumedTier !== undefined) {
        warningEvidence.push({ code: 'assumed-fee-schedule' });
        warnings.push(
          `Perp fees assume ${feeTierLabel(assumedTier)}. Add your Gate API key to use your own fee tier.`,
        );
      }

      // Fetch plan straight off the grouping the math will redo — the two can't
      // disagree about membership. Under `mark` no Boros book is consulted at
      // all: the entry rate is each market's markApr.
      const nowSec = Math.floor(Date.now() / 1000);
      const bookMarketIds: number[] = [];
      const perpSymbols = new Set<string>();
      // `VENUE:BASE` keys with no live symbol — when the symbol universe itself
      // is unavailable (unconfigured/down), their PUBLIC books still price the
      // slippage; the core looks them up under this same fallback key.
      const fallbackBooks = new Set<string>();
      const addPerp = (crossexVenue: string, rawBase: string): void => {
        const base = rawBase.toUpperCase();
        const symbol = symbolsByVenueBase.get(`${crossexVenue}:${base}`);
        if (symbol) perpSymbols.add(symbol);
        else if (!rulesAvailable) fallbackBooks.add(`${crossexVenue}:${base}`);
      };
      for (const plan of groupBorosMarkets(markets, nowSec)) {
        for (const market of plan.markets) {
          const crossexVenue = normalizeVenue(market.venue);
          if (!crossexVenues.has(crossexVenue)) continue;
          bookMarketIds.push(market.marketId);
          addPerp(crossexVenue, market.base);
        }
        for (const spread of plan.spreads) {
          const venues = spread.spreadVenues;
          if (spread.state !== 'Normal' || !venues?.every((v) => crossexVenues.has(v))) continue;
          bookMarketIds.push(spread.marketId);
          for (const venue of venues) addPerp(venue, spread.base);
        }
      }

      const borosBooks = new Map<number, BorosOrderBook | null>();
      const venueBooks = new Map<string, NormalizedBook | null>();
      const venueBookFailures: Array<VenueBookFailure & { symbol: string; observedAt: number; stale: boolean }> = [];
      const positionLimitBySymbol = new Map<string, PositionLimit>();
      await Promise.all([
        ...(borosEntry === 'market' ? bookMarketIds : []).map(async (marketId) => {
          try {
            const snapshot = await deps.cache.get(
              `boros:book:${marketId}`,
              TTL.borosBook,
              () => fetchBorosOrderBook(fetchImpl, marketId),
              { fresh },
            );
            observe(snapshot, 'marketData');
            borosBooks.set(marketId, snapshot.value);
          } catch {
            borosBooks.set(marketId, null);
          }
        }),
        // NOT the `books:` key — that one caches a BookTouch for /api/books/:symbol.
        ...[...perpSymbols].map(async (symbol) => {
          const snapshot = await deps.cache.get(
            `fullbook-diagnostics:${symbol}`,
            TTL.book,
            () => {
              const { exchange, base, quote } = parseSymbol(symbol);
              return fetchVenueBookWithDiagnostics(exchange, base, quote);
            },
            { fresh },
          );
          observe(snapshot, 'marketData');
          venueBooks.set(symbol, snapshot.value.book);
          if (snapshot.value.failure) venueBookFailures.push({ ...snapshot.value.failure, symbol, observedAt: snapshot.observedAt, stale: snapshot.stale });
        }),
        // Fallback keys carry a colon, symbols carry underscores — the cache
        // namespace can't collide with the symbol-keyed entries above.
        ...[...fallbackBooks].map(async (key) => {
          const snapshot = await deps.cache.get(
            `fullbook-diagnostics:${key}`,
            TTL.book,
            () => {
              const [venue, base] = key.split(':');
              // No CrossEx symbol names this book: read the venue's primary contract.
              return fetchVenueBookWithDiagnostics(venue, base, primaryQuote(venue));
            },
            { fresh },
          );
          observe(snapshot, 'marketData');
          venueBooks.set(key, snapshot.value.book);
          if (snapshot.value.failure) venueBookFailures.push({ ...snapshot.value.failure, symbol: key, observedAt: snapshot.observedAt, stale: snapshot.stale });
        }),
        loadPositionLimits(deps, [...perpSymbols], fresh, positionLimitBySymbol, (snapshot) => observe(snapshot, 'staticData')).then((warning) => {
          if (warning !== null) {
            warnings.push(warning);
            warningEvidence.push({ code: 'risk-limits-unavailable' });
          }
        }),
      ]);

      const result = buildOpportunities(
        {
          markets,
          collateralPricesUsd: resolveCollateralPricesUsd(markets),
          borosBooks,
          venueBooks,
          symbolsByVenueBase,
          crossexVenues,
          positionLimitBySymbol,
          feeRows,
          nowSec,
        },
        { notionalUsd, capitalUsd, borosEntry, entryMode, exitMode, leverageShare, takerFeeOverride },
      );
      return reply.ok(
        {
          ...result,
          meta: { ...result.meta, freshness, venueBookFailures: venueBookFailures.sort((a, b) => a.symbol.localeCompare(b.symbol)) },
          warnings: [...warnings, ...result.warnings],
          warningEvidence: [...warningEvidence, ...result.warningEvidence],
        },
        { stale: inputsStale, observedAt },
      );
    });
  };
}
