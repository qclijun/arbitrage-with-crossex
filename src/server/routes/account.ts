import type { FastifyInstance } from 'fastify';
import { readCrossEx, type AppDeps } from '../app';
import { TTL } from '../cache';
import { classifyGateError } from '../../core/errors';
import { bucketsFrom } from '../../core/rebalance/plan';
import { computeExposure } from '../../core/positions';
import { gateNumber, liquidationLines } from '../../../web/src/lib/liquidation';
import type { CrossexAccount, CrossexPosition } from '../../../web/src/api/types';
import { marginTiersFor } from './positions';
import { sleep } from './rebalance';

/** One delayed re-read of the borrow-rate list. Gate drops this cheap endpoint
 * now and then (a 5xx or a stalled proxy connection), and a single re-read
 * recovers the blip. Worst case is 2 × GATE_HTTP_TIMEOUT_MS + 250 ms, still
 * inside the monitor's 60 s report allowance. */
const INTEREST_RATE_ATTEMPTS = 2;
const INTEREST_RATE_RETRY_MS = 250;

export function accountRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/account/liquidation', async (req, reply) => {
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const [account, positions] = await Promise.all([
        deps.cache.get('account', TTL.live, () => readCrossEx(deps, async (c) => (await c.getCrossexAccount()).body), { fresh }),
        deps.cache.get('positions', TTL.live, () => readCrossEx(deps, async (c) => (await c.listCrossexPositions()).body), { fresh }),
      ]);
      const rows = positions.value ?? [];
      const exposure = computeExposure(rows);
      const tiers = await marginTiersFor(deps.cache, rows.map((p) => p.symbol ?? ''), fresh);
      // Reject omitted or unpriced exposure instead of reporting another coin's
      // farther line as the account's nearest liquidation distance.
      const complete = rows.every((p) => gateNumber(p.positionQty) !== null)
        && exposure.every((g) => g.base && g.legs.every((l) => Number.isFinite(l.value) && l.value > 0));
      const view = complete ? liquidationLines(account.value as unknown as CrossexAccount,
        { positions: rows as unknown as CrossexPosition[], exposure }, {}, tiers) : null;
      const distance = view && view.unknown.length === 0 && view.lines.length > 0
        ? Math.min(...view.lines.map((line) => Math.abs(line.move))) : null;
      return reply.ok({ distance, view,
        assumptions: 'One coin moves at a time; other coins fixed; no future funding, interest or venue price gaps; missing tiers use current margin rate',
      }, { stale: account.stale || positions.stale, observedAt: Math.min(account.observedAt, positions.observedAt) });
    });
    app.get('/account/interest', async (req, reply) => {
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const fetchRates = () => deps.cache.get('interest:rate', TTL.static,
        () => readCrossEx(deps, async (c) => (await c.getCrossexInterestRate()).body), { fresh });
      type RatesOutcome = { rates: Awaited<ReturnType<typeof fetchRates>> } | { ratesError: string };
      const readRates = async (): Promise<RatesOutcome> => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            return { rates: await fetchRates() };
          } catch (error) {
            const { category, httpStatus, message } = classifyGateError(error);
            // Not `retryable` verbatim: a labeled 5xx classifies as 'unknown'.
            // A rate limit is never re-read — the cache backs off and stale-serves.
            const transient = category === 'network' || (category !== 'rate-limited' && (httpStatus ?? 0) >= 500);
            if (attempt >= INTEREST_RATE_ATTEMPTS || !transient) return { ratesError: message.slice(0, 200) };
            await sleep(INTEREST_RATE_RETRY_MS);
          }
        }
      };
      const [account, rateOutcome] = await Promise.all([
        deps.cache.get('account', TTL.live, () => readCrossEx(deps, async (c) => (await c.getCrossexAccount()).body), { fresh }),
        readRates(),
      ]);
      const rates = 'rates' in rateOutcome ? rateOutcome.rates : null;
      // Interest unavailability must not discard independently valid account data.
      const buckets = rates && !rates.stale ? bucketsFrom(account.value, rates.value, {}) : null;
      const ratesError = 'ratesError' in rateOutcome ? rateOutcome.ratesError : rates?.stale ? 'Rate list served stale' : undefined;
      return reply.ok({ account: account.value, buckets, ...(ratesError ? { ratesError } : {}) }, { stale: account.stale,
        observedAt: Math.min(account.observedAt, rates?.observedAt ?? account.observedAt) });
    });
    app.get('/account', async (req, reply) => {
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const { value, stale, observedAt } = await deps.cache.get(
        'account',
        TTL.live,
        () => readCrossEx(deps, async (c) => (await c.getCrossexAccount()).body),
        { fresh },
      );
      return reply.ok(value, { stale, observedAt });
    });
  };
}
