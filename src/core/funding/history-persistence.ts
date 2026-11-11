/**
 * What the funding history cache keeps across a restart: the last published
 * snapshot, its legs' records included. It is rebuildable evidence, not a
 * system of record. Restored records keep their original timestamps and are
 * marked `restored`, so they are shown but never fresh until this process reads
 * them again. The port is implemented outside core; core never touches the filesystem.
 */
import type { CachedHistoryLeg, HistorySnapshot } from './history-cache';

export interface PersistedHistory {
  snapshot: { id: string; cutoff: number; publishedAt: number; legs: ReadonlyMap<string, CachedHistoryLeg> };
}

export type HistoryLoad =
  | { outcome: 'restored'; state: PersistedHistory & { savedAt: number } }
  | { outcome: 'empty' }
  /** The whole cache was unusable and has been deleted; nothing of it is trusted. */
  | { outcome: 'discarded'; reason: string }
  /** The cache file cannot be opened or rebuilt; the terminal runs without it. */
  | { outcome: 'unavailable'; reason: string };

export interface HistoryPersistence {
  load(): Promise<HistoryLoad>;
  /** Writes what changed since the last save; each leg commits on its own. */
  save(state: PersistedHistory): Promise<void>;
  close(): void;
}

/** What a save writes: published snapshots and their legs are never mutated, so no copy is needed. */
export function captureHistory(snapshot: HistorySnapshot): PersistedHistory {
  return { snapshot: { id: snapshot.id, cutoff: snapshot.cutoff, publishedAt: snapshot.publishedAt, legs: snapshot.legs } };
}

/** The startup snapshot: a distinct ID, so nothing issued before the restart can match it. */
export function restoredSnapshot(state: PersistedHistory & { savedAt: number }): HistorySnapshot & { restored: { savedAt: number } } {
  return { id: `fh-restored-${state.snapshot.id}`, cutoff: state.snapshot.cutoff, publishedAt: state.snapshot.publishedAt,
    legs: state.snapshot.legs, restored: { savedAt: state.savedAt } };
}
