/**
 * Write a format-1 funding history cache the way the previous release did, for
 * migration tests: a description read plus one range read per 30-day bucket, so
 * a leg holds both confirmed (`records:`) and unconfirmed (`restored:`) ranges.
 */
import { DatabaseSync } from 'node:sqlite';
import type { FundingHistoryLeg } from '../../src/core/funding/history';

export const userVersionOf = (target: string): number => {
  const db = new DatabaseSync(target);
  try { return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { db.close(); }
};

export function writeV1File(target: string, legs: FundingHistoryLeg[], cutoff: number,
  opts: { progressOnly?: Array<{ venue: string; contractId: string }> } = {}): void {
  const db = new DatabaseSync(target);
  db.exec(`PRAGMA user_version = 1;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE legs (id INTEGER PRIMARY KEY, venue TEXT NOT NULL, contract_id TEXT NOT NULL, cutoff INTEGER,
      backfill TEXT, backfilled INTEGER, UNIQUE (venue, contract_id));
    CREATE TABLE reads (leg_id INTEGER NOT NULL, slot TEXT NOT NULL, cutoff INTEGER NOT NULL, observed_at INTEGER,
      verified_at INTEGER, body TEXT NOT NULL, strings TEXT NOT NULL, PRIMARY KEY (leg_id, slot)) WITHOUT ROWID;
    CREATE TABLE settlements (leg_id INTEGER NOT NULL, slot TEXT NOT NULL, seq INTEGER NOT NULL, settled_at INTEGER NOT NULL,
      raw_time INTEGER, rate TEXT NOT NULL, interval_hours INTEGER, status TEXT NOT NULL, kind TEXT NOT NULL,
      evidence INTEGER NOT NULL, time_mapping_evidence INTEGER, PRIMARY KEY (leg_id, slot, seq)) WITHOUT ROWID;
    INSERT INTO meta VALUES ('snapshot', '${JSON.stringify({ id: 'fh-v1', cutoff, publishedAt: cutoff + 70_000, savedAt: cutoff + 80_000 })}');`);
  const legRow = db.prepare('INSERT INTO legs (venue, contract_id, cutoff) VALUES (?, ?, ?) RETURNING id');
  const readRow = db.prepare('INSERT INTO reads VALUES (?, ?, ?, ?, ?, ?, ?)');
  const settlement = db.prepare('INSERT INTO settlements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const leg of legs) {
    const { id } = legRow.get(leg.venue, leg.contractId, cutoff) as { id: number };
    const start = leg.pages.rangeStart;
    readRow.run(id, 'leg', cutoff, leg.observedAt, leg.verifiedAt,
      JSON.stringify({ ...leg, events: [], pages: { ...leg.pages, complete: false } }), '[]');
    // The newest bucket is the one a cut round left unconfirmed.
    const buckets = 2;
    for (let index = 0; index < buckets; index += 1) {
      const from = start + Math.floor((cutoff - start) * index / buckets);
      const to = start + Math.floor((cutoff - start) * (index + 1) / buckets);
      const events = leg.events.filter((event) => event.settledAt > from && event.settledAt <= to);
      if (!events.length) continue;
      const slot = `${index < buckets - 1 ? 'records' : 'restored'}:${from}`;
      const texts = [...new Set(events.flatMap((e) => [e.evidence, e.timeMappingEvidence]).filter((t): t is string => !!t))];
      events.forEach((event, seq) => settlement.run(id, slot, seq, event.settledAt, event.rawTime ?? null, event.rate,
        event.intervalHours, event.status, event.kind, texts.indexOf(event.evidence),
        event.timeMappingEvidence === undefined ? null : texts.indexOf(event.timeMappingEvidence)));
      readRow.run(id, slot, cutoff, leg.observedAt, leg.verifiedAt, JSON.stringify({ ...leg, events: [],
        pages: { ...leg.pages, complete: true, rangeStart: from, rangeEnd: to, termination: 'range-done' } }), JSON.stringify(texts));
    }
  }
  for (const leg of opts.progressOnly ?? []) {
    const { id } = legRow.get(leg.venue, leg.contractId, null) as { id: number };
    readRow.run(id, 'progress', cutoff, null, null, '{}', '[]');
  }
  db.close();
}
