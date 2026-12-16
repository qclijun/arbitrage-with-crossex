/**
 * Read-only daily PnL attribution (ticket 02): GET /api/attribution/daily
 *
 * Accepts Taipei calendar dates `from`/`to` (inclusive, at most 31 days) and
 * an optional `fresh=1` force-refresh. The server converts them to the
 * left-open/right-closed epoch interval the period core uses, truncates it
 * to the observation time, collects ONE dump through the shared collector
 * (ticket 01), and answers with the interval-direct totals plus per-Taipei-
 * day rows. No raw ledger/trade rows or collection snapshot ever leave the
 * server. Responses ride the shared TTL cache keyed by the date range
 * (concurrent same-range requests coalesce onto one collection); the
 * per-day permanent cache (ticket 04) extends the fetch below without
 * changing this contract.
 */
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { CoreError } from '../../core/errors';
import type { PeriodDump } from '../../../scripts/attribute_period_types';
import {
  collectPeriodDump,
  mapSlicesWithMovements,
  readBorosRoot,
  type SliceTimelineProvider,
} from '../../../scripts/attribute_period_collect';
import { parseTaipeiTime } from '../../../scripts/attribute_windows';
import {
  buildDailyAttribution,
  taipeiDateOfSec,
  taipeiDayStartSec,
} from '../../../scripts/attribute_period_daily';
import { LedgerStore } from '../ledgerStore';
import { TTL } from '../cache';
import type { AppDeps } from '../app';

const DAY_SEC = 86_400;
export const MAX_ATTRIBUTION_DAYS = 31;

/** Collects one period dump; injected in tests, built for production below. */
export type AttributionCollector = (fromSec: number, toSec: number, nowSec: number) => Promise<PeriodDump>;

export interface AttributionDeps {
  collect?: AttributionCollector;
  /** Epoch-ms clock seam for tests; defaults to the engine clock, then Date.now(). */
  now?: () => number;
  ttlMs?: number;
}

interface AttributionRange {
  from: string;
  to: string;
  fromSec: number;
  /** Left-open/right-closed end, already truncated to `nowSec`. */
  toSec: number;
}

function parseTaipeiDate(value: unknown, label: 'from' | 'to'): { date: string; dayStartSec: number } {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new CoreError(`${label} must be a Taipei date (YYYY-MM-DD): ${String(value ?? '')}`, 'validation');
  }
  const sec = parseTaipeiTime(value);
  if (sec === null) {
    throw new CoreError(`${label} must be a Taipei date (YYYY-MM-DD): ${value}`, 'validation');
  }
  return { date: value, dayStartSec: sec };
}

/** Validate the request and convert dates to epoch seconds; throws before any collection. */
export function parseAttributionRange(fromRaw: unknown, toRaw: unknown, nowSec: number): AttributionRange {
  const from = parseTaipeiDate(fromRaw, 'from');
  const to = parseTaipeiDate(toRaw, 'to');
  if (to.dayStartSec < from.dayStartSec) {
    throw new CoreError(`from must be on or before to: ${from.date} > ${to.date}`, 'validation');
  }
  const inclusiveDays = Math.round((to.dayStartSec - from.dayStartSec) / DAY_SEC) + 1;
  if (inclusiveDays > MAX_ATTRIBUTION_DAYS) {
    throw new CoreError(
      `range ${from.date}..${to.date} spans ${inclusiveDays} days; at most ${MAX_ATTRIBUTION_DAYS} days (inclusive) are supported`,
      'validation',
    );
  }
  const todayStartSec = taipeiDayStartSec(nowSec);
  if (from.dayStartSec > todayStartSec || to.dayStartSec > todayStartSec) {
    throw new CoreError(
      `from/to must not be future dates in Asia/Taipei (today is ${taipeiDateOfSec(nowSec)}): ${from.date}..${to.date}`,
      'validation',
    );
  }
  const toSec = Math.min(to.dayStartSec + DAY_SEC, nowSec);
  if (!(toSec > from.dayStartSec)) {
    throw new CoreError(`range ${from.date}..${to.date} is empty at the observation time`, 'validation');
  }
  return { from: from.date, to: to.date, fromSec: from.dayStartSec, toSec };
}

/**
 * Production collector: the shared ticket-01 collection over this server's
 * clients, reading the Boros root/ledger from `dataDir` and the slice
 * timeline from the engine store directly — never a loopback HTTP call.
 */
export function createAttributionCollector(deps: Pick<AppDeps, 'getClients' | 'dataDir' | 'engine'>): AttributionCollector {
  return async (fromSec, toSec, nowSec) => {
    if (!deps.engine) throw new CoreError('attribution is unavailable: the engine is not running', 'not-configured');
    let root: string;
    try {
      root = readBorosRoot(path.join(deps.dataDir, 'risk-monitor', 'config.json'));
    } catch {
      throw new CoreError('attribution is unavailable: Boros root is not configured (risk-monitor/config.json)', 'not-configured');
    }
    const ledger = new LedgerStore(deps.dataDir).read(root)?.rows ?? [];
    const store = deps.engine.store;
    const sliceTimeline: SliceTimelineProvider = async () => mapSlicesWithMovements(
      store.slices.list().map((s) => ({
        ...s,
        movements: store.slices.movements(s.id).map((m) => ({
          leg: m.leg, contract: m.contract, delta: m.delta, observedAt: m.observedAt,
        })),
      })),
    );
    return collectPeriodDump(fromSec, toSec, nowSec, {
      clients: deps.getClients(),
      borosRoot: root,
      ledger,
      sliceTimeline,
    });
  };
}

function attributionResponse(range: AttributionRange, dump: PeriodDump) {
  const { report, days, driftNotes } = buildDailyAttribution(dump);
  const gaps = [...report.gaps, ...driftNotes];
  return {
    timezone: 'Asia/Taipei' as const,
    from: range.from,
    to: range.to,
    fromSec: dump.fromSec,
    toSec: dump.toSec,
    observedAt: dump.observedAt,
    complete: !report.partial && gaps.length === 0,
    partial: report.partial,
    gaps,
    totals: {
      core: {
        fundingUsd: report.funding.usd,
        borosUsd: report.boros.usdAtTime,
        tradingFeeUsd: report.tradingFee.usd,
        interestUsd: report.interest.usd,
        netUsd: report.netInclFeesUsd,
      },
      economic: {
        tradeBasisUsd: report.execution.totalTradeBasisUsd,
        fxSpreadUsd: report.execution.fxSpreadUsd,
        internalBridgeFeesUsd: report.execution.internalBridgeFeesUsd,
        netUsd: report.bridge.economicNetUsd,
      },
    },
    days,
  };
}

export function attributionRoutes(deps: AppDeps) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.get('/attribution/daily', async (req, reply) => {
      const query = (req.query ?? {}) as { from?: unknown; to?: unknown; fresh?: unknown };
      const nowMs = deps.attribution?.now?.() ?? deps.engine?.clock.now() ?? Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const range = parseAttributionRange(query.from, query.to, nowSec);
      const collect = deps.attribution?.collect;
      if (!collect) throw new CoreError('attribution is not configured on this server', 'not-configured');
      const ttlMs = deps.attribution?.ttlMs ?? TTL.attribution;
      const { value, stale, observedAt } = await deps.cache.get(
        `attribution:daily:${range.from}:${range.to}`,
        ttlMs,
        async () => attributionResponse(range, await collect(range.fromSec, range.toSec, nowSec)),
        { fresh: query.fresh === '1' },
      );
      return reply.ok(value, { observedAt, stale, coverageComplete: value.complete });
    });
  };
}
