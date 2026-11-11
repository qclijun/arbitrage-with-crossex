/**
 * The funding history cache file (`funding-history.sqlite` beside the ledger):
 * rebuildable evidence, separate from the ledger's schema, version and backups.
 * The history refresher is its only writer; the ledger's EXCLUSIVE lock already
 * makes this the only terminal process. Format 2 saves the record table itself;
 * a format-1 file is read once and rebuilt as records marked restored, so a save
 * writes only what changed, one transaction per leg, yielding between legs so the
 * engine loop keeps running. Anything that does not read back exactly discards
 * the whole file.
 */
import * as fs from 'node:fs';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { legKey, type CachedHistoryLeg } from '../../core/funding/history-cache';
import type { HistoryLoad, HistoryPersistence, PersistedHistory } from '../../core/funding/history-persistence';
import { restrictToOwner } from '../secretFile';
import { userVersion } from '../../engine/ledger/sqlite';
import {
  CorruptHistoryCache, decodeLeg, decodeSnapshot, encodeLeg,
  type GapRow, type LegRow, type LegRows, type RangeRow, type RecordRow, type RevisionRow,
} from './history-store-codec';
import { readV1 } from './history-store-v1';

/** Cache format, unrelated to the ledger version. A different value discards the file (or migrates version 1). */
export const HISTORY_CACHE_FORMAT = 2;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE legs (id INTEGER PRIMARY KEY, venue TEXT NOT NULL, contract_id TEXT NOT NULL, cutoff INTEGER NOT NULL,
  body TEXT NOT NULL, head TEXT, review TEXT, background TEXT, UNIQUE (venue, contract_id));
CREATE TABLE records (leg_id INTEGER NOT NULL, settled_at INTEGER NOT NULL, kind TEXT NOT NULL, variant INTEGER NOT NULL,
  rate TEXT NOT NULL, raw_time INTEGER, time_mapping_evidence TEXT, interval_hours INTEGER, status TEXT NOT NULL,
  evidence TEXT NOT NULL, first_seen_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, confirmed_cutoff INTEGER NOT NULL,
  restored INTEGER NOT NULL, PRIMARY KEY (leg_id, settled_at, kind, variant)) WITHOUT ROWID;
CREATE TABLE revisions (leg_id INTEGER NOT NULL, seq INTEGER NOT NULL, settled_at INTEGER NOT NULL, kind TEXT NOT NULL,
  from_rates TEXT NOT NULL, to_rate TEXT NOT NULL, adopted_at INTEGER NOT NULL, PRIMARY KEY (leg_id, seq)) WITHOUT ROWID;
CREATE TABLE ranges (leg_id INTEGER NOT NULL, kind TEXT NOT NULL, "start" INTEGER NOT NULL, "end" INTEGER NOT NULL,
  PRIMARY KEY (leg_id, kind, "start")) WITHOUT ROWID;
CREATE TABLE gaps (leg_id INTEGER NOT NULL, settled_at INTEGER NOT NULL, "before" INTEGER NOT NULL,
  "after" INTEGER NOT NULL, found_at INTEGER NOT NULL, tried_at INTEGER, attempts INTEGER NOT NULL,
  PRIMARY KEY (leg_id, settled_at)) WITHOUT ROWID;
PRAGMA user_version = ${HISTORY_CACHE_FORMAT};`;

const V1_TABLES = 'DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS legs; DROP TABLE IF EXISTS reads; DROP TABLE IF EXISTS settlements;';

/** What a saved leg looked like, kept to diff the next save against. */
interface SavedLeg { id: number; rows: LegRows }
interface Section { header: string; records: Map<string, string>; revisions: string; ranges: string; gaps: string }

const YIELD_EVERY_MS = 8;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Let the engine loop run between legs when a write or import has held it for a while. */
function yielder(): () => Promise<void> {
  let last = Date.now();
  return async () => { if (Date.now() - last >= YIELD_EVERY_MS) { await yieldToLoop(); last = Date.now(); } };
}

function statements(db: DatabaseSync) {
  return {
    upsertLeg: db.prepare(`INSERT INTO legs (venue, contract_id, cutoff, body, head, review, background)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (venue, contract_id) DO UPDATE SET cutoff = excluded.cutoff,
      body = excluded.body, head = excluded.head, review = excluded.review, background = excluded.background RETURNING id`),
    insertRecord: db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    deleteRecords: db.prepare('DELETE FROM records WHERE leg_id = ? AND settled_at = ? AND kind = ?'),
    insertRevision: db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)'),
    deleteRevisions: db.prepare('DELETE FROM revisions WHERE leg_id = ?'),
    insertRange: db.prepare('INSERT INTO ranges VALUES (?, ?, ?, ?)'),
    deleteRanges: db.prepare('DELETE FROM ranges WHERE leg_id = ?'),
    insertGap: db.prepare('INSERT INTO gaps VALUES (?, ?, ?, ?, ?, ?, ?)'),
    deleteGaps: db.prepare('DELETE FROM gaps WHERE leg_id = ?'),
    deleteLeg: [db.prepare('DELETE FROM records WHERE leg_id = ?'), db.prepare('DELETE FROM revisions WHERE leg_id = ?'),
      db.prepare('DELETE FROM ranges WHERE leg_id = ?'), db.prepare('DELETE FROM gaps WHERE leg_id = ?'),
      db.prepare('DELETE FROM legs WHERE id = ?')],
    legs: db.prepare('SELECT * FROM legs ORDER BY id'),
    records: db.prepare('SELECT * FROM records WHERE leg_id = ? ORDER BY settled_at, kind, variant'),
    revisions: db.prepare('SELECT * FROM revisions WHERE leg_id = ? ORDER BY seq'),
    ranges: db.prepare('SELECT * FROM ranges WHERE leg_id = ?'),
    gaps: db.prepare('SELECT * FROM gaps WHERE leg_id = ? ORDER BY settled_at'),
    meta: db.prepare("SELECT value FROM meta WHERE key = 'snapshot'"),
    setMeta: db.prepare("INSERT OR REPLACE INTO meta VALUES ('snapshot', ?)"),
  };
}
type Statements = ReturnType<typeof statements>;

function removeFiles(file: string): void {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
}

function openDb(file: string): DatabaseSync {
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  restrictToOwner(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000');
    const tables = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
    if (userVersion(db) === 0 && tables === 0) db.exec(SCHEMA);
    for (const side of [`${file}-wal`, `${file}-shm`]) if (fs.existsSync(side)) restrictToOwner(side);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Shutdown arrived mid-load: nothing is wrong with the file. */
class CacheClosed extends Error { constructor() { super('history-cache-closed'); } }

/** Only a file that does not read back is discarded; IO or permission trouble leaves it for the next start. */
function corrupt(err: unknown): boolean {
  if (err instanceof CorruptHistoryCache) return true;
  const code = (err as { errcode?: unknown } | null)?.errcode;
  // SQLITE_CORRUPT, SQLITE_NOTADB; a missing table or column is a schema this code did not write.
  return code === 11 || code === 26 || /malformed|not a database|no such (table|column)/i.test(message(err));
}

export function openFundingHistoryStore(file: string): HistoryPersistence {
  let db: DatabaseSync | null = null;
  let sql: Statements | null = null;
  let saved = new Map<string, SavedLeg>();
  let loaded = false;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let busy = 0;

  function connect(): void {
    db = openDb(file);
    sql = null;
  }

  function disconnect(): void {
    try { db?.close(); } catch { /* already unusable */ }
    db = null;
    sql = null;
  }

  async function read(): Promise<HistoryLoad> {
    connect();
    const version = userVersion(db!);
    if (version === 1) return migrateV1();
    if (version !== HISTORY_CACHE_FORMAT) throw new CorruptHistoryCache(`format version ${version}, expected ${HISTORY_CACHE_FORMAT}`);
    sql = statements(db!);
    return readV2();
  }

  function readV2(): HistoryLoad {
    const meta = sql!.meta.get() as { value: string } | undefined;
    const rows = sql!.legs.all() as unknown as LegRow[];
    if (!meta && !rows.length) return { outcome: 'empty' };
    const snapshot = decodeSnapshot(meta);
    const legs = new Map<string, CachedHistoryLeg>();
    for (const row of rows) {
      if (closed) throw new CacheClosed();
      const cached = decodeLeg(row, {
        records: sql!.records.all(row.id) as unknown as RecordRow[],
        revisions: sql!.revisions.all(row.id) as unknown as RevisionRow[],
        ranges: sql!.ranges.all(row.id) as unknown as RangeRow[],
        gaps: sql!.gaps.all(row.id) as unknown as GapRow[],
      });
      const key = legKey({ venue: row.venue, contractId: row.contract_id });
      legs.set(key, cached);
      saved.set(key, { id: row.id, rows: encodeLeg(cached, false) });
    }
    const { savedAt, ...rest } = snapshot;
    return { outcome: 'restored', state: { snapshot: { ...rest, legs }, savedAt } };
  }

  /**
   * A format-1 file stores reads, not records. Import its settlements as restored
   * records (original times and evidence), then rewrite the file in this format.
   */
  async function migrateV1(): Promise<HistoryLoad> {
    const pause = yielder();
    const loaded1 = await readV1(db!, async () => {
      if (closed) throw new CacheClosed();
      await pause();
    });
    if (loaded1.outcome === 'empty') { rebuildSchema(); return { outcome: 'empty' }; }
    // The import validated; replace the old schema before writing the migrated records.
    rebuildSchema();
    saved = new Map();
    const state: PersistedHistory = { snapshot: { ...loaded1.snapshot, legs: loaded1.legs } };
    await write(state);
    const { savedAt } = decodeSnapshot(sql!.meta.get() as { value: string } | undefined);
    return { outcome: 'restored', state: { snapshot: state.snapshot, savedAt } };
  }

  function rebuildSchema(): void {
    db!.exec('BEGIN');
    try { db!.exec(V1_TABLES); db!.exec(SCHEMA); db!.exec('COMMIT'); } catch (err) {
      try { db!.exec('ROLLBACK'); } catch { /* the schema change did not start */ }
      throw err;
    }
    sql = statements(db!);
  }

  /** Rebuild from nothing: whatever was there is not trusted at all. */
  function discard(reason: string): HistoryLoad {
    disconnect();
    saved = new Map();
    try {
      removeFiles(file);
      connect();
      sql = statements(db!);
      return { outcome: 'discarded', reason };
    } catch (err) {
      disconnect();
      return { outcome: 'unavailable', reason: `${reason}; rebuild failed: ${message(err)}` };
    }
  }

  async function load(): Promise<HistoryLoad> {
    if (loaded) throw new Error('history-cache-already-loaded');
    if (closed) return { outcome: 'unavailable', reason: 'history-cache-closed' };
    loaded = true;
    busy += 1;
    try {
      return await read();
    } catch (err) {
      if (closed || !corrupt(err)) {
        disconnect();
        saved = new Map();
        return { outcome: 'unavailable', reason: message(err) };
      }
      return discard(message(err));
    } finally {
      busy -= 1;
      if (closed && !busy) disconnect();
    }
  }

  function writeLeg(key: string, rows: LegRows): void {
    const before = saved.get(key);
    const previous = before ? sections(before.rows) : null;
    const next = sections(rows);
    if (previous && sameSections(previous, next)) return;
    const [venue, contractId] = key.split('\u0000') as [string, string];
    const s = sql!;
    db!.exec('BEGIN');
    try {
      const { id } = s.upsertLeg.get(venue, contractId, rows.cutoff, rows.body, rows.head, rows.review, rows.background) as { id: number };
      const records = groupRecords(rows.records);
      for (const [recordKey, json] of next.records) {
        if (previous?.records.get(recordKey) === json) continue;
        const separators = recordKey.lastIndexOf(':');
        s.deleteRecords.run(id, Number(recordKey.slice(0, separators)), recordKey.slice(separators + 1));
        for (const record of records.get(recordKey)!) {
          s.insertRecord.run(id, record.event.settledAt, record.event.kind, record.variant, record.event.rate,
            record.event.rawTime ?? null, record.event.timeMappingEvidence ?? null, record.event.intervalHours,
            record.event.status, record.event.evidence, record.firstSeenAt, record.confirmedAt, record.confirmedCutoff,
            record.restored ? 1 : 0);
        }
      }
      for (const recordKey of previous?.records.keys() ?? []) {
        if (next.records.has(recordKey)) continue;
        const separators = recordKey.lastIndexOf(':');
        s.deleteRecords.run(id, Number(recordKey.slice(0, separators)), recordKey.slice(separators + 1));
      }
      if (previous?.revisions !== next.revisions) {
        s.deleteRevisions.run(id);
        rows.revisions.forEach((revision, seq) => s.insertRevision.run(id, seq, revision.settledAt, revision.kind,
          JSON.stringify(revision.from), revision.to, revision.adoptedAt));
      }
      if (previous?.ranges !== next.ranges) {
        s.deleteRanges.run(id);
        for (const range of rows.covered) s.insertRange.run(id, 'covered', range.start, range.end);
        for (const range of rows.confirmed) s.insertRange.run(id, 'confirmed', range.start, range.end);
      }
      if (previous?.gaps !== next.gaps) {
        s.deleteGaps.run(id);
        for (const gap of rows.gaps) s.insertGap.run(id, gap.settledAt, gap.before, gap.after, gap.foundAt, gap.triedAt, gap.attempts);
      }
      db!.exec('COMMIT');
      saved.set(key, { id, rows });
    } catch (err) {
      db!.exec('ROLLBACK');
      throw err;
    }
  }

  async function write(state: PersistedHistory): Promise<void> {
    if (!loaded) throw new Error('history-cache-not-loaded');
    if (!db) throw new Error('history-cache-unavailable');
    const keys = new Set(state.snapshot.legs.keys());
    const pause = yielder();
    for (const key of keys) {
      if (!db) throw new Error('history-cache-closed');
      writeLeg(key, encodeLeg(state.snapshot.legs.get(key)!));
      await pause();
    }
    for (const [key, leg] of [...saved]) {
      if (keys.has(key)) continue;
      if (!db) throw new Error('history-cache-closed');
      db.exec('BEGIN');
      try {
        for (const statement of sql!.deleteLeg) statement.run(leg.id);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
      saved.delete(key);
      await pause();
    }
    if (!db) throw new Error('history-cache-closed');
    const { id, cutoff, publishedAt } = state.snapshot;
    sql!.setMeta.run(JSON.stringify({ id, cutoff, publishedAt, savedAt: Date.now() }));
  }

  return {
    load,
    save(state) {
      if (closed) return Promise.reject(new Error('history-cache-closed'));
      busy += 1;
      const run = chain.then(() => write(state));
      chain = run.catch(() => undefined).finally(() => {
        busy -= 1;
        if (closed && !busy) disconnect();
      });
      return run;
    },
    close() {
      closed = true;
      if (!busy) disconnect();
    },
  };
}

const groupRecords = (rows: LegRows['records']): Map<string, LegRows['records']> => {
  const out = new Map<string, LegRows['records']>();
  for (const row of rows) {
    const key = `${row.event.settledAt}:${row.event.kind}`;
    const list = out.get(key) ?? [];
    list.push(row);
    out.set(key, list);
  }
  return out;
};

/** What a leg writes, in comparable form: unchanged sections are not rewritten. */
function sections(rows: LegRows): Section {
  return {
    header: JSON.stringify([rows.cutoff, rows.body, rows.head, rows.review, rows.background]),
    records: new Map([...groupRecords(rows.records)].map(([key, list]) => [key, JSON.stringify(list)])),
    revisions: JSON.stringify(rows.revisions),
    ranges: JSON.stringify([...rows.covered, ...rows.confirmed]),
    gaps: JSON.stringify(rows.gaps),
  };
}

const sameSections = (a: Section, b: Section): boolean => a.header === b.header && a.revisions === b.revisions
  && a.ranges === b.ranges && a.gaps === b.gaps && a.records.size === b.records.size
  && [...a.records].every(([key, json]) => b.records.get(key) === json);
