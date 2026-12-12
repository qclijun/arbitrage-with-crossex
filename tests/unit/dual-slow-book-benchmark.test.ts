import { describe, expect, it } from 'vitest';
import { runDualSlowBookBenchmark } from '../bench/dual-slow-book-latency';

describe('offline dual-slow-book latency benchmark', () => {
  it('produces repeatable baseline-vs-fix measurements showing fill-to-hedge bounded by fast-poll cadence', async () => {
    const cfg = {
      makerBookDelayMs: 1_800,
      hedgeBookDelayMs: 1_800,
      fastPollMs: 150,
      orderReadDelayMs: 15,
      hedgeCreateDelayMs: 20,
      fillOffsetsMs: [50, 200, 450, 800, 1_200],
    };
    const r1 = await runDualSlowBookBenchmark(cfg);
    const r2 = await runDualSlowBookBenchmark(cfg);

    expect(r1).toEqual(r2);
    expect(r1.pass).toBe(true);
    expect(r1.fix.mode).toBe('nonblocking-dual');
    expect(r1.fix.samples).toHaveLength(5);

    const boundMs = cfg.fastPollMs + 2 * cfg.orderReadDelayMs + cfg.hedgeCreateDelayMs;
    expect(boundMs).toBe(200);
    expect(r1.fix.maxFillToHedgeMs).toBeLessThanOrEqual(boundMs);
    expect(r1.fix.maxSyncTickWallMs).toBeLessThanOrEqual(50);

    for (const s of r1.fix.samples) {
      expect(s.concurrentDualBookInFlight).toBe(true);
      expect(s.hedgedBeforeBooksReturned).toBe(true);
      expect(s.interleavedOrderPolls).toBeGreaterThanOrEqual(1);
      expect(s.makerBookPendingTicks).toBeGreaterThanOrEqual(1);
      expect(s.fillToHedgeMs).toBeLessThanOrEqual(boundMs);
      expect(s.maxSyncTickWallMs).toBeLessThanOrEqual(50);
    }

    expect(r1.baselineBlockingMaker.mode).toBe('baseline-blocking-maker');
    for (const s of r1.baselineBlockingMaker.samples) {
      expect(s.hedgedBeforeBooksReturned).toBe(false);
      expect(s.interleavedOrderPolls).toBe(0);
    }
    expect(r1.baselineBlockingMaker.p50FillToHedgeMs).toBeGreaterThanOrEqual(1_000);
    expect(r1.baselineBlockingMaker.maxSyncTickWallMs).toBeGreaterThanOrEqual(1_800);

    expect(r1.baselineBlockingBoth.mode).toBe('baseline-blocking-both');
    expect(r1.baselineBlockingBoth.p50FillToHedgeMs).toBeGreaterThanOrEqual(2_800);
    expect(r1.baselineBlockingBoth.maxSyncTickWallMs).toBeGreaterThanOrEqual(3_600);
  });

  it('keeps fix fill-to-hedge bounded when both public books stall for 3,000 ms', async () => {
    const cfg = {
      makerBookDelayMs: 3_000,
      hedgeBookDelayMs: 3_000,
      fastPollMs: 150,
      orderReadDelayMs: 15,
      hedgeCreateDelayMs: 20,
      fillOffsetsMs: [100, 600, 1_500],
    };
    const r = await runDualSlowBookBenchmark(cfg);
    expect(r.pass).toBe(true);
    expect(r.fix.maxFillToHedgeMs).toBeLessThanOrEqual(200);
    expect(r.baselineBlockingMaker.p50FillToHedgeMs).toBeGreaterThanOrEqual(2_000);
    expect(r.baselineBlockingBoth.p50FillToHedgeMs).toBeGreaterThanOrEqual(5_000);
  });
});
