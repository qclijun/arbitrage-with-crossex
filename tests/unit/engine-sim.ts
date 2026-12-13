/**
 * Simulation harness for the engine (not a test file): an adversarial fake
 * venue with scriptable wire outcomes, a virtual clock, and invariant checks
 * against VENUE TRUTH (not the engine's own books — that's the point).
 */
import { strict as assert } from 'node:assert';
import { bestQuotePrice, isQuotableBook, topOf } from '../../src/engine/bookQuality';
import { Store } from '../../src/engine/db';
import { fx, fxMin, fxStr, type Fx } from '../../src/engine/fx';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import {
  TUNING,
  type CancelOutcome,
  type CreateOutcome,
  type LegLeverage,
  type LegSpec,
  type LeverageOutcome,
  type PairRow,
  type ReadOutcome,
  type Side,
  type SweepResult,
  type VenuePort,
} from '../../src/engine/types';

export const A_CONTRACT = 'HYPERLIQUID_FUTURE_ETH_USDC';
export const B_CONTRACT = 'OKX_FUTURE_ETH_USDT';

export type CreateDirective =
  | 'ok'
  | 'accept-new' // CrossEx gateway accepted, pending downstream exchange routing ('NEW')
  | 'confirm-error' // create succeeded, confirm read failed -> synthetic unconfirmed 'NEW'
  | 'insta-cancel' // POC accepted-then-instantly-canceled (would cross)
  | 'insta-cancel-bare' // accepted, then killed with state CANCELLED and NO reason
  | 'insta-cancel-labelled' // accepted, then killed with CANCELLED and a non-POC reason
  | 'unknown-delivered' // wire says unknown, the order WAS created & processed
  | 'unknown-lost' // wire says unknown, the order never reached the venue
  | `reject:${string}`;

interface SimOrder {
  venueOrderId: string;
  clientText: string;
  contract: string;
  side: Side;
  qty: Fx;
  price: string | null;
  tif: 'poc' | 'ioc';
  reduceOnly: boolean;
  cum: Fx;
  rawStatus: string;
  reason: string;
  createTime?: number;
  updateTime?: number;
}

export class FakeVenue implements VenuePort {
  orders = new Map<string, SimOrder>(); // by clientText
  createCalls: string[] = []; // every create() call's clientText, in order
  /** Every `bestQuote` call's contract, in order — lets a test assert the new
   * quote source is consulted ONLY by a 'best' deal (scope isolation). */
  bestQuoteCalls: string[] = [];
  takerQuoteCalls: Array<{ contract: string; side: Side; qty: string }> = [];
  nextCreate: CreateDirective[] = []; // consumed per create; default 'ok'
  /** Fill ratio applied to the next IOC creates (1 = full fill, 0 = whiff). */
  nextIocFill: number[] = [];
  readsFail = false;
  sweepCoverage = true;
  touchA: string | null = '2500';
  /** Set to pin A's `bestQuote` directly (main's re-peg tests); unset reads `books`. */
  bestA: string | null | undefined = undefined;
  refPrices = new Map<string, string>([[A_CONTRACT, '2500'], [B_CONTRACT, '2500']]);
  /**
   * A REAL two-sided book per contract, as `[bid, ask]` decimal strings. Absent
   * = no book at all (a total book failure). Either side may be `null` to model
   * a one-sided book; ask ≤ bid models a crossed/equal book. `bestQuote` reads
   * THIS (through the shared availability predicate), so the fake can now express
   * every shape the spec distinguishes. `touchA`/`refPrices` are LEFT ALONE so
   * existing tests keep their exact meaning.
   */
  books = new Map<string, { bid: string | null; ask: string | null }>([
    [A_CONTRACT, { bid: '2499.99', ask: '2500.01' }],
    [B_CONTRACT, { bid: '2499.99', ask: '2500.01' }],
  ]);
  /** Kill BOOK reads only (touch/bestQuote/refPrice) while ORDER reads still
   * succeed. Distinct from `readsFail`, which is the whole-venue outage. */
  bookReadsFail = false;
  private nextId = 1;

  private mkOrder(req: {
    contract: string;
    side: Side;
    qty: string;
    price?: string;
    tif: 'poc' | 'ioc';
    reduceOnly?: boolean;
    clientText: string;
  }): SimOrder {
    const o: SimOrder = {
      venueOrderId: `V${this.nextId++}`,
      clientText: req.clientText,
      contract: req.contract,
      side: req.side,
      qty: fx(req.qty),
      price: req.price ?? null,
      tif: req.tif,
      reduceOnly: Boolean(req.reduceOnly),
      cum: 0n,
      rawStatus: 'OPEN',
      reason: '',
    };
    this.orders.set(req.clientText, o);
    return o;
  }

  async create(req: Parameters<VenuePort['create']>[0]): Promise<CreateOutcome> {
    this.createCalls.push(req.clientText);
    if (this.orders.has(req.clientText)) {
      throw new Error(`sim: duplicate clientText submitted to venue: ${req.clientText}`);
    }
    const directive = this.nextCreate.shift() ?? 'ok';
    if (directive.startsWith('reject:')) {
      return { kind: 'reject', label: directive.slice(7), message: directive };
    }
    if (directive === 'unknown-lost') {
      return { kind: 'unknown', message: 'sim: connection reset (order lost)' };
    }
    const o = this.mkOrder(req);
    if (directive === 'accept-new') {
      o.rawStatus = 'NEW';
    } else if (directive === 'insta-cancel') {
      // Live-verified CrossEx shape (2026-07-23): a would-cross POC is ACCEPTED
      // and lands in state REJECT with a "label: ORDER_POC_IMMEDIATE, …" reason.
      o.rawStatus = 'REJECT';
      o.reason = 'label: ORDER_POC_IMMEDIATE, message: order price would cross';
    } else if (directive === 'insta-cancel-bare') {
      // Live-verified shape behind the SAME would-cross event when the venue's own
      // POC label does not survive the gateway (2026-11-21, Lighter BTCUSDC): state
      // CANCELLED, empty reason, 0 fills, 25 ms after the create.
      o.rawStatus = 'CANCELLED';
    } else if (directive === 'insta-cancel-labelled') {
      o.rawStatus = 'CANCELLED';
      o.reason = 'ADMIN_CANCEL';
    } else if (req.tif === 'ioc') {
      const ratio = this.nextIocFill.shift() ?? 1;
      o.cum = ratio >= 1 ? o.qty : (o.qty * BigInt(Math.round(ratio * 1000))) / 1000n;
      o.rawStatus = o.cum === o.qty ? 'FINISHED' : 'IOC_CANCELLED';
    }
    if (directive === 'unknown-delivered') {
      return { kind: 'unknown', message: 'sim: response lost (order delivered)' };
    }
    if (directive === 'confirm-error') {
      return {
        kind: 'ok',
        snapshot: { venueOrderId: o.venueOrderId, rawStatus: 'NEW', cumQty: '0', avgFillPrice: '0', reason: '', unconfirmed: true },
      };
    }
    return { kind: 'ok', snapshot: this.snapshot(o) };
  }

  private snapshot(o: SimOrder) {
    return {
      venueOrderId: o.venueOrderId,
      rawStatus: o.rawStatus,
      cumQty: fxStr(o.cum),
      // Once anything fills, report an average price: a maker fills at its resting
      // limit; a market/IOC hedge (price null) fills at the contract ref.
      avgFillPrice: o.cum > 0n ? o.price ?? this.refPrices.get(o.contract) ?? '0' : '0',
      reason: o.reason,
      ...(o.createTime ? { createTime: o.createTime } : {}),
      ...(o.updateTime ? { updateTime: o.updateTime } : {}),
    };
  }

  /** Fill ratio (of the remaining qty) applied DURING the next cancels — the
   * FIX B.1.c race: fills legally land while a cancel is in flight. */
  nextCancelRace: number[] = [];

  /** The venue cannot confirm cancels (outage). A cancel that is not confirmed
   * proves nothing, so the engine must keep treating the order as possibly live. */
  cancelsFail = false;

  async cancel(ref: { venueOrderId?: string; clientText: string }): Promise<CancelOutcome> {
    if (this.cancelsFail) return { kind: 'unknown', message: 'venue unreachable' };
    const o = this.byRef(ref);
    if (!o) return { kind: 'ok' }; // not found = already terminal = success
    if (o.rawStatus === 'NEW' || o.rawStatus === 'OPEN') {
      const race = this.nextCancelRace.shift() ?? 0;
      if (race > 0) {
        const remaining = o.qty - o.cum;
        o.cum += (remaining * BigInt(Math.round(race * 100))) / 100n;
      }
      o.rawStatus = o.cum === o.qty ? 'FILLED' : 'CANCELLED';
    }
    return { kind: 'ok' };
  }

  /** Venue purges an order entirely (it stops being readable) — pairs with an
   * alien status to reproduce quarantine-then-absent flows. */
  purge(clientText: string): void {
    this.orders.delete(clientText);
  }

  private byRef(ref: { venueOrderId?: string; clientText?: string }): SimOrder | undefined {
    if (ref.venueOrderId) {
      for (const o of this.orders.values()) if (o.venueOrderId === ref.venueOrderId) return o;
      return undefined;
    }
    return ref.clientText ? this.orders.get(ref.clientText) : undefined;
  }

  async getOrder(ref: { venueOrderId?: string; clientText: string }): Promise<ReadOutcome> {
    if (this.readsFail) return { kind: 'error', message: 'sim: venue read outage' };
    const o = this.byRef(ref);
    return o ? { kind: 'found', snapshot: this.snapshot(o) } : { kind: 'notFound' };
  }

  async sweepForOrder(contract: string, clientText: string): Promise<SweepResult> {
    if (this.readsFail || !this.sweepCoverage) return { covered: false };
    const o = this.orders.get(clientText);
    if (o && o.contract === contract) return { covered: true, found: this.snapshot(o) };
    return { covered: true };
  }

  async touch(_c?: string, _s?: Side, _t?: string): Promise<string | null> {
    return this.readsFail ? null : this.touchA;
  }

  async bestQuote(contract: string, side: Side, tick: string): Promise<string | null> {
    this.bestQuoteCalls.push(contract);
    if (this.readsFail || this.bookReadsFail) return null;
    if (contract === A_CONTRACT && this.bestA !== undefined) return this.bestA;
    const b = this.books.get(contract);
    if (!b) return null;
    return bestQuotePrice(topOf(b.bid, b.ask), side, contract, tick);
  }

  async takerQuote(contract: string, side: Side, _qty: string): Promise<string | null> {
    this.takerQuoteCalls.push({ contract, side, qty: _qty });
    if (this.readsFail || this.bookReadsFail) return null;
    const book = this.books.get(contract);
    return book ? (side === 'BUY' ? book.ask : book.bid) : null;
  }

  async refPrice(contract: string, requireQuotableBook = false): Promise<string | null> {
    if (requireQuotableBook) {
      const book = this.books.get(contract);
      if (this.bookReadsFail || !book || !isQuotableBook(topOf(book.bid, book.ask))) return null;
    }
    return this.readsFail ? null : (this.refPrices.get(contract) ?? null);
  }

  /** Current leverage per contract (venue truth). */
  leverage = new Map<string, string>();
  leverageCalls: Array<{ contract: string; leverage: string }> = [];
  /** Consumed per setLeverage; default 'ok'. 'crash' applies, then throws. */
  nextLeverage: Array<'ok' | `reject:${string}` | 'unknown-applied' | 'unknown-lost' | 'crash'> = [];
  leverageReadsFail = false;

  async setLeverage(contract: string, leverage: string): Promise<LeverageOutcome> {
    this.leverageCalls.push({ contract, leverage });
    const directive = this.nextLeverage.shift() ?? 'ok';
    if (directive.startsWith('reject:')) return { kind: 'reject', label: directive.slice(7), message: directive };
    if (directive === 'unknown-lost') return { kind: 'unknown', message: 'sim: connection reset' };
    this.leverage.set(contract, leverage);
    if (directive === 'crash') throw new Error('sim crash after leverage call');
    return directive === 'unknown-applied' ? { kind: 'unknown', message: 'sim: response lost' } : { kind: 'ok' };
  }

  async readLeverage(contract: string): Promise<string | null> {
    return this.leverageReadsFail ? null : (this.leverage.get(contract) ?? null);
  }

  // ---- test hooks (venue-side reality) ----

  /** Advance the resting maker's fill (venue truth). */
  fill(clientText: string, qty: string): void {
    const o = this.orders.get(clientText);
    if (!o) throw new Error(`sim: no order ${clientText}`);
    if (o.rawStatus !== 'NEW' && o.rawStatus !== 'OPEN') return; // terminal orders can't fill
    o.cum = fxMin(o.qty, o.cum + fx(qty));
    if (o.cum === o.qty) o.rawStatus = 'FILLED';
  }

  /** The user cancels the order on the venue UI (not through the engine). */
  venueCancel(clientText: string): void {
    const o = this.orders.get(clientText);
    if (o && (o.rawStatus === 'NEW' || o.rawStatus === 'OPEN')) o.rawStatus = 'CANCELLED';
  }

  setRawStatus(clientText: string, raw: string, reason?: string): void {
    const o = this.orders.get(clientText);
    if (o) {
      o.rawStatus = raw;
      if (reason !== undefined) o.reason = reason;
    }
  }

  setTimestamps(clientText: string, createTime: number, updateTime: number): void {
    const o = this.orders.get(clientText);
    if (o) {
      o.createTime = createTime;
      o.updateTime = updateTime;
    }
  }

  /** Live (non-terminal) order for a contract, if any. */
  liveOrder(contract: string): SimOrder | undefined {
    for (const o of this.orders.values()) {
      if (o.contract === contract && (o.rawStatus === 'NEW' || o.rawStatus === 'OPEN')) return o;
    }
    return undefined;
  }

  /** VENUE TRUTH: total filled per contract — the invariant baseline. */
  truth(): { aTrue: Fx; bTrue: Fx } {
    let aTrue = 0n;
    let bTrue = 0n;
    for (const o of this.orders.values()) {
      if (o.contract === A_CONTRACT) aTrue += o.cum;
      else if (o.contract === B_CONTRACT) bTrue += o.cum;
    }
    return { aTrue, bTrue };
  }
}

export class VirtualClock {
  t = 1_000_000_000_000;
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

export interface World {
  store: Store;
  venue: FakeVenue;
  clock: VirtualClock;
  deps: LoopDeps;
  pairId: string;
  /** Run n ticks, advancing the clock by TICK_MS after each. */
  step(n?: number): Promise<void>;
}

export function legSpec(contract: string, side: Side, over?: Partial<LegSpec>): LegSpec {
  return { contract, side, lot: '0.001', minSize: '0', minNotional: '0', tick: '0.01', ...over };
}

export function mkWorld(opts?: {
  target?: string;
  limitPrice?: string;
  pricePolicy?: PairRow['pricePolicy'];
  deadlineInMs?: number | null;
  mode?: PairRow['mode'];
  a?: Partial<LegSpec>;
  /** null = single-leg deal (no hedge leg). */
  b?: Partial<LegSpec> | null;
  maxClip?: string;
  clipBandBp?: number;
  crashAfterCommit?: () => boolean;
  /** A real SQLite FILE path — for restart tests. Defaults to ':memory:'. */
  storePath?: string;
  /** Reopen an EXISTING pair (skip createPair) — a process restart reading the
   * same on-disk deal. */
  reopen?: boolean;
  pairId?: string;
  /** Engine-owned leverage targets (ticket 12). */
  leverage?: Array<{ leg: LegLeverage['leg']; target: string }>;
}): World {
  const store = new Store(opts?.storePath ?? ':memory:');
  const venue = new FakeVenue();
  const clock = new VirtualClock();
  const pairId = opts?.pairId ?? 'p1';
  if (opts?.reopen) {
    const existing = store.getPair(pairId);
    if (!existing) throw new Error(`sim: reopen requested but pair ${pairId} does not exist`);
    const deps: LoopDeps = {
      store,
      venue,
      clock,
      crashAfterCommit: opts?.crashAfterCommit,
    };
    return {
      store,
      venue,
      clock,
      deps,
      pairId,
      async step(n = 1): Promise<void> {
        for (let i = 0; i < n; i++) {
          await tickPair(deps, pairId);
          clock.advance(TUNING.TICK_MS);
        }
      },
    };
  }

  const pair: PairRow = {
    id: pairId,
    mode: opts?.mode ?? 'OPENING',
    a: legSpec(A_CONTRACT, 'BUY', opts?.a),
    b: opts?.b === null ? null : legSpec(B_CONTRACT, 'SELL', opts?.b ?? undefined),
    targetQty: opts?.target ?? '0.152',
    limitPrice: opts?.limitPrice ?? '2500',
    pricePolicy: opts?.pricePolicy ?? 'fixed',
    // Mirror create.ts: the deal's auto-follow family is 'best' for a four-leg
    // deal, 'touch' otherwise — independent of the live policy.
    autoPricePolicy: opts?.pricePolicy === 'best' ? 'best' : 'touch',
    deadlineAt: opts?.deadlineInMs === null ? null : clock.now() + (opts?.deadlineInMs ?? 300_000),
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    repriceCount: 0, entryFloorRepriceCount: 0,
    lastMakerPlacementAt: 0,
    postOnlyRejects: 0,
    bookOutageStartedAt: 0,
    maxClip: opts?.maxClip ?? null,
    clipBandBp: opts?.clipBandBp ?? null,
    repegBehindBp: null,
    repegAutoBp: null,
    repegNotBefore: 0,
    haltKind: null,
    haltReason: null,
    reportJson: null,
    createdAt: clock.now(),
    leverage: opts?.leverage?.map((l) => ({ ...l, state: 'pending' as const, previous: null, detail: null })) ?? null,
  };
  store.createPair(pair);
  const deps: LoopDeps = {
    store,
    venue,
    clock,
    crashAfterCommit: opts?.crashAfterCommit,
  };
  return {
    store,
    venue,
    clock,
    deps,
    pairId,
    async step(n = 1): Promise<void> {
      for (let i = 0; i < n; i++) {
        await tickPair(deps, pairId);
        clock.advance(TUNING.TICK_MS);
      }
    },
  };
}

/** The prime invariants, checked against VENUE truth. Call after every step. */
export function assertInvariants(w: World): void {
  const { aTrue, bTrue } = w.venue.truth();
  assert.ok(bTrue <= aTrue, `OVER-HEDGE: hedge filled ${fxStr(bTrue)} > maker filled ${fxStr(aTrue)}`);
  const pair = w.store.getPair(w.pairId)!;
  assert.ok(
    aTrue <= fx(pair.targetQty),
    `OVER-ACQUIRE: maker leg filled ${fxStr(aTrue)} > target ${pair.targetQty}`,
  );
  const texts = w.venue.createCalls;
  assert.equal(new Set(texts).size, texts.length, `duplicate clientText submitted: ${texts.join(',')}`);
}

/** Honest-terminal check: the DONE report matches venue truth exactly. */
export function assertHonestReport(w: World): void {
  const pair = w.store.getPair(w.pairId)!;
  assert.equal(pair.mode, 'DONE');
  const report = JSON.parse(pair.reportJson!) as { aFilled: string; bFilled: string };
  const { aTrue, bTrue } = w.venue.truth();
  assert.equal(report.aFilled, fxStr(aTrue), 'report aFilled ≠ venue truth');
  assert.equal(report.bFilled, fxStr(bTrue), 'report bFilled ≠ venue truth');
}
