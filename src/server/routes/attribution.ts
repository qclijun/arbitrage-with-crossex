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
 * (concurrent same-range requests coalesce onto one collection). On top of
 * that, a completed Taipei day is persisted per-day (ticket 04) once it is
 * past a 1h grace with a clean collection behind it; ranges then assemble
 * permanent days from disk and only collect the missing contiguous runs.
 * `fresh=1` bypasses the permanent files, recollects the whole range, and
 * overwrites them. Gap/truncated days are never persisted.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { CoreError } from '../../core/errors';
import type { PeriodDump } from '../../core/attribution/attribute_period_types';
import {
  collectPeriodDump,
  mapSlicesWithMovements,
  readBorosRoot,
  type SliceTimelineProvider,
} from '../../core/attribution/attribute_period_collect';
import { parseTaipeiTime } from '../../core/attribution/attribute_windows';
import {
  buildDailyAttribution,
  taipeiDateOfSec,
  taipeiDayStartSec,
  type DailyAttribution,
  type DailyRow,
} from '../../core/attribution/attribute_period_daily';
import { LedgerStore } from '../ledgerStore';
import type { Store } from '../../engine/db';
import { readOwnerJson, writeOwnerOnlyJson } from '../secretFile';
import { TTL } from '../cache';
import type { AppDeps } from '../app';

const DAY_SEC = 86_400;
// Duplicated as MAX_RANGE_DAYS in web/src/api/attribution.ts. The two
// cannot share one constant: the web bundle's tsconfig includes only web/src
// and must not import this server module (Fastify/Node), and the server
// must not import web code. Keep the values in sync; both sides' tests pin
// 31 (server rejects 32 / accepts 31; web rejects over-long ranges).
export const MAX_ATTRIBUTION_DAYS = 31;

/** Collects one period dump; injected in tests, built for production below. */
export type AttributionCollector = (fromSec: number, toSec: number, nowSec: number) => Promise<PeriodDump>;

export interface AttributionDeps {
  collect?: AttributionCollector;
  /** Runtime data dir holding the per-day permanent files; defaults to the app dataDir. */
  dataDir?: string;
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
 * Map the engine store's slice ledger to the collector's slice timeline:
 * each slice with its booked movements, narrowed to the fields the
 * attribution mapping reads. Named so the route does not reach through
 * `store.slices` inline.
 */
function sliceTimelineFromStore(store: Pick<Store, 'slices'>) {
  return mapSlicesWithMovements(
    store.slices.list().map((slice) => ({
      ...slice,
      movements: store.slices.movements(slice.id).map((movement) => ({
        leg: movement.leg, contract: movement.contract, delta: movement.delta, observedAt: movement.observedAt,
      })),
    })),
  );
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
    const sliceTimeline: SliceTimelineProvider = async () => sliceTimelineFromStore(store);
    return collectPeriodDump(fromSec, toSec, nowSec, {
      clients: deps.getClients(),
      borosRoot: root,
      ledger,
      sliceTimeline,
    });
  };
}

/** A day is final only this long after it completes: the grace covers local
 * Boros-ledger sync lag behind settlement. */
const PERMANENT_GRACE_SEC = 3_600;
const PERMANENT_DIR = 'attribution-daily';

interface PermanentDayFile {
  version: 1;
  date: string;
  /** When the finalized row was collected; the assembled response's as-of. */
  observedAt: number;
  day: DailyRow;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Structural check: a corrupt/foreign file is a miss (recollect), never a crash. */
function parsePermanentDay(raw: unknown, date: string): PermanentDayFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Partial<PermanentDayFile>;
  const d = f.day as DailyRow | undefined;
  if (f.version !== 1 || f.date !== date || !isNum(f.observedAt) || !d || typeof d !== 'object') return null;
  if (d.date !== date || d.partial !== false || !isNum(d.fromSec) || !isNum(d.toSec)
    || d.toSec - d.fromSec !== DAY_SEC) return null;
  const comp = (c: unknown) => !!c && typeof c === 'object' && isNum((c as { usd?: unknown }).usd)
    && Array.isArray((c as { byVenue?: unknown }).byVenue);
  if (!comp(d.funding) || !comp(d.tradingFee) || !comp(d.interest) || !isNum(d.boros?.usdAtTime)
    || !Array.isArray(d.boros?.pools) || !isNum(d.netUsd) || !Array.isArray(d.byStrategy)
    || !isNum(d.economic?.tradeBasisUsd) || !isNum(d.economic?.fxSpreadUsd)
    || !isNum(d.economic?.internalBridgeFeesUsd) || !isNum(d.economic?.netUsd)) return null;
  return f as PermanentDayFile;
}

function readPermanentDay(dataDir: string, date: string): PermanentDayFile | null {
  return readOwnerJson(path.join(dataDir, PERMANENT_DIR, `${date}.json`),
    (raw) => parsePermanentDay(raw, date));
}

function writePermanentDay(dataDir: string, file: PermanentDayFile): void {
  try {
    writeOwnerOnlyJson(path.join(dataDir, PERMANENT_DIR, `${file.date}.json`), file);
  } catch {
    // Best-effort: persistence is an optimization; a disk failure must not
    // fail an otherwise-answerable read (the day simply recollects later).
  }
}

function deletePermanentDay(dataDir: string, date: string): void {
  try {
    fs.rmSync(path.join(dataDir, PERMANENT_DIR, `${date}.json`), { force: true });
  } catch {
    // Best-effort, as above: a failed delete only means a later recollection
    // may overwrite the stale file instead of replacing it here.
  }
}

/**
 * Persist the eligible days of one collection. A day is eligible only when
 * its whole calendar day is in the bucket, the 1h grace has elapsed, and
 * the collection behind it was clean: no gaps/partial/truncation, no
 * daily-vs-interval drift (assembled sums could not present it), and a
 * non-null economic layer (day rows cannot represent an unbalanced null).
 * Gaps are interval-level, so one gap poisons every day of that collection
 * — conservative, and gap days keep recollecting with verbatim gaps.
 */
function persistEligibleDays(
  dataDir: string | undefined,
  dump: PeriodDump,
  built: DailyAttribution,
  nowSec: number,
  fresh = false,
): void {
  if (!dataDir) return;
  const { report, days, driftNotes } = built;
  const clean = !report.partial && driftNotes.length === 0
    && !dump.truncation.book && !dump.truncation.trades
    && report.execution.totalTradeBasisUsd !== null && report.bridge.economicNetUsd !== null;
  for (const day of days) {
    const eligible = clean && !day.partial && nowSec >= day.toSec + PERMANENT_GRACE_SEC;
    if (eligible) writePermanentDay(dataDir, { version: 1, date: day.date, observedAt: dump.observedAt, day });
    // A fresh recollection supersedes any existing permanent file for a day
    // it collects: when the fresh result does not (re-)qualify that day
    // (unclean, partial, or still inside the grace) the stale file is
    // deleted, so a now-gappy day never resurrects as its old clean numbers.
    else if (fresh) deletePermanentDay(dataDir, day.date);
  }
}

/**
 * Strip one internal day row to the API contract (spec: 全口径/现价诊断字段
 * 不进接口). Internal rows (and the permanent files holding them) keep the
 * full CLI shape; the wire shape drops spot-price diagnostics
 * (usdAtEnd/usdAtNow), per-pool native/token diagnostics, the per-coin
 * byStrategy matrix (out of scope for the page) and per-day epoch bounds.
 * Kept: the four core components with venue splits, Boros at settlement
 * hour by pool (pool/usdAtTime/events/unknownPrice), fixed/floating totals,
 * excluded transfers and the economic layer — everything the web UI reads.
 */
function toApiDay(day: DailyRow) {
  return {
    date: day.date,
    partial: day.partial,
    funding: day.funding,
    boros: {
      usdAtTime: day.boros.usdAtTime,
      pools: day.boros.pools.map((p) => ({
        pool: p.pool,
        usdAtTime: p.usdAtTime,
        events: p.events,
        unknownPrice: p.unknownPrice,
      })),
    },
    tradingFee: day.tradingFee,
    interest: day.interest,
    netUsd: day.netUsd,
    excludedTransfers: day.excludedTransfers,
    strategyUnplaced: day.strategyUnplaced,
    strategyTotals: day.strategyTotals,
    economic: day.economic,
  };
}

function attributionResponse(range: AttributionRange, dump: PeriodDump, built?: DailyAttribution) {
  const { report, days, driftNotes } = built ?? buildDailyAttribution(dump);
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
    days: days.map(toApiDay),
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
      const dataDir = deps.attribution?.dataDir ?? deps.dataDir;
      const fresh = query.fresh === '1';

      // One collection over [fromSec, toSec]; eligible days are finalized to
      // disk as a side effect (overwriting on a fresh recollection).
      const collectRun = async (fromSec: number, toSec: number) => {
        const dump = await collect(fromSec, toSec, nowSec);
        const built = buildDailyAttribution(dump);
        persistEligibleDays(dataDir, dump, built, nowSec, fresh);
        return { dump, built };
      };

      const fetchResponse = async () => {
        // Calendar buckets of the range: complete days may be permanent;
        // the (possibly partial) final bucket always collects.
        const metas: Array<{ date: string; fromSec: number; toSec: number; complete: boolean }> = [];
        for (let s = range.fromSec; s < range.toSec; s += DAY_SEC) {
          const toSec = Math.min(s + DAY_SEC, range.toSec);
          metas.push({ date: taipeiDateOfSec(toSec - 1), fromSec: s, toSec, complete: toSec - s === DAY_SEC });
        }
        const permanent = new Map<string, PermanentDayFile>();
        if (!fresh) {
          for (const m of metas) {
            if (!m.complete) continue;
            const hit = readPermanentDay(dataDir, m.date);
            if (hit) permanent.set(m.date, hit);
          }
        }
        // Missing days collect as contiguous runs — permanent days are never
        // recollected. No permanent hits at all (first load, or fresh=1)
        // is exactly the ticket-02 whole-range collection, answered with
        // the interval-direct totals.
        const runs: Array<{ fromSec: number; toSec: number }> = [];
        for (const m of metas) {
          if (permanent.has(m.date)) continue;
          const last = runs[runs.length - 1];
          if (last && last.toSec === m.fromSec) last.toSec = m.toSec;
          else runs.push({ fromSec: m.fromSec, toSec: m.toSec });
        }
        if (permanent.size === 0) {
          const { dump, built } = await collectRun(range.fromSec, range.toSec);
          return attributionResponse(range, dump, built);
        }
        const byDate = new Map<string, DailyRow>([...permanent].map(([d, f]) => [d, f.day]));
        const gaps: string[] = [];
        let partial = false;
        let unbalanced = false;
        let observedAt = 0;
        for (const f of permanent.values()) observedAt = Math.max(observedAt, f.observedAt);
        for (const run of runs) {
          const { dump, built } = await collectRun(run.fromSec, run.toSec);
          observedAt = Math.max(observedAt, dump.observedAt);
          partial ||= built.report.partial;
          unbalanced ||= built.report.execution.totalTradeBasisUsd === null
            || built.report.bridge.economicNetUsd === null;
          gaps.push(...built.report.gaps, ...built.driftNotes);
          for (const d of built.days) byDate.set(d.date, d);
        }
        const days = metas.map((m) => byDate.get(m.date)!);
        const sum = (f: (d: DailyRow) => number) => days.reduce((a, d) => a + f(d), 0);
        return {
          timezone: 'Asia/Taipei' as const,
          from: range.from,
          to: range.to,
          fromSec: range.fromSec,
          toSec: range.toSec,
          observedAt,
          complete: !partial && gaps.length === 0,
          partial,
          gaps,
          totals: {
            core: {
              fundingUsd: sum((d) => d.funding.usd),
              borosUsd: sum((d) => d.boros.usdAtTime),
              tradingFeeUsd: sum((d) => d.tradingFee.usd),
              interestUsd: sum((d) => d.interest.usd),
              netUsd: sum((d) => d.netUsd),
            },
            economic: {
              tradeBasisUsd: unbalanced ? null : sum((d) => d.economic.tradeBasisUsd),
              fxSpreadUsd: sum((d) => d.economic.fxSpreadUsd),
              internalBridgeFeesUsd: sum((d) => d.economic.internalBridgeFeesUsd),
              netUsd: unbalanced ? null : sum((d) => d.economic.netUsd),
            },
          },
          days: days.map(toApiDay),
        };
      };

      const { value, stale, observedAt } = await deps.cache.get(
        `attribution:daily:${range.from}:${range.to}`,
        ttlMs,
        fetchResponse,
        { fresh },
      );
      return reply.ok(value, { observedAt, stale, coverageComplete: value.complete });
    });
  };
}
