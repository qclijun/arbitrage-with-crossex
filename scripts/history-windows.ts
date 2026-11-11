/**
 * Read-only export of every leg's 7/30/90/180/365-day window from a funding
 * history cache, for reconciling the evaluation before and after a model change
 * (.scratch/funding-history-records/issues/07-reconciliation.md). The cache is
 * backed up to a temporary file first: loading discards a cache it cannot read.
 *
 *   yarn tsx scripts/history-windows.ts <funding-history.sqlite> [cutoffMs] > windows.json
 *
 * `cutoffMs` pins every leg to the baseline snapshot's cutoff. Reconciliation
 * needs both sides evaluated on the same settlements; the migrated cache keeps
 * growing, so exporting it at its current cutoff would compare different data.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { openFundingHistoryStore } from '../src/server/funding/history-store';
import { recordEvidence } from '../src/core/funding/history-cache';
import { evaluateFundingLeg, HISTORY_DAYS } from '../src/core/funding/history';

const file = process.argv[2];
const pinned = process.argv[3] === undefined ? null : Number(process.argv[3]);
if (!file || (pinned !== null && !Number.isSafeInteger(pinned))) {
  console.error('usage: yarn tsx scripts/history-windows.ts <funding-history.sqlite> [cutoffMs]');
  process.exit(2);
}

async function main(): Promise<void> {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-windows-'));
try {
  const source = new DatabaseSync(path.resolve(file), { readOnly: true });
  const copy = path.join(dir, 'funding-history.sqlite');
  await backup(source, copy);
  source.close();
  const store = openFundingHistoryStore(copy);
  const loaded = await store.load();
  store.close();
  if (loaded.outcome !== 'restored') throw new Error(`cache ${loaded.outcome}`);
  const { snapshot, savedAt } = loaded.state;
  const cutoff = pinned ?? snapshot.cutoff;
  const legs = [...snapshot.legs.values()].sort((a, b) =>
    `${a.leg.venue}:${a.leg.contractId}`.localeCompare(`${b.leg.venue}:${b.leg.contractId}`));
  const out = {
    snapshotCutoff: cutoff, savedAt,
    legs: legs.map((cached) => ({
      venue: cached.leg.venue, contractId: cached.leg.contractId,
      windows: Object.fromEntries(HISTORY_DAYS.map((days) => {
        const read = recordEvidence(cached, days, cutoff);
        const r = evaluateFundingLeg(read.leg, read.cutoff, days, Math.max(savedAt, read.cutoff));
        return [days, { cutoff: read.cutoff, coverage: r.coverage, total: r.total, annualized: r.annualized,
          reasons: r.reasons, verifiedAt: r.verifiedAt }];
      })),
    })),
  };
  console.log(JSON.stringify(out, null, 1));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
