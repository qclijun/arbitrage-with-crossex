import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { openFundingHistoryStore } from '../../src/server/funding/history-store';
import { legKey, type CachedHistoryLeg } from '../../src/core/funding/history-cache';
import { appendRead, recordsFromReads } from '../../src/core/funding/history-records';
import type { FundingHistoryLeg, SettledFundingEvent } from '../../src/core/funding/history';
import type { PersistedHistory } from '../../src/core/funding/history-persistence';

const H = 3_600_000;
const D = 24 * H;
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
    lastAttempt: { at: opts.verifiedAt + 600_000, outcome: 'error', reason: 'budget-exhausted' },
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
  return {
    snapshot: { id: `fh-${CUTOFF}-${CUTOFF + 60_000}-9`, cutoff: CUTOFF, publishedAt: CUTOFF + 75_000,
      legs: new Map([[legKey({ venue: 'BINANCE', contractId: 'BTCUSDT' }), binance], [legKey({ venue: 'HYPERLIQUID', contractId: 'BTC' }), hyperliquid]]) },
  };
}

/** What a restart must keep of a leg: its description, proven and confirmed ranges and every record. */
const kept = (cached: CachedHistoryLeg) => ({
  cutoff: cached.cutoff, leg: { ...cached.leg, restored: undefined },
  covered: cached.records.covered, confirmed: cached.records.confirmed, head: { cutoff: cached.records.head!.cutoff, verifiedAt: cached.records.head!.verifiedAt },
  records: [...cached.records.records.values()].flat().map((r) => [r.event.settledAt, r.event.kind, r.event.rate, r.event.evidence,
    r.event.rawTime, r.event.timeMappingEvidence, r.event.intervalHours]).sort(),
});
const keptAll = (state: PersistedHistory) => new Map([...state.snapshot.legs].map(([key, cached]) => [key, kept(cached)]));

async function reopen() {
  const store = openFundingHistoryStore(file);
  try { return await store.load(); } finally { store.close(); }
}

it('restores the saved snapshot with every record, conflict and range at their original timestamps, only the head restored', async () => {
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
  const binance = loaded.state.snapshot.legs.get(legKey({ venue: 'BINANCE', contractId: 'BTCUSDT' }))!;
  expect(binance.records.records.get(`${CUTOFF - 8 * H}:regular`)!.map((r) => r.event.rate).sort()).toEqual(['0.0001', '0.0002']);
});

it('keeps the file equal to the latest state across saves: grown records, dropped legs, re-saved restored records', async () => {
  const first = world();
  let store = openFundingHistoryStore(file);
  await store.load();
  await store.save(first);
  const binanceKey = legKey({ venue: 'BINANCE', contractId: 'BTCUSDT' });
  const hlKey = legKey({ venue: 'HYPERLIQUID', contractId: 'BTC' });
  const hl = first.snapshot.legs.get(hlKey)!;
  const next = read('HYPERLIQUID', 'BTC', { start: CUTOFF - D, verifiedAt: CUTOFF + H + 70_000, events: series(CUTOFF - D, CUTOFF + H, '-0.0001') });
  const grown = appendRead(hl.records, { cutoff: CUTOFF + H, leg: { ...next, pages: { ...next.pages, rangeEnd: CUTOFF + H } } }, false);
  const second: PersistedHistory = { snapshot: { id: 'fh-next', cutoff: CUTOFF + H, publishedAt: CUTOFF + H + 80_000,
    legs: new Map([[hlKey, { ...hl, cutoff: CUTOFF + H, records: grown }]]) } };
  await store.save(second);
  store.close();
  let loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  expect(loaded.state.snapshot.legs.has(binanceKey)).toBe(false);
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

it('still loads a file from before the records model: retained reads count unconfirmed, a backfill job is dropped', async () => {
  await saved();
  tamper(`UPDATE reads SET slot = 'retained:0' WHERE slot = (SELECT min(slot) FROM reads WHERE slot LIKE 'records:%');
    UPDATE settlements SET slot = 'retained:0' WHERE slot = (SELECT min(slot) FROM settlements WHERE slot LIKE 'records:%');
    INSERT INTO reads SELECT leg_id, 'progress', cutoff, observed_at, verified_at, '{}', '[]' FROM reads WHERE slot = 'leg';
    INSERT INTO legs (venue, contract_id, cutoff) VALUES ('LIGHTER', 'ETH', NULL);
    INSERT INTO reads SELECT (SELECT id FROM legs WHERE venue = 'LIGHTER'), 'progress', cutoff, observed_at, verified_at, '{}', '[]'
      FROM reads WHERE slot = 'leg' LIMIT 1`);
  const loaded = await reopen();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  // A leg still on its first backfill has nothing proven: it is dropped, not the whole file.
  const unconfirmed = (m: ReturnType<typeof keptAll>) => new Map([...m].map(([k, v]) => [k, { ...v, confirmed: undefined }]));
  expect(unconfirmed(keptAll(loaded.state))).toEqual(unconfirmed(keptAll(world())));
  // The retained range comes back unconfirmed: its leg's oldest records wait for a confirming read.
  expect([...loaded.state.snapshot.legs.values()].some((c) => c.records.confirmed[0]?.start !== c.records.covered[0]!.start)).toBe(true);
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
}

it('discards a cache written in another format version, whole', async () => {
  await saved();
  tamper('PRAGMA user_version = 2');
  await expectDiscardedThenUsable(/format version 2/);
});

it('discards a file that is not a database', async () => {
  fs.writeFileSync(file, 'not a database at all, just bytes '.repeat(200));
  await expectDiscardedThenUsable(/./);
});

it.each([
  ['an unreadable read body', "UPDATE reads SET body = '{' WHERE slot = 'leg'", /leg is not JSON/],
  ['a settlement with a non-integer time', "UPDATE settlements SET settled_at = 'soon' WHERE seq = 0 AND slot LIKE 'records:%'", /settlement/],
  ['a settlement pointing past its evidence list', "UPDATE settlements SET evidence = 999 WHERE seq = 1 AND slot LIKE 'records:%'", /settlement/],
  ['a read for another contract', "UPDATE reads SET body = replace(body, '\"contractId\":\"BTC\"', '\"contractId\":\"ETH\"') WHERE slot = 'leg'", /identity/],
  ['a missing snapshot record', 'DELETE FROM meta', /snapshot metadata missing/],
  ['an unknown slot', "UPDATE reads SET slot = 'mystery' WHERE slot = 'leg'", /unknown slot/],
])('discards everything, not just the bad leg, on %s', async (_name, sql, reason) => {
  await saved();
  tamper(sql);
  await expectDiscardedThenUsable(reason);
});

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
