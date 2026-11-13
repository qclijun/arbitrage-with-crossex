/**
 * `book-samples.sqlite` beside the ledger: one top-of-book sample per venue,
 * coin and minute, for the entry-spread median. A rebuildable cache outside
 * the ledger's version, migrations and backups; losing it only costs history.
 */
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Level } from '../../../core/funding/scenario';
import { restrictToOwner } from '../../secretFile';
import type { BookSample } from './median';

export const SAMPLE_LEVELS = 5;

export interface SampleRow { venue: string; base: string; bids: Level[]; asks: Level[] }

export interface BookSampleStore {
  record(minute: number, rows: SampleRow[]): void;
  /** Samples after `sinceMinute`, oldest first. */
  read(venue: string, base: string, sinceMinute: number): BookSample[];
  earliest(venue: string, base: string): number | null;
  /** Drops every sample older than `beforeMinute`. */
  prune(beforeMinute: number): void;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  venue TEXT NOT NULL, base TEXT NOT NULL, minute INTEGER NOT NULL, bids TEXT NOT NULL, asks TEXT NOT NULL,
  PRIMARY KEY (venue, base, minute)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS samples_minute ON samples (minute);`;

export function openBookSampleStore(file: string): BookSampleStore {
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  restrictToOwner(file);
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; ${SCHEMA}`);
    for (const side of [`${file}-wal`, `${file}-shm`]) if (fs.existsSync(side)) restrictToOwner(side);
  } catch (err) {
    db.close();
    throw err;
  }
  const insert = db.prepare('INSERT OR REPLACE INTO samples (venue, base, minute, bids, asks) VALUES (?, ?, ?, ?, ?)');
  const select = db.prepare('SELECT minute, bids, asks FROM samples WHERE venue = ? AND base = ? AND minute > ? ORDER BY minute');
  const oldest = db.prepare('SELECT min(minute) AS minute FROM samples WHERE venue = ? AND base = ?');
  const remove = db.prepare('DELETE FROM samples WHERE minute < ?');
  const top = (levels: Level[]) => JSON.stringify(levels.slice(0, SAMPLE_LEVELS));
  return {
    record(minute, rows) {
      db.exec('BEGIN');
      try {
        for (const r of rows) insert.run(r.venue, r.base, minute, top(r.bids), top(r.asks));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    read(venue, base, sinceMinute) {
      return (select.all(venue, base, sinceMinute) as Array<{ minute: number; bids: string; asks: string }>)
        .map((r) => ({ minute: r.minute, bids: JSON.parse(r.bids) as Level[], asks: JSON.parse(r.asks) as Level[] }));
    },
    earliest(venue, base) {
      return (oldest.get(venue, base) as { minute: number | null }).minute;
    },
    prune(beforeMinute) {
      remove.run(beforeMinute);
    },
    close() {
      db.close();
    },
  };
}
