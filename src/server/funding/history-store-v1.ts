/**
 * Reading a format-1 funding history cache (reads, and the settlements each
 * returned), only to migrate it. Every imported settlement is marked restored:
 * the new format keeps records, so nothing old is trusted as re-proved. A leg
 * still on its first backfill has nothing proven and starts over.
 */
import type { DatabaseSync } from 'node:sqlite';
import { legKey, type CachedHistoryLeg } from '../../core/funding/history-cache';
import { recordsFromReads } from '../../core/funding/history-records';
import type { SettledFundingEvent } from '../../core/funding/history';
import {
  CorruptHistoryCache, decodeSnapshot, decodeStrings, decodeV1Event, decodeV1Read,
  type ReadRow, type ReadSettlementRow,
} from './history-store-codec';

export type V1Load = { outcome: 'empty' }
  | { outcome: 'restored'; snapshot: { id: string; cutoff: number; publishedAt: number }; legs: Map<string, CachedHistoryLeg> };

export async function readV1(db: DatabaseSync, pause: () => Promise<void>): Promise<V1Load> {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'snapshot'").get() as { value: string } | undefined;
  const rows = db.prepare('SELECT * FROM legs ORDER BY id').all() as unknown as Array<{ id: number; venue: string;
    contract_id: string; cutoff: number | null }>;
  if (!meta && !rows.length) return { outcome: 'empty' };
  const { savedAt: _savedAt, ...snapshot } = decodeSnapshot(meta);
  const reads = db.prepare('SELECT * FROM reads WHERE leg_id = ?');
  const settlements = db.prepare('SELECT * FROM settlements WHERE leg_id = ? ORDER BY slot, seq');
  const legs = new Map<string, CachedHistoryLeg>();
  for (const row of rows) {
    const what = `${row.venue}/${row.contract_id}`;
    const events = new Map<string, SettledFundingEvent[]>();
    const dictionaries = new Map((reads.all(row.id) as unknown as ReadRow[])
      .map((read) => [read.slot, decodeStrings(read.strings, `${what} ${read.slot}`)]));
    for (const settlement of settlements.all(row.id) as unknown as ReadSettlementRow[]) {
      const dictionary = dictionaries.get(settlement.slot);
      if (!dictionary) throw new CorruptHistoryCache(`${what} ${settlement.slot} settlements without a read`);
      const list = events.get(settlement.slot) ?? [];
      list.push(decodeV1Event(settlement, dictionary, `${what} ${settlement.slot}`));
      events.set(settlement.slot, list);
    }
    let leg: CachedHistoryLeg['leg'] | undefined;
    const proven: Array<{ cutoff: number; leg: CachedHistoryLeg['leg'] }> = [];
    for (const read of reads.all(row.id) as unknown as ReadRow[]) {
      if (!Number.isSafeInteger(read.cutoff)) throw new CorruptHistoryCache(`${what} ${read.slot} cutoff`);
      // A backfill job from before the records model: its finished ranges are already reads.
      if (read.slot === 'progress') continue;
      if (read.slot !== 'leg' && read.slot !== 'wider' && !/^(retained|records|restored):\d+$/.test(read.slot)) {
        throw new CorruptHistoryCache(`${what} unknown slot ${read.slot}`);
      }
      const decoded = decodeV1Read(read.body, events.get(read.slot) ?? [], row.venue, row.contract_id, `${what} ${read.slot}`);
      if (read.slot === 'leg') leg = decoded;
      proven.push({ cutoff: read.cutoff, leg: decoded });
    }
    if (!leg && proven.length === 0) continue;
    if (!leg || !Number.isSafeInteger(row.cutoff)) throw new CorruptHistoryCache(`${what} reads`);
    const records = recordsFromReads(proven, leg.cadence?.basis !== 'inferred');
    const { restored: _restored, ...described } = leg;
    legs.set(legKey({ venue: row.venue, contractId: row.contract_id }), {
      cutoff: records.head?.cutoff ?? row.cutoff!,
      leg: { ...described, events: [], pages: { ...leg.pages, complete: false } },
      records,
    });
    await pause();
  }
  return { outcome: 'restored', snapshot, legs };
}
