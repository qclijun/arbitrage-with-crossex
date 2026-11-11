import { describe, expect, it } from 'vitest';
import { appendRead, EMPTY_RECORDS, missingSettlements, recordsFromReads, recordsLeg, RECORD_RETENTION_MS, type LegRecords } from '../../src/core/funding/history-records';
import { recordEvidence } from '../../src/core/funding/history-cache';
import { evaluateFundingLeg, type FundingHistoryLeg, type HistoryDays } from '../../src/core/funding/history';
import { CUTOFF as C, NOW, historyLeg } from '../helpers/funding-ranking-fixture';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const full = historyLeg('BINANCE', 'BTCUSDT', (t) => `0.000${t % 7 + 1}`);

/** A complete read of (start, end] made at `cutoff`, verified at `at`. */
function slice(start: number, end: number, cutoff: number, at: number, leg = full): { cutoff: number; leg: FundingHistoryLeg } {
  return { cutoff, leg: { ...leg, observedAt: at, verifiedAt: at, events: leg.events.filter((e) => e.settledAt > start && e.settledAt <= end),
    pages: { ...leg.pages, rangeStart: start, rangeEnd: end, pages: [{ ...leg.pages.pages[0]!, request: `read ${start}-${end}@${at}` }] } } };
}

const fold = (reads: Array<{ cutoff: number; leg: FundingHistoryLeg }>) => reads.reduce<LegRecords>((t, r) => appendRead(t, r), EMPTY_RECORDS);
const evaluate = (table: LegRecords, days: HistoryDays, cutoff = C) => {
  const read = recordsLeg(full, table, cutoff);
  return evaluateFundingLeg(read.leg, read.cutoff, days, cutoff + 10 * M);
};

describe('settlement records', () => {
  it('proves a 90-day window from three reads at three cutoffs, with the same total as one read', () => {
    const table = fold([slice(C - 90 * D, C - 60 * D, C - 60 * D, C - 60 * D + M), slice(C - 60 * D, C - 30 * D, C - 30 * D, C - 30 * D + M),
      slice(C - 30 * D, C, C, C + M)]);
    const once = evaluateFundingLeg(full, C, 90, NOW);
    expect(evaluate(table, 90)).toMatchObject({ coverage: 'complete', fresh: true, total: once.total, annualized: once.annualized });
    expect(table.covered).toEqual([{ start: C - 90 * D, end: C }]);
  });

  it('leaves a gap between reads unproven', () => {
    const table = fold([slice(C - 90 * D, C - 61 * D, C - 61 * D, C - 61 * D + M), slice(C - 60 * D, C, C, C + M)]);
    expect(evaluate(table, 30)).toMatchObject({ coverage: 'complete' });
    expect(evaluate(table, 90).coverage).toBe('unknown');
    expect(evaluate(table, 90).reasons).toContain('page-incomplete');
  });

  it('holds a changed rate as a conflict until two independent reads return it alone', () => {
    const t = C - 3 * D;
    const changed = { ...full, events: full.events.map((e) => (e.settledAt === t ? { ...e, rate: '0.9' } : e)) };
    const base = fold([slice(C - 30 * D, C, C, C + M)]);
    const once = appendRead(base, slice(C - 7 * D, C, C, C + 2 * M, changed));
    expect(evaluate(once, 7)).toMatchObject({ coverage: 'unknown', reasons: ['settlement-conflict'] });
    // The same read again is not independent.
    expect(evaluate(appendRead(once, slice(C - 7 * D, C, C, C + 2 * M, changed)), 7)).toMatchObject({ coverage: 'unknown' });
    const twice = appendRead(once, slice(C - 7 * D, C, C, C + 3 * M, changed));
    const old = full.events.find((e) => e.settledAt === t)!.rate;
    expect(twice.revisions).toEqual([{ settledAt: t, kind: 'regular', from: [old], to: '0.9', adoptedAt: C + 3 * M }]);
    expect(twice.records.get(`${t}:regular`)).toHaveLength(1);
    expect(evaluate(twice, 7)).toMatchObject({ coverage: 'complete' });
    // A read returning the old value in between breaks the streak.
    const back = appendRead(appendRead(once, slice(C - 7 * D, C, C, C + 3 * M)), slice(C - 7 * D, C, C, C + 4 * M, changed));
    expect(evaluate(back, 7)).toMatchObject({ coverage: 'unknown', reasons: ['settlement-conflict'] });
  });

  it('keeps 366 days before the newest cutoff, and the year stays complete', () => {
    const old = { ...full, events: [{ ...full.events[0]!, settledAt: C - 370 * D, evidence: 'old' }, ...full.events] };
    const table = fold([slice(C - 400 * D, C - 300 * D, C - 300 * D, C - 300 * D + M, old), slice(C - 300 * D, C, C, C + M)]);
    expect(table.records.has(`${C - 370 * D}:regular`)).toBe(false);
    expect(table.covered).toEqual([{ start: C - RECORD_RETENTION_MS, end: C }]);
    expect(evaluate(table, 365)).toMatchObject({ coverage: 'complete' });
  });

  it('reaches a later cutoff only while its records confirm the newest settlement', () => {
    const table = fold([slice(C - 30 * D, C, C, C + M)]);
    expect(recordsLeg(full, table, C + 3 * H)).toMatchObject({ cutoff: C + 3 * H,
      leg: { settlementProof: { settledAt: C, confirmedAt: C + M } } });
    expect(evaluate(table, 30, C + 3 * H)).toMatchObject({ coverage: 'complete', fresh: true });
    // The 08:00 settlement is due and no read returned it: the leg stops at its newest read.
    expect(recordsLeg(full, table, C + 8 * H)).toMatchObject({ cutoff: C, leg: { settlementProof: null } });
    expect(evaluate(table, 30, C + 8 * H)).toMatchObject({ coverage: 'complete', fresh: false });
    // A rule that reaches further still cannot prove a settlement the records do not hold.
    const stale = recordsLeg({ ...full, rules: [{ ...full.rules[0]!, until: C + 9 * H }] }, table, C + 8 * H);
    expect(stale).toMatchObject({ cutoff: C, leg: { settlementProof: null } });
  });

  it('does not reach a cutoff on a record only a restored read returned', () => {
    const read = slice(C - 30 * D, C, C, C + M);
    const table = appendRead(EMPTY_RECORDS, { ...read, leg: { ...read.leg, restored: true } });
    expect(recordsLeg(full, table, C)).toMatchObject({ cutoff: C, leg: { restored: true, settlementProof: null } });
    expect(evaluate(table, 30, C)).toMatchObject({ coverage: 'complete', fresh: false });
  });

  it('marks only windows reaching restored records as restored', () => {
    const recent = slice(C - 7 * D, C, C, C + 2 * M).leg;
    const restored = { ...slice(C - 365 * D, C, C, C + M).leg, restored: true as const };
    const cached = { cutoff: C, leg: recent, records: recordsFromReads([{ cutoff: C, leg: recent }, { cutoff: C, leg: restored }]) };
    expect(recordEvidence(cached, 7, C).leg.restored).toBeUndefined();
    expect(recordEvidence(cached, 90, C).leg.restored).toBe(true);
    expect(evaluateFundingLeg(recordEvidence(cached, 90, C).leg, C, 90, NOW)).toMatchObject({ coverage: 'complete', fresh: false });
  });

  it('ignores a read that is not proven complete', () => {
    const partial = slice(C - 30 * D, C, C, C + M);
    expect(appendRead(EMPTY_RECORDS, { ...partial, leg: { ...partial.leg, pages: { ...partial.leg.pages, complete: false } } })).toBe(EMPTY_RECORDS);
    expect(appendRead(EMPTY_RECORDS, { ...partial, leg: { ...partial.leg, verifiedAt: null } })).toBe(EMPTY_RECORDS);
  });
});

describe('missing settlements', () => {
  const gap = C - 10 * D;
  const table = fold([slice(C - 30 * D, C, C, C + M, historyLeg('BINANCE', 'BTCUSDT', () => '0.0001', { drop: gap }))]);

  it('lists the expected settlements the records lack, only inside proven ranges, with their neighbours', () => {
    expect(missingSettlements(table, full.rules)).toEqual([{ settledAt: gap, before: gap - 8 * H, after: gap + 8 * H }]);
  });

  it('follows the cadence segments: settlements a rule no longer expects are not missing', () => {
    const fourHourly = [{ ...full.rules[0]!, until: C - 20 * D }, { from: C - 20 * D, until: C + H, everyHours: 4, anchor: 0, evidence: 'x' }];
    const missing = missingSettlements(table, fourHourly).map((m) => m.settledAt);
    expect(missing).toHaveLength(20 * 3 + 1);
    expect(missing).toContain(gap);
    expect(missing).toContain(C - 4 * H);
    expect(missingSettlements(table, [])).toEqual([]);
  });
});
