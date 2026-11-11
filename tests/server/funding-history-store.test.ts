import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { HISTORY_CACHE_FORMAT, openFundingHistoryStore } from '../../src/server/funding/history-store';
import { userVersionOf, writeV1File } from '../helpers/funding-history-v1';
import { D, H } from '../helpers/funding-history-stub';
import { legKey, type CachedHistoryLeg } from '../../src/core/funding/history-cache';
import { appendRead, RECORD_RETENTION_MS, recordsFromReads } from '../../src/core/funding/history-records';
import type { FundingHistoryLeg, SettledFundingEvent } from '../../src/core/funding/history';
import type { HistoryGap } from '../../src/core/funding/history-due';
import type { PersistedHistory } from '../../src/core/funding/history-persistence';

const CUTOFF = Date.UTC(2026, 9, 31, 12);

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-store-')); file = path.join(dir, 'funding-history.sqlite'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const event = (settledAt: number, rate: string, extra: Partial<SettledFundingEvent> = {}): SettledFundingEvent => ({
  settledAt, rate, intervalHours: 8, status: 'settled', kind: 'regular', evidence: `GET /fundingRate?end=${settledAt - (settledAt % D)}#hash`, ...extra });

function read(venue: string, contractId: string, opts: { start: number; verifiedAt: number; events: SettledFundingEvent[] }): FundingHistoryLeg {
  return {
    venue, contractId,
    cadence: { basis: 'inferred', intervals: [8], samples: opts.events.length },
    source: { kind: 'settled-history', api: '/fapi/v1/fundingRate', version: 'official-v1', status: 'verified' },
    observedAt: opts.verifiedAt - 2_000, verifiedAt: opts.verifiedAt,
    lastAttempt: { at: opts.verifiedAt + 600_000, outcome: 'error', reason: 'budget-exhausted', detail: 'Error: boom' },
    listing: { at: 0, evidence: `${venue}/${contractId}/listing`, kind: 'listed-by' },
    pages: { complete: true, rangeStart: opts.start, rangeEnd: CUTOFF, termination: 'all-segments-done',
      pages: [{ request: 'GET /fundingRate', firstAt: opts.start + 8 * H, lastAt: CUTOFF, count: opts.events.length, cursor: null, rawHash: 'hash' }] },
    rules: [{ from: 0, until: CUTOFF + D, everyHours: 8, anchor: 0, evidence: 'inferred-cadence-v1' }],
    events: opts.events,
  };
}

const series = (start: number, end: number, rate = '0.0001') => {
  const out: SettledFundingEvent[] = [];
  for (let t = start + 8 * H; t <= end; t += 8 * H) out.push(event(t, rate));
  return out;
};

const leg = (key: string, reads: Array<{ cutoff: number; leg: FundingHistoryLeg }>): CachedHistoryLeg => {
  const records = recordsFromReads(reads, false);
  const newest = reads.at(-1)!.leg;
  return { cutoff: records.head!.cutoff, leg: { ...newest, events: [], pages: { ...newest.pages, complete: false } }, records };
};

const keyOf = (venue: string, contractId: string) => legKey({ venue, contractId });
const BINANCE = keyOf('BINANCE', 'BTCUSDT');
const HYPERLIQUID = keyOf('HYPERLIQUID', 'BTC');

function world(): PersistedHistory {
  const binanceEvents = [...series(CUTOFF - 30 * D, CUTOFF),
    // A revised settlement kept beside the original, and a special one sharing a timestamp.
    event(CUTOFF - 8 * H, '0.0002'), event(CUTOFF - 8 * H, '0.00005', { kind: 'special' })];
  const binance = leg('binance', [
    { cutoff: CUTOFF, leg: read('BINANCE', 'BTCUSDT', { start: CUTOFF - 365 * D, verifiedAt: CUTOFF + 65_000, events: series(CUTOFF - 365 * D, CUTOFF) }) },
    { cutoff: CUTOFF, leg: read('BINANCE', 'BTCUSDT', { start: CUTOFF - 30 * D, verifiedAt: CUTOFF + 70_000, events: binanceEvents }) }]);
  const hlEvents = series(CUTOFF - 20 * D, CUTOFF).map((e) => ({ ...e, intervalHours: 1, rawTime: e.settledAt + 37,
    timeMappingEvidence: 'hl-time-mapping-v1;processing-skew<=999ms' }));
  const hlOld = CUTOFF - 3 * H;
  const old = read('HYPERLIQUID', 'BTC', { start: hlOld - 90 * D, verifiedAt: hlOld + 200_000, events: series(hlOld - 90 * D, hlOld) });
  const hyperliquid = leg('hl', [{ cutoff: hlOld, leg: { ...old, pages: { ...old.pages, rangeEnd: hlOld } } },
    { cutoff: CUTOFF, leg: { ...read('HYPERLIQUID', 'BTC', { start: CUTOFF - 20 * D, verifiedAt: CUTOFF + 61_000, events: hlEvents }), cadence: undefined } }]);
  binance.gaps = [{ settledAt: CUTOFF - 40 * D, before: CUTOFF - 40 * D - 8 * H, after: CUTOFF - 40 * D + 8 * H,
    foundAt: CUTOFF + 71_000, triedAt: CUTOFF + 72_000, attempts: 2 }];
  binance.review = { at: CUTOFF + 73_000, end: CUTOFF - 100 * D };
  binance.background = { at: CUTOFF + 74_000, reason: 'rate-limited', detail: '429' };
  hyperliquid.review = { at: hlOld + 200_000, end: null };
  return {
    snapshot: { id: `fh-${CUTOFF}-${CUTOFF + 60_000}-9`, cutoff: CUTOFF, publishedAt: CUTOFF + 75_000,
      legs: new Map([[BINANCE, binance], [HYPERLIQUID, hyperliquid]]) },
  };
}

/** What a restart must keep of a leg: description, ranges, head, every record variant, revisions, gaps and read state. */
const kept = (cached: CachedHistoryLeg) => ({
  cutoff: cached.cutoff, leg: { ...cached.leg, restored: undefined },
  covered: cached.records.covered, confirmed: cached.records.confirmed,
  head: { ...cached.records.head!, restored: undefined },
  records: [...cached.records.records.entries()].map(([key, variants]) => [key, variants.map((r) => ({
    event: { ...r.event, evidence: r.event.evidence }, firstSeenAt: r.firstSeenAt, confirmedAt: r.confirmedAt,
    confirmedCutoff: r.confirmedCutoff, restored: r.restored === true }))]).sort(),
  revisions: cached.records.revisions,
  gaps: cached.gaps ?? null, review: cached.review ?? null, background: cached.background ?? null,
});
const keptAll = (state: PersistedHistory) => new Map([...state.snapshot.legs].map(([key, cached]) => [key, kept(cached)]));

async function reopen() {
  const store = openFundingHistoryStore(file);
  try { return await store.load(); } finally { store.close(); }
}

it('restores the saved snapshot with every record, variant, revision, gap and read state, only the head restored', async () => {
  const state = world();
  const store = openFundingHistoryStore(file);
  expect(await store.load()).toEqual({ outcome: 'empty' });
  await store.save(state);
  store.close();
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(loaded.state.savedAt).toEqual(expect.any(Number));
  expect({ ...loaded.state.snapshot, legs: undefined }).toEqual({ ...state.snapshot, legs: undefined });
  expect(keptAll(loaded.state)).toEqual(keptAll(state));
  for (const cached of loaded.state.snapshot.legs.values()) {
    expect(cached.records.head!.restored).toBe(true);
    expect(cached.records.confirmed.length).toBeGreaterThan(0);
  }
  const binance = loaded.state.snapshot.legs.get(BINANCE)!;
  expect(binance.records.records.get(`${CUTOFF - 8 * H}:regular`)!.map((r) => r.event.rate).sort()).toEqual(['0.0001', '0.0002']);
  expect(binance.gaps).toEqual(world().snapshot.legs.get(BINANCE)!.gaps);
});

it('keeps a revision trace and its adopted value across a restart', async () => {
  const base = series(CUTOFF - 30 * D, CUTOFF);
  const changed = base.map((e) => (e.settledAt === CUTOFF - 8 * H ? { ...e, rate: '0.0002' } : e));
  const leg0 = read('BINANCE', 'BTCUSDT', { start: CUTOFF - 30 * D, verifiedAt: CUTOFF + 65_000, events: base });
  const revised = appendRead(appendRead(
    recordsFromReads([{ cutoff: CUTOFF, leg: leg0 }], false),
    { cutoff: CUTOFF, leg: { ...leg0, verifiedAt: CUTOFF + 70_000, events: changed } }, false),
  { cutoff: CUTOFF, leg: { ...leg0, verifiedAt: CUTOFF + 75_000, events: changed } }, false);
  expect(revised.revisions).toHaveLength(1);
  const cached: CachedHistoryLeg = { cutoff: CUTOFF, leg: { ...leg0, events: [], pages: { ...leg0.pages, complete: false } }, records: revised };
  const store = openFundingHistoryStore(file);
  await store.load();
  await store.save({ snapshot: { id: 'fh-revision', cutoff: CUTOFF, publishedAt: CUTOFF + 80_000, legs: new Map([[BINANCE, cached]]) } });
  store.close();
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const back = loaded.state.snapshot.legs.get(BINANCE)!;
  expect(back.records.revisions).toEqual(revised.revisions);
  expect(back.records.records.get(`${CUTOFF - 8 * H}:regular`)!.map((r) => r.event.rate)).toEqual(['0.0002']);
});

it('keeps the file equal to the latest state across saves: grown records, dropped legs, re-saved restored records', async () => {
  const first = world();
  let store = openFundingHistoryStore(file);
  await store.load();
  await store.save(first);
  const hl = first.snapshot.legs.get(HYPERLIQUID)!;
  const next = read('HYPERLIQUID', 'BTC', { start: CUTOFF - D, verifiedAt: CUTOFF + H + 70_000, events: series(CUTOFF - D, CUTOFF + H, '-0.0001') });
  const grown = appendRead(hl.records, { cutoff: CUTOFF + H, leg: { ...next, pages: { ...next.pages, rangeEnd: CUTOFF + H } } }, false);
  const second: PersistedHistory = { snapshot: { id: 'fh-next', cutoff: CUTOFF + H, publishedAt: CUTOFF + H + 80_000,
    legs: new Map([[HYPERLIQUID, { ...hl, cutoff: CUTOFF + H, records: grown }]]) } };
  await store.save(second);
  store.close();
  let loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(loaded.state.snapshot.legs.has(BINANCE)).toBe(false);
  expect(keptAll(loaded.state)).toEqual(keptAll(second));

  // A restart that changes nothing, then saves its restored state again, must read back the same.
  store = openFundingHistoryStore(file);
  const again = await store.load();
  if (again.outcome !== 'restored') throw new Error(again.outcome);
  await store.save(again.state);
  store.close();
  loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(keptAll(loaded.state)).toEqual(keptAll(again.state));
});

it('drops records older than 366 days on save, with their ranges, revisions and gaps, and keeps the 365-day window complete', async () => {
  const cached = world().snapshot.legs.get(BINANCE)!;
  const old = event(CUTOFF - RECORD_RETENTION_MS - 4 * D, '0.0007', { evidence: 'GET /old#hash' });
  const records = {
    ...cached.records,
    records: new Map([...cached.records.records, [`${old.settledAt}:regular`, [{ event: old, firstSeenAt: old.settledAt,
      confirmedAt: old.settledAt + 1_000, confirmedCutoff: old.settledAt + H }]]]),
    covered: [{ start: old.settledAt - D, end: CUTOFF }],
    confirmed: [{ start: old.settledAt - D, end: CUTOFF }],
    revisions: [{ settledAt: old.settledAt, kind: 'regular' as const, from: ['0.0001'], to: '0.0007', adoptedAt: CUTOFF }],
  };
  const stale: CachedHistoryLeg = { ...cached, records, gaps: [...(cached.gaps ?? []),
    { settledAt: old.settledAt, before: old.settledAt - 8 * H, after: old.settledAt + 8 * H, foundAt: CUTOFF, triedAt: null, attempts: 0 }] };
  const store = openFundingHistoryStore(file);
  await store.load();
  await store.save({ snapshot: { id: 'fh-stale', cutoff: CUTOFF, publishedAt: CUTOFF, legs: new Map([[BINANCE, stale]]) } });
  store.close();
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const back = loaded.state.snapshot.legs.get(BINANCE)!;
  expect(back.records.records.has(`${old.settledAt}:regular`)).toBe(false);
  expect(back.records.revisions).toEqual([]);
  expect(back.gaps?.map((gap) => gap.settledAt)).not.toContain(old.settledAt);
  expect(back.records.covered[0]!.start).toBe(CUTOFF - RECORD_RETENTION_MS);
  // The longest window still has all of its settlements behind it.
  expect(back.records.records.size).toBeGreaterThan(300);
});

it('migrates a format-1 file: settlements become restored records and the file is rebuilt as records', async () => {
  const cutoff = CUTOFF;
  const binance = read('BINANCE', 'BTCUSDT', { start: cutoff - 30 * D, verifiedAt: cutoff + 65_000, events: series(cutoff - 30 * D, cutoff) });
  const hyperliquid = read('HYPERLIQUID', 'BTC', { start: cutoff - 20 * D, verifiedAt: cutoff + 61_000,
    events: series(cutoff - 20 * D, cutoff).map((e) => ({ ...e, intervalHours: 1 })) });
  writeV1File(file, [binance, hyperliquid], cutoff);

  const store = openFundingHistoryStore(file);
  const loaded = await store.load();
  store.close();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(loaded.state.snapshot).toMatchObject({ id: 'fh-v1', cutoff, publishedAt: cutoff + 70_000 });
  expect(loaded.state.snapshot.legs.size).toBe(2);
  for (const cached of loaded.state.snapshot.legs.values()) {
    expect(cached.records.head!.restored).toBe(true);
    expect(cached.records.confirmed).toEqual([]);
    expect([...cached.records.records.values()].flat().every((r) => r.restored === true)).toBe(true);
  }
  const kept = loaded.state.snapshot.legs.get(BINANCE)!;
  expect(kept.records.records.get(`${cutoff - 8 * H}:regular`)).toMatchObject([{ event: { rate: '0.0001' } }]);
  expect(kept.leg.source).toMatchObject({ status: 'verified', version: 'official-v1' });

  // The file itself is now format 2, and reads back the same state.
  expect(userVersionOf(file)).toBe(HISTORY_CACHE_FORMAT);
  const again = await reopen();
  if (again.outcome !== 'restored') throw new Error(again.outcome);
  expect(keptAll(again.state)).toEqual(keptAll(loaded.state));
});

it('drops a format-1 leg that only had a backfill progress row', async () => {
  const cutoff = CUTOFF;
  const binance = read('BINANCE', 'BTCUSDT', { start: cutoff - 30 * D, verifiedAt: cutoff + 65_000, events: series(cutoff - 30 * D, cutoff) });
  writeV1File(file, [binance], cutoff, { progressOnly: [{ venue: 'LIGHTER', contractId: 'ETH' }] });
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect([...loaded.state.snapshot.legs.keys()]).toEqual([BINANCE]);
});

it.each([
  ['an unknown slot', "UPDATE reads SET slot = 'mystery' WHERE slot = 'leg'", /unknown slot/],
  ['a settlement pointing past its evidence list', "UPDATE settlements SET evidence = 99 WHERE slot LIKE 'records:%'", /settlement/],
  ['an unreadable read body', "UPDATE reads SET body = '{' WHERE slot = 'leg'", /leg is not JSON/],
])('discards a format-1 file with %s instead of importing part of it', async (_name, sql, reason) => {
  writeV1File(file, [read('BINANCE', 'BTCUSDT', { start: CUTOFF - 30 * D, verifiedAt: CUTOFF + 65_000,
    events: series(CUTOFF - 30 * D, CUTOFF) })], CUTOFF);
  tamper(sql);
  await expectDiscardedThenUsable(reason);
});

it('reports unavailable, and does not delete anything, when the file cannot be opened', async () => {
  fs.mkdirSync(file);
  const store = openFundingHistoryStore(file);
  const result = await store.load();
  store.close();
  expect(result).toMatchObject({ outcome: 'unavailable' });
  expect(fs.statSync(file).isDirectory()).toBe(true);
});

it('rebuilds an empty format-1 file and can save into it', async () => {
  // A cache opened but never saved: the old schema exists, no snapshot does.
  writeV1File(file, [], CUTOFF);
  tamper('DELETE FROM meta');
  const store = openFundingHistoryStore(file);
  expect(await store.load()).toEqual({ outcome: 'empty' });
  await store.save(world());
  store.close();
  expect(userVersionOf(file)).toBe(HISTORY_CACHE_FORMAT);
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(keptAll(loaded.state)).toEqual(keptAll(world()));
});

it('discards a cache written in another format version, whole', async () => {
  await saved();
  tamper(`PRAGMA user_version = ${HISTORY_CACHE_FORMAT + 1}`);
  await expectDiscardedThenUsable(new RegExp(`format version ${HISTORY_CACHE_FORMAT + 1}`));
});

it('discards a file that is not a database', async () => {
  fs.writeFileSync(file, 'not a database at all, just bytes '.repeat(200));
  await expectDiscardedThenUsable(/./);
});

const damaged: Array<[string, string, RegExp]> = [
  ['an unreadable leg body', "UPDATE legs SET body = '{' WHERE contract_id = 'BTCUSDT'", /body is not JSON/],
  ['a record with a non-integer time', "UPDATE records SET settled_at = 'soon' WHERE settled_at = (SELECT max(settled_at) FROM records)", /record time/],
  ['a record with an unknown kind', "UPDATE records SET kind = 'mystery' WHERE kind = 'special'", /record kind/],
  ['a record with an unknown status', "UPDATE records SET status = 'pending'", /record status/],
  ['a record with no evidence', "UPDATE records SET evidence = ''", /record evidence/],
  ['a record confirmed before it was first seen', 'UPDATE records SET confirmed_at = first_seen_at - 1', /record confirmation/],
  ['a restored flag that is not 0 or 1', 'UPDATE records SET restored = 2', /record confirmation/],
  ['records without their head', "UPDATE legs SET head = NULL WHERE contract_id = 'BTC'", /records without a head/],
  ['a head whose cutoff differs from its leg', 'UPDATE legs SET cutoff = cutoff + 3600000', /head cutoff/],
  ['a leg read for another contract', "UPDATE legs SET contract_id = 'ETH' WHERE contract_id = 'BTC'", /identity/],
  ['a range of an unknown kind', "UPDATE ranges SET kind = 'mystery' WHERE kind = 'confirmed'", /range kind/],
  ['an inverted range', 'UPDATE ranges SET "end" = "start"', /ranges/],
  ['a gap with negative attempts', 'UPDATE gaps SET attempts = -1', /gap/],
  ['a missing snapshot record', 'DELETE FROM meta', /snapshot metadata missing/],
];
it.each(damaged)('discards everything, not just the bad leg, on %s', async (_name, sql, reason) => {
  await saved();
  tamper(sql);
  await expectDiscardedThenUsable(reason);
});

async function saved(state = world()) {
  const store = openFundingHistoryStore(file);
  await store.load();
  await store.save(state);
  store.close();
}

function tamper(sql: string) {
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
}


async function expectDiscardedThenUsable(reason: RegExp) {
  const store = openFundingHistoryStore(file);
  const result = await store.load();
  expect(result).toEqual({ outcome: 'discarded', reason: expect.stringMatching(reason) });
  // Rebuilt from nothing: the next save and restart work on a clean file.
  await store.save(world());
  store.close();
  expect((await reopen()).outcome).toBe('restored');
  expect(userVersionOf(file)).toBe(HISTORY_CACHE_FORMAT);
}

it.skipIf(process.platform === 'win32')('keeps the cache and its WAL files owner-only, even over a group-readable file', async () => {
  const old = process.umask(0o002);
  try {
    fs.writeFileSync(file, '', { mode: 0o644 });
    await saved();
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      if (fs.existsSync(f)) expect((fs.statSync(f).mode & 0o777).toString(8), f).toBe('600');
    }
  } finally { process.umask(old); }
});
