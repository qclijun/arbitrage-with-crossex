/**
 * Offline dual-slow-book latency benchmark (Ticket 03).
 * Runs unmodified startLoop/tickPair against identical slow public books on A & B
 * under deterministic virtual timers and compares baseline-vs-fix fill-to-hedge latency.
 *
 *   npx tsx tests/bench/dual-slow-book-latency.ts [--json] [--maker-book-ms 1800] [--hedge-book-ms 1800]
 */
import { pathToFileURL } from 'node:url';
import { fx } from '../../src/engine/fx';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import { startLoopScheduler } from '../../src/engine/loop-schedule';
import type { Action } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, assertInvariants, mkWorld } from '../unit/engine-sim';

export interface DualSlowBookConfig {
  makerBookDelayMs: number;
  hedgeBookDelayMs: number;
  fastPollMs: number;
  orderReadDelayMs: number;
  hedgeCreateDelayMs: number;
  fillOffsetsMs: number[];
}

export interface SampleMeasurement {
  fillOffsetMs: number;
  fillDiscoveryMs: number;
  fillToHedgeSubmitMs: number;
  fillToHedgeMs: number;
  maxSyncTickWallMs: number;
  interleavedOrderPolls: number;
  makerBookPendingTicks: number;
  concurrentDualBookInFlight: boolean;
  hedgedBeforeBooksReturned: boolean;
  ticks: number;
}

export interface ModeSummary {
  mode: 'baseline-blocking-both' | 'baseline-blocking-maker' | 'nonblocking-dual';
  samples: SampleMeasurement[];
  p50FillToHedgeMs: number;
  p95FillToHedgeMs: number;
  maxFillToHedgeMs: number;
  p50FillDiscoveryMs: number;
  maxFillDiscoveryMs: number;
  maxSyncTickWallMs: number;
}

export interface DualSlowBookReport {
  config: DualSlowBookConfig;
  boundMs: number;
  baselineBlockingBoth: ModeSummary;
  baselineBlockingMaker: ModeSummary;
  fix: ModeSummary;
  pass: boolean;
}

const FILL_QTY = '0.05';
const MAKER_TICK = '0.1';
const DEFAULT_CONFIG: DualSlowBookConfig = {
  makerBookDelayMs: 1_800,
  hedgeBookDelayMs: 1_800,
  fastPollMs: 150,
  orderReadDelayMs: 15,
  hedgeCreateDelayMs: 20,
  fillOffsetsMs: [50, 200, 450, 800, 1_200],
};

interface ScheduledTimer {
  id: number;
  at: number;
  fn: (...args: unknown[]) => void;
  args: unknown[];
}

async function withVirtualTimers<T>(startMs: number, run: (ctrl: {
  now: () => number;
  setNow: (ms: number) => void;
  stepNext: () => Promise<boolean>;
  flush: () => Promise<void>;
}) => Promise<T>): Promise<T> {
  if (virtualTimersActive) throw new Error('withVirtualTimers is not re-entrant');
  virtualTimersActive = true;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let now = startMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
  };
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
    const id = nextId++;
    const at = now + Math.max(0, Number(delay) || 0);
    timers.set(id, { id, at, fn, args });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout> | undefined) => {
    timers.delete(Number(handle));
  }) as typeof clearTimeout;
  const stepNext = async (): Promise<boolean> => {
    await flush();
    let earliest: ScheduledTimer | undefined;
    for (const item of timers.values()) {
      if (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id)) earliest = item;
    }
    if (!earliest) return false;
    timers.delete(earliest.id);
    if (earliest.at > now) now = earliest.at;
    earliest.fn(...earliest.args);
    await flush();
    return true;
  };
  try {
    return await run({ now: () => now, setNow: ms => { now = ms; }, stepNext, flush });
  } finally {
    virtualTimersActive = false;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

let virtualTimersActive = false;

type World = ReturnType<typeof mkWorld>;

function instrumentVenue(
  w: World,
  makerClientText: string,
  mode: ModeSummary['mode'],
  cfg: DualSlowBookConfig,
  now: () => number,
) {
  const origGetOrder = w.venue.getOrder.bind(w.venue);
  const origCreate = w.venue.create.bind(w.venue);
  const origBest = w.venue.bestQuote.bind(w.venue);
  const origTaker = w.venue.takerQuote.bind(w.venue);
  const state = {
    activeMakerBook: 0,
    activeHedgeBook: 0,
    makerDoneAt: Infinity,
    hedgeDoneAt: Infinity,
    concurrentDualBookInFlight: false,
    interleavedOrderPolls: 0,
    inMeasurementWindow: false,
    fillAt: null as number | null,
    discoveredAt: null as number | null,
    hedgeSubmitAt: null as number | null,
    hedgedAt: null as number | null,
    cachedBlockingMaker: null as string | null,
    cachedBlockingHedge: null as string | null,
  };

  const wrapMakerBook = async (contract: string, side: Parameters<typeof origBest>[1], tick: string) => {
    state.activeMakerBook++;
    if (state.activeHedgeBook > 0) state.concurrentDualBookInFlight = true;
    try {
      await delayVirtual(cfg.makerBookDelayMs);
      state.makerDoneAt = now();
      return await origBest(contract, side, tick);
    } finally { state.activeMakerBook--; }
  };
  const wrapHedgeBook = async (contract: string, side: Parameters<typeof origTaker>[1], qty: string) => {
    state.activeHedgeBook++;
    if (state.activeMakerBook > 0) state.concurrentDualBookInFlight = true;
    try {
      await delayVirtual(cfg.hedgeBookDelayMs);
      state.hedgeDoneAt = now();
      return await origTaker(contract, side, qty);
    } finally { state.activeHedgeBook--; }
  };

  w.venue.getOrder = async ref => {
    await delayVirtual(cfg.orderReadDelayMs);
    if (state.inMeasurementWindow && ref.clientText === makerClientText && (state.activeMakerBook > 0 || state.activeHedgeBook > 0)) {
      state.interleavedOrderPolls++;
    }
    const res = await origGetOrder(ref);
    if (state.fillAt !== null && state.discoveredAt === null && res.kind === 'found' && res.snapshot.cumQty !== '0') {
      state.discoveredAt = now();
    }
    return res;
  };
  w.venue.create = async req => {
    if (req.contract === B_CONTRACT && state.hedgeSubmitAt === null) state.hedgeSubmitAt = now();
    await delayVirtual(cfg.hedgeCreateDelayMs);
    const out = await origCreate(req);
    if (req.contract === B_CONTRACT && state.hedgedAt === null && out.kind === 'ok' && out.snapshot.cumQty === FILL_QTY) {
      state.hedgedAt = now();
    }
    return out;
  };
  w.venue.bestQuote = mode === 'nonblocking-dual'
    ? wrapMakerBook
    : async (...args) => state.cachedBlockingMaker ?? wrapMakerBook(...args);
  w.venue.takerQuote = mode === 'baseline-blocking-both'
    ? async (...args) => state.cachedBlockingHedge ?? wrapHedgeBook(...args)
    : wrapHedgeBook;

  return { state, wrapMakerBook, wrapHedgeBook };
}

const delayVirtual = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)];

async function runSample(mode: ModeSummary['mode'], cfg: DualSlowBookConfig, fillOffsetMs: number): Promise<SampleMeasurement> {
  return withVirtualTimers(1_000_000_000_000, async vt => {
    const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null, a: { tick: MAKER_TICK } });
    const abort = new AbortController();
    try {
      w.store.updatePair(w.pairId, { entryFloorBp: '-100' });
      const targetQty = w.store.getPair(w.pairId)!.targetQty;
      w.venue.books.set(A_CONTRACT, { bid: '2499.9', ask: '2500.1' });
      w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
      const clock = { now: vt.now };
      await tickPair({ ...w.deps, clock }, w.pairId);
      const maker = w.venue.liveOrder(A_CONTRACT)!;
      if (!maker) throw new Error('warm-up tick failed to place resting maker');

      vt.setNow(vt.now() + 1_000);
      const restStartAt = vt.now();
      const { state, wrapMakerBook, wrapHedgeBook } = instrumentVenue(w, maker.clientText, mode, cfg, vt.now);
      let makerBookPendingTicks = 0, maxSyncTickWallMs = 0, ticks = 0, blockingGateDone = false;

      setTimeout(() => {
        state.fillAt = vt.now();
        w.venue.fill(maker.clientText, FILL_QTY);
      }, fillOffsetMs);

      const tickWrapper = async (deps: LoopDeps, pairId: string): Promise<Action> => {
        const tickStart = vt.now();
        ticks++;
        state.inMeasurementWindow = true;
        if (!blockingGateDone && mode !== 'nonblocking-dual') {
          blockingGateDone = true;
          state.cachedBlockingMaker = await wrapMakerBook(A_CONTRACT, 'BUY', MAKER_TICK);
          if (mode === 'baseline-blocking-both') {
            state.cachedBlockingHedge = await wrapHedgeBook(B_CONTRACT, 'SELL', targetQty);
          }
          const action = await tickPair(deps, pairId);
          state.cachedBlockingMaker = null;
          state.cachedBlockingHedge = null;
          maxSyncTickWallMs = Math.max(maxSyncTickWallMs, vt.now() - tickStart);
          return action;
        }
        const action = await tickPair(deps, pairId);
        if (action.type === 'idle' && action.reason === 'waiting for maker book') makerBookPendingTicks++;
        maxSyncTickWallMs = Math.max(maxSyncTickWallMs, vt.now() - tickStart);
        return action;
      };

      const maxSimMs = Math.max(cfg.makerBookDelayMs + cfg.hedgeBookDelayMs + 5_000, 20_000);
      startLoopScheduler(
        { ...w.deps, clock, makerFastPoll: true, makerFastPollMs: cfg.fastPollMs },
        tickWrapper,
        { signal: abort.signal },
      );
      await vt.flush();
      while (state.hedgedAt === null && vt.now() - restStartAt < maxSimMs) {
        if (!(await vt.stepNext())) break;
      }
      abort.abort();
      await vt.flush();
      assertInvariants(w);
      const { aTrue, bTrue } = w.venue.truth();
      if (aTrue !== fx(FILL_QTY) || bTrue !== fx(FILL_QTY)) {
        throw new Error(`mode=${mode} offset=${fillOffsetMs}: unexpected truth a=${aTrue} b=${bTrue}`);
      }
      if (state.fillAt === null || state.discoveredAt === null || state.hedgeSubmitAt === null || state.hedgedAt === null) {
        throw new Error(`mode=${mode} offset=${fillOffsetMs}: incomplete timings`);
      }
      return {
        fillOffsetMs,
        fillDiscoveryMs: state.discoveredAt - state.fillAt,
        fillToHedgeSubmitMs: state.hedgeSubmitAt - state.fillAt,
        fillToHedgeMs: state.hedgedAt - state.fillAt,
        maxSyncTickWallMs,
        interleavedOrderPolls: state.interleavedOrderPolls,
        makerBookPendingTicks,
        concurrentDualBookInFlight: state.concurrentDualBookInFlight,
        hedgedBeforeBooksReturned: state.hedgedAt < state.makerDoneAt && state.hedgedAt < state.hedgeDoneAt,
        ticks,
      };
    } finally {
      abort.abort();
      w.store.close();
    }
  });
}

function summarize(mode: ModeSummary['mode'], samples: SampleMeasurement[]): ModeSummary {
  const f2h = samples.map(s => s.fillToHedgeMs);
  const disc = samples.map(s => s.fillDiscoveryMs);
  return {
    mode,
    samples,
    p50FillToHedgeMs: percentile(f2h, 0.5),
    p95FillToHedgeMs: percentile(f2h, 0.95),
    maxFillToHedgeMs: Math.max(...f2h),
    p50FillDiscoveryMs: percentile(disc, 0.5),
    maxFillDiscoveryMs: Math.max(...disc),
    maxSyncTickWallMs: Math.max(...samples.map(s => s.maxSyncTickWallMs)),
  };
}

export async function runDualSlowBookBenchmark(overrides: Partial<DualSlowBookConfig> = {}): Promise<DualSlowBookReport> {
  const config: DualSlowBookConfig = { ...DEFAULT_CONFIG, ...overrides };
  const boundMs = config.fastPollMs + 2 * config.orderReadDelayMs + config.hedgeCreateDelayMs;
  const runMode = async (mode: ModeSummary['mode']) => {
    const samples: SampleMeasurement[] = [];
    for (const offset of config.fillOffsetsMs) samples.push(await runSample(mode, config, offset));
    return summarize(mode, samples);
  };
  const baselineBlockingBoth = await runMode('baseline-blocking-both');
  const baselineBlockingMaker = await runMode('baseline-blocking-maker');
  const fix = await runMode('nonblocking-dual');
  const pass =
    fix.maxFillToHedgeMs <= boundMs &&
    fix.samples.every(s => s.concurrentDualBookInFlight && s.hedgedBeforeBooksReturned && s.interleavedOrderPolls >= 1) &&
    baselineBlockingMaker.p50FillToHedgeMs >= config.makerBookDelayMs / 2 &&
    baselineBlockingBoth.p50FillToHedgeMs >= (config.makerBookDelayMs + config.hedgeBookDelayMs) / 2;
  return { config, boundMs, baselineBlockingBoth, baselineBlockingMaker, fix, pass };
}

function parseCliArgs(argv: string[]): { json: boolean; config: Partial<DualSlowBookConfig> } {
  let json = false;
  const config: Partial<DualSlowBookConfig> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--maker-book-ms') config.makerBookDelayMs = Number(argv[++i]);
    else if (arg === '--hedge-book-ms') config.hedgeBookDelayMs = Number(argv[++i]);
    else if (arg === '--fast-poll-ms') config.fastPollMs = Number(argv[++i]);
    else if (arg === '--order-read-ms') config.orderReadDelayMs = Number(argv[++i]);
    else if (arg === '--hedge-create-ms') config.hedgeCreateDelayMs = Number(argv[++i]);
    else if (arg === '--offsets') config.fillOffsetsMs = argv[++i].split(',').map(Number);
  }
  return { json, config };
}

async function cli(): Promise<void> {
  const { json, config } = parseCliArgs(process.argv.slice(2));
  const report = await runDualSlowBookBenchmark(config);
  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const { config: c, boundMs } = report;
    console.log(`Dual-slow-book offline benchmark (makerBook=${c.makerBookDelayMs}ms, hedgeBook=${c.hedgeBookDelayMs}ms, fastPoll=${c.fastPollMs}ms, bound=${boundMs}ms)`);
    for (const s of [report.baselineBlockingBoth, report.baselineBlockingMaker, report.fix]) {
      console.log(
        `  ${s.mode.padEnd(24)} p50F2H=${s.p50FillToHedgeMs}ms p95=${s.p95FillToHedgeMs}ms max=${s.maxFillToHedgeMs}ms` +
        ` maxSyncWall=${s.maxSyncTickWallMs}ms interleaved=[${s.samples.map(x => x.interleavedOrderPolls).join(',')}]`,
      );
    }
    console.log(`Result: ${report.pass ? 'PASS' : 'FAIL'}`);
  }
  if (!report.pass) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void cli();
}
