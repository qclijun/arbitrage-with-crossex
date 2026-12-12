/**
 * `book-samples.sqlite` beside the ledger: one top-of-book sample per contract
 * (venue, coin, quote) and minute, for the entry-spread median. A rebuildable
 * cache outside the ledger's version, migrations and backups; losing it only
 * costs history.
 */
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PRIMARY_QUOTE } from '../../../core/funding/primary-quote';
import type { Level } from '../../../core/funding/scenario';
import { restrictToOwner } from '../../secretFile';
import type { BookSample } from './median';

export const SAMPLE_LEVELS = 5;

export interface SampleRow { venue: string; base: string; quote: string; bids: Level[]; asks: Level[] }

export interface BookSampleStore {
  record(minute: number, rows: SampleRow[]): void;
  /** One contract's samples after `sinceMinute`, oldest first; a venue's quotes never stand in for each other. */
  read(venue: string, base: string, quote: string, sinceMinute: number): BookSample[];
  /** Drops every sample older than `beforeMinute`. */
  prune(beforeMinute: number): void;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  venue TEXT NOT NULL, base TEXT NOT NULL, quote TEXT NOT NULL, minute INTEGER NOT NULL, bids TEXT NOT NULL, asks TEXT NOT NULL,
  PRIMARY KEY (venue, base, quote, minute)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS samples_minute ON samples (minute);`;

/** Files written before the quote column kept one contract per venue, at its primary quote:
 * rebuild the table with that quote so the kept history still counts. */
function addQuoteColumn(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(samples)').all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some((c) => c.name === 'quote')) return;
  const quoteOf = Object.entries(PRIMARY_QUOTE).map(([venue, quote]) => `WHEN '${venue}' THEN '${quote}'`).join(' ');
  db.exec('BEGIN');
  try {
    db.exec(`ALTER TABLE samples RENAME TO samples_unquoted; DROP INDEX IF EXISTS samples_minute; ${SCHEMA}
      INSERT INTO samples (venue, base, quote, minute, bids, asks)
        SELECT venue, base, CASE venue ${quoteOf} ELSE 'USDT' END, minute, bids, asks FROM samples_unquoted;
      DROP TABLE samples_unquoted;`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function openBookSampleStore(file: string): BookSampleStore {
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  restrictToOwner(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    addQuoteColumn(db);
    db.exec(SCHEMA);
    for (const side of [`${file}-wal`, `${file}-shm`]) if (fs.existsSync(side)) restrictToOwner(side);
  } catch (err) {
    db.close();
    throw err;
  }
  const insert = db.prepare('INSERT OR REPLACE INTO samples (venue, base, quote, minute, bids, asks) VALUES (?, ?, ?, ?, ?, ?)');
  const select = db.prepare('SELECT minute, bids, asks FROM samples WHERE venue = ? AND base = ? AND quote = ? AND minute > ? ORDER BY minute');
  const remove = db.prepare('DELETE FROM samples WHERE minute < ?');
  const top = (levels: Level[]) => JSON.stringify(levels.slice(0, SAMPLE_LEVELS));
  return {
    record(minute, rows) {
      db.exec('BEGIN');
      try {
        for (const r of rows) insert.run(r.venue, r.base, r.quote, minute, top(r.bids), top(r.asks));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    read(venue, base, quote, sinceMinute) {
      return (select.all(venue, base, quote, sinceMinute) as Array<{ minute: number; bids: string; asks: string }>)
        .map((r) => ({ minute: r.minute, bids: JSON.parse(r.bids) as Level[], asks: JSON.parse(r.asks) as Level[] }));
    },
    prune(beforeMinute) {
      remove.run(beforeMinute);
    },
    close() {
      db.close();
    },
  };
}
