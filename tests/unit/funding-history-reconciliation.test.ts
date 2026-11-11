/**
 * Ticket 07: prove the records model evaluates the same cache as the model it
 * replaced. `before-frozen` is the pre-change evaluator (worktree at `e8ba065`)
 * and `after` is the records model, both run on one frozen copy of the live v1
 * cache; see `.scratch/funding-history-records/reconciliation-2026-11-11.md`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DAYS = ['7', '30', '90', '180', '365'] as const;
type Days = (typeof DAYS)[number];
type Coverage = 'complete' | 'partial' | 'unknown' | 'unsupported';

interface Window {
  cutoff: number;
  coverage: Coverage;
  total: string | null;
  annualized: string | null;
  reasons: string[];
  verifiedAt: number | null;
}
interface Leg { venue: string; contractId: string; windows: Record<Days, Window> }
interface Archive { snapshotCutoff: number; savedAt: number; legs: Leg[] }

const archive = (name: string): Archive => JSON.parse(readFileSync(new URL(
  `../../.scratch/funding-history-records/reconciliation/${name}`, import.meta.url), 'utf8')) as Archive;

const legKey = (leg: Leg) => `${leg.venue}:${leg.contractId}`;
const windowKey = (leg: Leg, days: Days) => `${legKey(leg)}:${days}`;

/**
 * One-sided windows that are understood, by window key. Empty because the
 * frozen pair is complete on all 175 windows. A regenerated archive that turns
 * one side UNKNOWN must add its explanation here, and to the report.
 */
const explainedOneSided: Record<string, string> = {};

describe('funding history reconciliation', () => {
  const before = archive('2026-11-11-before-frozen.json');
  const after = archive('2026-11-11-after.json');

  it('exports the same legs and windows from the same frozen cache', () => {
    expect(after.snapshotCutoff).toBe(before.snapshotCutoff);
    expect(before.legs).toHaveLength(35);
    expect(after.legs.map(legKey).sort()).toEqual(before.legs.map(legKey).sort());
  });

  it('matches totals and annualized rates on every window both call complete', () => {
    let compared = 0;
    const unexplained: string[] = [];
    for (const leg of before.legs) {
      const afterLeg = after.legs.find((candidate) => legKey(candidate) === legKey(leg));
      expect(afterLeg).toBeDefined();
      for (const days of DAYS) {
        const old = leg.windows[days];
        const next = afterLeg!.windows[days];
        if (old.coverage === 'complete' && next.coverage === 'complete') {
          // One object so a failure names the window and shows both sides.
          expect({ cutoff: next.cutoff, total: next.total, annualized: next.annualized })
            .toEqual({ cutoff: old.cutoff, total: old.total, annualized: old.annualized });
          compared += 1;
        } else if (old.coverage !== next.coverage) {
          const key = windowKey(leg, days);
          if (!explainedOneSided[key]) {
            unexplained.push(`${key}: ${old.coverage} -> ${next.coverage} (${next.reasons.join(', ') || 'no reasons'})`);
          }
        }
      }
    }
    expect(unexplained).toEqual([]);
    expect(compared).toBe(35 * DAYS.length);
  });
});
