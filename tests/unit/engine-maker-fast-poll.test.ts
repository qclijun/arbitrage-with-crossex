import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands, startLoop } from '../../src/engine/loop';
import { A_CONTRACT, mkWorld } from './engine-sim';

// D: while a maker is OPEN, idle passes are paced at FAST_TICK_MS (150ms)
// instead of TICK_MS (1000ms). Passes are counted over virtual time.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

async function run(makerFastPoll: boolean | undefined, makerFastPollMs?: number) {
  const w = mkWorld({ deadlineInMs: null });
  const passes = vi.spyOn(w.store, 'listPairs');
  const abort = new AbortController();
  const loop = startLoop({ ...w.deps, clock: { now: () => Date.now() }, makerFastPoll, makerFastPollMs }, { signal: abort.signal });
  await vi.advanceTimersByTimeAsync(500); // first pass places the maker; it stays OPEN
  expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
  const count = async (ms: number) => {
    const before = passes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ms);
    return passes.mock.calls.length - before;
  };
  return { w, loop, abort, count };
}

it('paces idle passes at the fast interval only while a maker is OPEN, then restores', async () => {
  const { w, loop, abort, count } = await run(true);
  expect(await count(3_000)).toBeGreaterThanOrEqual(15);
  commands.stop(w.store, w.pairId); // cancels the maker; the deal finishes
  loop.wake();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
  expect(await count(3_000)).toBeLessThanOrEqual(4);
  abort.abort();
});

it.each([false, undefined])('keeps the original interval when the switch is %s', async (flag) => {
  const { abort, count } = await run(flag);
  expect(await count(3_000)).toBeLessThanOrEqual(4);
  abort.abort();
});

it('uses the configured makerFastPollMs while a maker is OPEN', async () => {
  const { abort, count } = await run(true, 500);
  const n = await count(3_000);
  expect(n).toBeGreaterThanOrEqual(5);
  expect(n).toBeLessThanOrEqual(7);
  abort.abort();
});
