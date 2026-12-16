/**
 * Per-day permanent attribution cache storage: the on-disk file format, its
 * strict parse/validate, owner-only read/write/delete, and the policy that
 * finalizes eligible days of one collection. Split out of the route so the
 * route stays under the file-size budget; behavior is unchanged.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readOwnerJson, writeOwnerOnlyJson } from '../secretFile';
import {
  type DailyAttribution,
  type DailyRow,
} from '../../core/attribution/attribute_period_daily';
import {
  STABLE,
  type PeriodBookRow,
  type PeriodDump,
  type WalletBalance,
} from '../../core/attribution/attribute_period_types';

const DAY_SEC = 86_400;

/** A day is final only this long after it completes: the grace covers local
 * Boros-ledger sync lag behind settlement. */
const PERMANENT_GRACE_SEC = 3_600;
const PERMANENT_DIR = 'attribution-daily';

export interface PermanentDayFile {
  version: 1;
  date: string;
  /** When the finalized row was collected; the assembled response's as-of. */
  observedAt: number;
  day: DailyRow;
  /** Per-wallet cash balances at this day's end (start of the next day). Lets a
   * later single-day fill seed its equity opening without re-fetching the
   * account-book lookback. Absent on files written before this field existed. */
  closingBalances?: WalletBalance[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const isWalletBalance = (v: unknown): v is WalletBalance =>
  !!v && typeof v === 'object'
  && typeof (v as { exchangeType?: unknown }).exchangeType === 'string'
  && typeof (v as { coin?: unknown }).coin === 'string'
  && isNum((v as { balance?: unknown }).balance);

/** Closing per-wallet balances at `toSec` from a dump's account-book rows. */
function closingBalancesAt(bookRows: PeriodBookRow[], toSec: number): WalletBalance[] {
  const toMs = toSec * 1000;
  const bal = new Map<string, WalletBalance>();
  for (const r of bookRows) {
    const t = Number(r.createTime);
    if (!Number.isFinite(t) || t > toMs) continue;
    if (!STABLE.has(r.coin) || r.balance === undefined) continue;
    const balance = Number(r.balance);
    if (!Number.isFinite(balance)) continue;
    bal.set(`${r.exchangeType}|${r.coin}`, { exchangeType: r.exchangeType, coin: r.coin, balance });
  }
  return [...bal.values()];
}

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
  if (f.closingBalances !== undefined
    && (!Array.isArray(f.closingBalances) || !f.closingBalances.every(isWalletBalance))) return null;
  return f as PermanentDayFile;
}

export function readPermanentDay(dataDir: string, date: string): PermanentDayFile | null {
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
export function persistEligibleDays(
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
    if (eligible) {
      writePermanentDay(dataDir, {
        version: 1,
        date: day.date,
        observedAt: dump.observedAt,
        day,
        closingBalances: closingBalancesAt(dump.bookRows, day.toSec),
      });
    }
    // A fresh recollection supersedes any existing permanent file for a day
    // it collects: when the fresh result does not (re-)qualify that day
    // (unclean, partial, or still inside the grace) the stale file is
    // deleted, so a now-gappy day never resurrects as its old clean numbers.
    else if (fresh) deletePermanentDay(dataDir, day.date);
  }
}
