/**
 * Per-day permanent attribution cache (ticket 04): an injected fake
 * collector plus a temp dataDir through app.inject() — real HTTP stays
 * blocked by the server-project setup. A completed Taipei day is persisted
 * only after the 1h grace with no coverage gaps; ranges then assemble
 * permanent days from disk without collecting them, across restarts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PeriodDump } from '../../scripts/attribute_period_core';
import { taipeiDateOfSec } from '../../scripts/attribute_period_daily';
import type { AttributionCollector } from '../../src/server/routes/attribution';
import { HOST, makeTestApp } from './helpers/gate-nock';

const DAY = 86_400;
/** 2026-12-16 12:00 Taipei. */
const NOON_DEC16 = Date.parse('2026-12-16T12:00:00+08:00') / 1000;
const secOf = (iso: string) => Date.parse(iso) / 1000;

interface FixtureOpts { gap?: string; truncated?: boolean; fundingBoost?: number }

function fixtureDump(fromSec: number, toSec: number, nowSec: number, opts: FixtureOpts = {}): PeriodDump {
  const hourly = (px: number): Array<[number, number]> => {
    const rows: Array<[number, number]> = [];
    for (let t = fromSec - 7200; t <= toSec + 7200; t += 3600) rows.push([t, px]);
    return rows;
  };
  const bookRows: PeriodDump['bookRows'] = [];
  const trades: PeriodDump['trades'] = [];
  // Running per-wallet balance so persisted days carry closingBalances
  // (a later single-day fill seeds its equity opening from them).
  const balMap = new Map<string, number>();
  const withBal = (row: Omit<PeriodDump['bookRows'][number], 'balance'>) => {
    const k = `${row.exchangeType}|${row.coin}`;
    const b = (balMap.get(k) ?? 0) + Number(row.change);
    balMap.set(k, b);
    return { ...row, balance: String(b) };
  };
  const ledger: PeriodDump['ledger'] = [
    { id: 'pre', marketAcc: `0x${'a'.repeat(40)}000002000001`, timeSec: fromSec - 3600, settlementToken: '0' },
  ];
  for (let s = fromSec; s < toSec; s += DAY) {
    const end = Math.min(s + DAY, toSec);
    const date = taipeiDateOfSec(end - 1);
    const dayNum = Number(date.slice(8, 10));
    const ms = (off: number) => String((s + off) * 1000);
    bookRows.push(
      withBal({ id: `f-${date}`, statementType: 'FUNDING_FEE', exchangeType: 'HYPERLIQUID', coin: 'USDC', change: String(dayNum + (opts.fundingBoost ?? 0)), createTime: ms(3600) }),
      withBal({ id: `t-${date}`, statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-6', createTime: ms(7200) }),
      withBal({ id: `i-${date}`, statementType: 'INTEREST_ISOLATED', exchangeType: 'CROSSEX', coin: 'USDT', change: '-1', createTime: ms(10_800) }),
    );
    trades.push(
      { transactionId: `b-${date}`, symbol: 'GATE_FUTURE_BTC_USDT', side: 'BUY', qty: 0.1, price: 60_000, feeUsd: 3, rpnlUsd: 0, atMs: (s + 7200) * 1000 },
      { transactionId: `s-${date}`, symbol: 'GATE_FUTURE_BTC_USDT', side: 'SELL', qty: 0.1, price: 59_000, feeUsd: 3, rpnlUsd: 0, atMs: (s + 7260) * 1000 },
    );
    ledger.push({ id: `st-${date}`, marketAcc: `0x${'a'.repeat(40)}000002000001`, timeSec: s + 5000, settlementToken: '0.01' });
  }
  return {
    version: 1,
    observedAt: nowSec,
    fromSec,
    toSec,
    bookRows,
    trades,
    positions: [],
    historyPositions: [],
    transfers: [],
    slices: [],
    slicesWithMovements: true,
    ledger,
    hourlyPrices: { ETH: hourly(2000), BTC: hourly(60_000) },
    spotNow: { ETH: 2100, BTC: 61_000 },
    borosBalanceNow: { ETH: 0, BTC: 0 },
    borosRateUpnlUsd: 0,
    truncation: { book: opts.truncated ?? false, trades: false },
    fetchNotes: opts.gap ? [opts.gap] : [],
  };
}

describe('per-day permanent attribution cache (ticket 04)', () => {
  let app: FastifyInstance | undefined;
  const dataDirs: string[] = [];
  const newDataDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-perm-'));
    dataDirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    await app?.close();
    app = undefined;
    for (const d of dataDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const permFile = (dataDir: string, date: string): string | null => {
    const found: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === `${date}.json`) found.push(p);
      }
    };
    walk(dataDir);
    return found[0] ?? null;
  };

  const makeApp = (dataDir: string, collect: AttributionCollector, nowMs: () => number) => {
    app = makeTestApp({ dataDir, attribution: { collect, now: nowMs, ttlMs: 0 } });
    return app;
  };
  const get = (url: string) => app!.inject({ method: 'GET', url, headers: HOST });

  it('persists a day only once its 1h grace has elapsed (inside grace → no file; at boundary → file)', async () => {
    const dataDir = newDataDir();
    const now = { sec: secOf('2026-12-15T00:59:59+08:00') };
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n));
    makeApp(dataDir, collect, () => now.sec * 1000);

    // Dec 14 ended at Taipei midnight; 00:59:59 is inside the 1h grace.
    const inside = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(inside.statusCode).toBe(200);
    expect(permFile(dataDir, '2026-12-14')).toBeNull();

    // Exactly 1h after the day completed: eligible and persisted.
    now.sec = secOf('2026-12-15T01:00:00+08:00');
    const past = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(past.statusCode).toBe(200);
    const file = permFile(dataDir, '2026-12-14');
    expect(file).not.toBeNull();
    if (process.platform !== 'win32') {
      expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    }
  });

  it('restart hit returns identical numbers without any collector call', async () => {
    const dataDir = newDataDir();
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const first = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(first.statusCode).toBe(200);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(permFile(dataDir, '2026-12-14')).not.toBeNull();
    expect(permFile(dataDir, '2026-12-15')).not.toBeNull();
    const firstData = first.json().data;
    await app!.close();

    const collect2 = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n, { fundingBoost: 100 }));
    makeApp(dataDir, collect2, () => NOON_DEC16 * 1000);
    const second = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(second.statusCode).toBe(200);
    expect(collect2).not.toHaveBeenCalled();
    expect(second.json().data.days).toEqual(firstData.days);
    expect(second.json().data.totals).toEqual(firstData.totals);
    expect(second.json().data.gaps).toEqual([]);
  });

  it('a gap day is never persisted, keeps verbatim gaps, and recollects next time', async () => {
    const dataDir = newDataDir();
    const gap = 'CrossEx 账户流水触及分页上限，区间统计可能不完整';
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n, { gap }));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.gaps).toContain(gap);
    expect(res.json().data.complete).toBe(false);
    expect(permFile(dataDir, '2026-12-14')).toBeNull();
    expect(permFile(dataDir, '2026-12-15')).toBeNull();

    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('a truncated collection is never persisted', async () => {
    const dataDir = newDataDir();
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n, { truncated: true }));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.complete).toBe(false);
    expect(permFile(dataDir, '2026-12-14')).toBeNull();
    expect(permFile(dataDir, '2026-12-15')).toBeNull();
  });

  it('the partial today is never persisted while yesterday is', async () => {
    const dataDir = newDataDir();
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const res = await get('/api/attribution/daily?from=2026-12-15&to=2026-12-16');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.days[1].partial).toBe(true);
    expect(permFile(dataDir, '2026-12-15')).not.toBeNull();
    expect(permFile(dataDir, '2026-12-16')).toBeNull();
  });

  it('fresh=1 bypasses the permanent file and overwrites it (restatement correction)', async () => {
    const dataDir = newDataDir();
    const opts: FixtureOpts = {};
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n, opts));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const first = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(first.json().data.days[0].funding.usd).toBe(14);
    expect(collect).toHaveBeenCalledTimes(1);

    // Venue restates the day: a plain request still serves the permanent file…
    opts.fundingBoost = 5;
    const cached = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(cached.json().data.days[0].funding.usd).toBe(14);
    expect(collect).toHaveBeenCalledTimes(1);

    // …fresh=1 recollects and overwrites the permanent file.
    const fresh = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14&fresh=1');
    expect(fresh.json().data.days[0].funding.usd).toBe(19);
    expect(collect).toHaveBeenCalledTimes(2);

    const after = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(after.json().data.days[0].funding.usd).toBe(19);
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('fresh=1 recollection returning unclean deletes the existing permanent file (stale must not resurrect)', async () => {
    const dataDir = newDataDir();
    const opts: FixtureOpts = {};
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n, opts));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(permFile(dataDir, '2026-12-14')).not.toBeNull();
    expect(collect).toHaveBeenCalledTimes(1);

    // The forced recollection comes back with a coverage gap: the day is no
    // longer clean, so its permanent file must be deleted — otherwise the
    // next plain request would resurrect the stale clean numbers.
    const gap = 'CrossEx 账户流水触及分页上限，区间统计可能不完整';
    opts.gap = gap;
    const fresh = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14&fresh=1');
    expect(fresh.json().data.gaps).toContain(gap);
    expect(fresh.json().data.complete).toBe(false);
    expect(permFile(dataDir, '2026-12-14')).toBeNull();

    const after = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(after.json().data.gaps).toContain(gap);
    expect(collect).toHaveBeenCalledTimes(3);
  });

  it('assembles a mixed range: permanent middle day from disk, neighbours collected as single-day runs', async () => {
    const dataDir = newDataDir();
    const collect = vi.fn(async (f: number, t: number, n: number) => fixtureDump(f, t, n));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    const single = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(single.statusCode).toBe(200);
    const permanentDay14 = single.json().data.days[0];
    expect(collect).toHaveBeenCalledTimes(1);

    const res = await get('/api/attribution/daily?from=2026-12-13&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    // Only the missing days were collected, each as its own contiguous run.
    expect(collect).toHaveBeenCalledTimes(3);
    expect(collect.mock.calls[1].slice(0, 2)).toEqual([
      secOf('2026-12-13T00:00:00+08:00'), secOf('2026-12-14T00:00:00+08:00'),
    ]);
    expect(collect.mock.calls[2].slice(0, 2)).toEqual([
      secOf('2026-12-15T00:00:00+08:00'), secOf('2026-12-16T00:00:00+08:00'),
    ]);

    const data = res.json().data;
    expect(data.days.map((d: { date: string }) => d.date)).toEqual(['2026-12-13', '2026-12-14', '2026-12-15']);
    expect(data.days[1]).toEqual(permanentDay14);
    expect(data.days[0].funding.usd).toBe(13);
    expect(data.days[2].funding.usd).toBe(15);
    expect(data.totals.core.netUsd).toBeCloseTo(
      data.days.reduce((a: number, d: { netUsd: number }) => a + d.netUsd, 0), 6);
    expect(data.complete).toBe(true);
  });

  it('concurrent same-range requests still coalesce onto one collection of the missing run', async () => {
    const dataDir = newDataDir();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gated = false;
    const collect = vi.fn(async (f: number, t: number, n: number) => {
      if (gated) await gate;
      return fixtureDump(f, t, n);
    });
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    // Persist Dec 14 first.
    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(collect).toHaveBeenCalledTimes(1);

    gated = true;
    const pending = Promise.all([
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
    ]);
    await new Promise((r) => setTimeout(r, 50));
    release();
    const results = await pending;
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    // Exactly one extra collection: the missing Dec 15 run.
    expect(collect).toHaveBeenCalledTimes(2);
    expect(collect.mock.calls[1].slice(0, 2)).toEqual([
      secOf('2026-12-15T00:00:00+08:00'), secOf('2026-12-16T00:00:00+08:00'),
    ]);
  });

  it('fills a single missing day narrowly, seeding opening balances from the previous day closing', async () => {
    const dataDir = newDataDir();
    const collect = vi.fn(async (f: number, t: number, n: number, _o?: unknown) => fixtureDump(f, t, n));
    makeApp(dataDir, collect, () => NOON_DEC16 * 1000);

    // Persist Dec 14 as a single day; its file records closing balances.
    const d14 = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-14');
    expect(d14.statusCode).toBe(200);
    const parsed14 = JSON.parse(fs.readFileSync(permFile(dataDir, '2026-12-14')!, 'utf8'));
    expect(Array.isArray(parsed14.closingBalances)).toBe(true);
    expect(parsed14.closingBalances.length).toBeGreaterThan(0);
    expect(collect).toHaveBeenCalledTimes(1);

    // Dec 14 permanent, Dec 15 missing single day → narrow fill.
    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    expect(collect).toHaveBeenCalledTimes(2);
    const call = collect.mock.calls[1];
    expect(call[0]).toBe(secOf('2026-12-15T00:00:00+08:00'));
    expect(call[1]).toBe(secOf('2026-12-16T00:00:00+08:00'));
    const opts = call[3] as { bookLookbackMs?: number; openingBalances?: unknown };
    expect(opts).toMatchObject({ bookLookbackMs: 0 });
    expect(opts.openingBalances).toEqual(parsed14.closingBalances);

    const data = res.json().data;
    expect(data.complete).toBe(true);
    expect(data.partial).toBe(false);
    expect(data.days[1].funding.usd).toBe(15);

    // Dec 15 also persisted with closing balances, so the chain continues.
    const parsed15 = JSON.parse(fs.readFileSync(permFile(dataDir, '2026-12-15')!, 'utf8'));
    expect(parsed15.closingBalances.length).toBeGreaterThan(0);
  });
});
