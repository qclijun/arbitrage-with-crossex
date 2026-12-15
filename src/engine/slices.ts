/**
 * The strategy slice ledger (ticket 15; docs: ownership-and-risk.md).
 *
 * A slice is a long-lived ownership unit — a strategy's legs on exact
 * contracts — that many deals open into, add to and reduce. It holds only
 * ACTUAL quantity, booked from each attached deal leg's cumulative fill by
 * the engine (slice-booking.ts). Targets and hedge reservations are never
 * holdings, and nothing moves between slices.
 *
 * Each contract a slice touches has a book: the signed net the ledger can
 * explain — the position observed when it was first tracked (which stays
 * unattributed) plus every engine fill on it since. slice-reconcile.ts judges
 * a fresh reading against it. The writes here are user commands applied
 * atomically under the same SQLite writer, like the deal commands: create
 * and attach (ticket 12's admission), claim (ticket 17), and recover — the
 * explicit, evidenced reconciliation of an unexplained change. No FIFO, no
 * pro-rata, no backdating.
 */
import type { DatabaseSync } from 'node:sqlite';
import { fx, fxStr } from './fx';
import { inSavepoint } from './ledger/sqlite';
import { ACCOUNT, bookDealFills, bookPendingFills, filledOn, insertMovement, normContract, type Alert } from './slice-booking';
import {
  activeRotations, bookOf, contractStateOf, getSlice, hasActiveSliceDeal, inFlight, legsOn, listSlices, movementsOf,
  oppositeHolder, pendingReduceOn, reducibleOf, rotationOf, trackedContracts, type ContractBook, type DealRotationView,
  type Movement, type SliceSide, type SliceView,
} from './slice-queries';
import { fitsInside, reconcileContract, type ContractState } from './slice-reconcile';

export { ACCOUNT };
export type { DealRotationView, Movement, SliceSide, SliceView };

export type SliceKind = 'funding-two-leg' | 'boros-hedge';
export type SliceAction = 'open' | 'add' | 'reduce';
export interface DealLegShape { contract: string; side: 'BUY' | 'SELL'; reduceOnly?: boolean }

export type SliceRefusalCode =
  | 'unknown-slice' | 'unknown-deal' | 'invalid-input' | 'leg-mismatch' | 'contract-in-flight'
  | 'opposite-slice' | 'baseline-missing' | 'not-reconciled' | 'exceeds-unattributed' | 'invalid-adjustment';

/** A deliberate "no" that changed nothing. */
export class SliceRefusal extends Error {
  constructor(readonly code: SliceRefusalCode, message: string) {
    super(message);
    this.name = 'SliceRefusal';
  }

  /** 400 for a request that cannot be right; 409 for one the ledger's
   * current state refuses. */
  get status(): 400 | 409 {
    return this.code === 'unknown-slice' || this.code === 'leg-mismatch' || this.code === 'invalid-input' ? 400 : 409;
  }
}

const no = (code: SliceRefusalCode, message: string): SliceRefusal => new SliceRefusal(code, message);
const opensAs = (side: 'BUY' | 'SELL'): SliceSide => (side === 'BUY' ? 'long' : 'short');

export class SliceLedger {
  constructor(private readonly db: DatabaseSync, private readonly alert: Alert) {}

  create(input: {
    id: string; kind: SliceKind; source: unknown; now: number;
    legs: Array<{ leg: string; contract: string; side: SliceSide }>;
    /** Signed actual net per contract, read fresh, for contracts not yet tracked. */
    observed: Record<string, string>;
    /** A current claim's fresh baseline already includes every recorded
     * pre-existing fill, including deals created in this same millisecond. */
    baselineIncludesRecordedFills?: boolean;
  }): void {
    const contracts = input.legs.map((l) => normContract(l.contract));
    if (!input.id || !input.legs.length || new Set(contracts).size !== contracts.length ||
      new Set(input.legs.map((l) => l.leg)).size !== input.legs.length) {
      throw no('invalid-input', 'a slice needs an id and distinct legs on distinct contracts');
    }
    if (this.get(input.id)) throw no('invalid-input', `slice ${input.id} already exists`);
    inSavepoint(this.db, () => {
      for (const [i, l] of input.legs.entries()) {
        const contract = contracts[i];
        if (inFlight(this.db, contract)) throw no('contract-in-flight', `execution on ${contract} is in flight; a slice can start only on a settled contract`);
        this.refuseOpposite(contract, l.side);
        if (!bookOf(this.db, contract)) {
          const seen = input.observed[contract] ?? input.observed[l.contract];
          if (seen === undefined) throw no('baseline-missing', `no fresh position reading for ${contract}`);
          if (input.baselineIncludesRecordedFills) this.anchorRecordedFills(contract);
          this.db.prepare('INSERT INTO contract_book (account, contract, explained, baseline_at, flag) VALUES (?,?,?,?,NULL)')
            .run(ACCOUNT, contract, fxStr(fx(seen)), input.now);
        }
      }
      this.db.prepare('INSERT INTO strategy_slice (id, kind, source_json, created_at) VALUES (?,?,?,?)')
        .run(input.id, input.kind, JSON.stringify(input.source ?? null), input.now);
      for (const [i, l] of input.legs.entries()) {
        this.db.prepare("INSERT INTO slice_leg (slice_id, leg, account, contract, side, unit, qty) VALUES (?,?,?,?,?,'base','0')")
          .run(input.id, l.leg, ACCOUNT, contracts[i], l.side);
      }
    });
  }

  /** Which slice legs a deal's A/B legs move: the slice's own legs, in its
   * direction for open/add (with no slice holding the contract the other
   * way), reduce-only against it for reduce. Throws a refusal; writes nothing. */
  mapLegs(sliceId: string, action: SliceAction, legs: { a: DealLegShape; b: DealLegShape | null }): { aLeg: string; bLeg: string | null } {
    const slice = this.get(sliceId);
    if (!slice) throw no('unknown-slice', `unknown slice ${sliceId}`);
    const legFor = (d: DealLegShape): string => {
      const l = slice.legs.find((s) => s.contract === normContract(d.contract));
      const opens = opensAs(d.side) === l?.side;
      if (!l || (action === 'reduce' ? opens || !d.reduceOnly : !opens || d.reduceOnly)) {
        throw no('leg-mismatch', `${d.side} ${d.contract} does not ${action} a leg of slice ${sliceId}`);
      }
      if (action !== 'reduce') this.refuseOpposite(l.contract, l.side);
      return l.leg;
    };
    const aLeg = legFor(legs.a);
    const bLeg = legs.b ? legFor(legs.b) : null;
    if (aLeg === bLeg) throw no('leg-mismatch', `both deal legs map to slice leg ${aLeg}`);
    return { aLeg, bLeg };
  }

  /** Name the slice a deal moves (see mapLegs), before it has filled anything. */
  attach(dealId: string, sliceId: string, action: SliceAction): void {
    const pair = this.db.prepare('SELECT a_contract, a_side, a_reduce_only, b_contract, b_side, b_reduce_only FROM pair WHERE id = ?')
      .get(dealId) as { a_contract: string; a_side: 'BUY' | 'SELL'; a_reduce_only: number; b_contract: string | null; b_side: 'BUY' | 'SELL' | null; b_reduce_only: number } | undefined;
    if (!pair) throw no('unknown-deal', `unknown deal ${dealId}`);
    if (this.db.prepare('SELECT 1 FROM deal_slice WHERE deal_id = ?').get(dealId)) throw no('invalid-input', `deal ${dealId} already names a slice`);
    // Fills before the attachment are already in the contract's explained net;
    // they would stay unattributed while the slice claimed the rest.
    if (this.db.prepare("SELECT 1 FROM orders WHERE pair_id = ? AND cum_qty NOT IN ('0', '')").get(dealId)) {
      throw no('invalid-input', `deal ${dealId} already has fills; a slice must be named before it trades`);
    }
    const { aLeg, bLeg } = this.mapLegs(sliceId, action, {
      a: { contract: pair.a_contract, side: pair.a_side, reduceOnly: pair.a_reduce_only === 1 },
      b: pair.b_contract ? { contract: pair.b_contract, side: pair.b_side!, reduceOnly: pair.b_reduce_only === 1 } : null,
    });
    this.db.prepare('INSERT INTO deal_slice (deal_id, slice_id, action, a_leg, b_leg) VALUES (?,?,?,?,?)').run(dealId, sliceId, action, aLeg, bLeg);
  }

  /** Link a mixed single-leg rotation deal (one reduceOnly old leg + one open new leg)
   * to its source and target slices before it has any fills. */
  attachRotation(input: { dealId: string; fromSliceId: string; toSliceId: string; toAction: 'open' | 'add' }): void {
    const { dealId, fromSliceId, toSliceId, toAction } = input;
    if (!dealId || !fromSliceId || !toSliceId || fromSliceId === toSliceId) {
      throw no('invalid-input', 'rotation requires distinct fromSliceId and toSliceId');
    }
    const pair = this.db.prepare('SELECT a_contract, a_side, a_reduce_only, b_contract, b_side, b_reduce_only, target_qty FROM pair WHERE id = ?')
      .get(dealId) as {
        a_contract: string; a_side: 'BUY' | 'SELL'; a_reduce_only: number;
        b_contract: string | null; b_side: 'BUY' | 'SELL' | null; b_reduce_only: number; target_qty: string;
      } | undefined;
    if (!pair) throw no('unknown-deal', `unknown deal ${dealId}`);
    if (!pair.b_contract || !pair.b_side) throw no('invalid-input', `rotation deal ${dealId} requires two legs`);
    if (this.db.prepare('SELECT 1 FROM deal_slice WHERE deal_id = ?').get(dealId) ||
      this.db.prepare('SELECT 1 FROM deal_rotation WHERE deal_id = ?').get(dealId)) {
      throw no('invalid-input', `deal ${dealId} already names a slice`);
    }
    if (this.db.prepare("SELECT 1 FROM orders WHERE pair_id = ? AND cum_qty NOT IN ('0', '')").get(dealId)) {
      throw no('invalid-input', `deal ${dealId} already has fills; rotation must be attached before it trades`);
    }
    if (pair.a_reduce_only === pair.b_reduce_only) {
      throw no('leg-mismatch', `rotation deal ${dealId} must have exactly one reduceOnly leg and one open leg`);
    }
    const oldDealLeg: 'A' | 'B' = pair.a_reduce_only === 1 ? 'A' : 'B';
    const newDealLeg: 'A' | 'B' = oldDealLeg === 'A' ? 'B' : 'A';
    const oldContract = normContract(oldDealLeg === 'A' ? pair.a_contract : pair.b_contract);
    const oldSide = oldDealLeg === 'A' ? pair.a_side : pair.b_side;
    const newContract = normContract(newDealLeg === 'A' ? pair.a_contract : pair.b_contract);
    const newSide = newDealLeg === 'A' ? pair.a_side : pair.b_side;

    const fromSlice = this.get(fromSliceId);
    if (!fromSlice) throw no('unknown-slice', `unknown slice ${fromSliceId}`);
    const toSlice = this.get(toSliceId);
    if (!toSlice) throw no('unknown-slice', `unknown slice ${toSliceId}`);
    if (fromSlice.kind !== 'funding-two-leg' || toSlice.kind !== 'funding-two-leg' ||
      fromSlice.legs.length !== 2 || toSlice.legs.length !== 2) {
      throw no('invalid-input', 'rotation supports two-leg funding slices only');
    }
    if (hasActiveSliceDeal(this.db, fromSliceId)) {
      throw no('contract-in-flight', `source slice ${fromSliceId} already has an active deal`);
    }
    if (hasActiveSliceDeal(this.db, toSliceId)) {
      throw no('contract-in-flight', `target slice ${toSliceId} already has an active deal`);
    }

    const oldSliceLeg = fromSlice.legs.find((l) => l.contract === oldContract && l.side !== opensAs(oldSide));
    if (!oldSliceLeg) {
      throw no('leg-mismatch', `${oldSide} ${oldContract} (reduceOnly) does not reduce a leg of slice ${fromSliceId}`);
    }
    const retainedFrom = fromSlice.legs.find((l) => l.leg !== oldSliceLeg.leg)!;
    if (newContract === oldContract || newContract === retainedFrom.contract) {
      throw no('leg-mismatch', `new rotation leg ${newContract} must differ from source slice legs`);
    }

    const retainedTo = toSlice.legs.find((l) => l.contract === retainedFrom.contract && l.side === retainedFrom.side);
    const newSliceLeg = toSlice.legs.find((l) => l.contract === newContract && l.side === opensAs(newSide));
    if (!retainedTo || !newSliceLeg || newSliceLeg.side !== oldSliceLeg.side) {
      throw no('leg-mismatch', `target slice ${toSliceId} does not share retained leg ${retainedFrom.contract} ${retainedFrom.side} and changed leg ${newContract} ${oldSliceLeg.side}`);
    }
    this.refuseOpposite(newContract, newSliceLeg.side);
    this.refuseOpposite(retainedFrom.contract, retainedFrom.side);

    const targetFx = fx(pair.target_qty);
    const room = reducibleOf(this.db, fromSlice);
    if (targetFx <= 0n || targetFx > fx(room[oldSliceLeg.leg]!.reducible) || targetFx > fx(room[retainedFrom.leg]!.reducible)) {
      throw no('invalid-adjustment', `rotation quantity ${pair.target_qty} exceeds slice ${fromSliceId} reducible size`);
    }

    this.db.prepare(
      `INSERT INTO deal_rotation (
         deal_id, from_slice_id, to_slice_id, to_action, changed_side, retained_side,
         retained_contract, old_deal_leg, new_deal_leg, old_slice_leg, new_slice_leg,
         retained_from_leg, retained_to_leg, migrated_qty
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'0')`,
    ).run(
      dealId, fromSliceId, toSliceId, toAction, oldSliceLeg.side, retainedFrom.side,
      retainedFrom.contract, oldDealLeg, newDealLeg, oldSliceLeg.leg, newSliceLeg.leg,
      retainedFrom.leg, retainedTo.leg,
    );
  }

  bookFills(dealId: string, now: number): void {
    inSavepoint(this.db, () => bookDealFills(this.db, this.alert, dealId, now));
  }

  bookPending(now: number): void {
    inSavepoint(this.db, () => bookPendingFills(this.db, this.alert, now));
  }

  /** Attribute proven, currently unattributed quantity to a slice from now on
   * (ticket 17's claim). The fresh reading must reconcile exactly. */
  claim(input: { sliceId: string; leg: string; qty: string; observedActual: string; evidence: string; now: number }): void {
    const l = this.get(input.sliceId)?.legs.find((x) => x.leg === input.leg);
    if (!l) throw no('unknown-slice', `unknown slice leg ${input.sliceId}/${input.leg}`);
    const qty = fx(input.qty);
    if (qty <= 0n || !input.evidence.trim()) throw no('invalid-input', 'a claim needs a positive quantity and evidence');
    this.bookPending(input.now);
    const rec = reconcileContract(this.contractState(l.contract), input.observedActual);
    if (rec.status !== 'reconciled') {
      throw no('not-reconciled', `${l.contract} is ${rec.status}: the ledger cannot explain the position as observed; reconcile it first`);
    }
    const unattributed = fx(rec.unattributed!);
    const available = l.side === 'long' ? unattributed : -unattributed;
    if (qty > available) throw no('exceeds-unattributed', `only ${fxStr(available > 0n ? available : 0n)} ${l.side} on ${l.contract} is unattributed`);
    inSavepoint(this.db, () => {
      this.setQty(input.sliceId, input.leg, fx(l.qty) + qty);
      insertMovement(this.db, { sliceId: input.sliceId, leg: input.leg, contract: l.contract, delta: qty, kind: 'claim', now: input.now, evidence: input.evidence });
    });
  }

  /** The user's explicit reconciliation of an unexplained change: the
   * observed position becomes the new explained baseline, with the stated
   * per-slice adjustments; the remainder is unattributed. */
  recover(input: {
    contract: string; observedActual: string; evidence: string; now: number;
    adjustments: Array<{ sliceId: string; leg: string; delta: string }>;
  }): void {
    const contract = normContract(input.contract);
    if (!bookOf(this.db, contract)) throw no('invalid-input', `${contract} has no slice ledger to recover`);
    if (inFlight(this.db, contract)) throw no('contract-in-flight', `execution on ${contract} is in flight; recover after it settles`);
    if (!input.evidence.trim()) throw no('invalid-input', 'a recovery needs evidence');
    this.bookPending(input.now); // a fill booked late would otherwise count twice
    const book = bookOf(this.db, contract)!;
    const legs = legsOn(this.db, contract).map((l) => ({ ...l }));
    for (const a of input.adjustments) {
      const l = legs.find((x) => x.sliceId === a.sliceId && x.leg === a.leg);
      if (!l) throw no('invalid-adjustment', `slice leg ${a.sliceId}/${a.leg} is not on ${contract}`);
      const next = fx(l.qty) + fx(a.delta);
      if (next < 0n) throw no('invalid-adjustment', `slice ${a.sliceId} cannot go below zero on ${contract}`);
      l.qty = fxStr(next);
    }
    const observed = fx(input.observedActual);
    if (!fitsInside(legs, observed)) {
      throw no('invalid-adjustment', `the adjusted slices do not fit the observed ${fxStr(observed)} on ${contract}`);
    }
    inSavepoint(this.db, () => {
      for (const a of input.adjustments) {
        this.setQty(a.sliceId, a.leg, fx(legs.find((x) => x.sliceId === a.sliceId && x.leg === a.leg)!.qty));
        if (fx(a.delta) !== 0n) insertMovement(this.db, { sliceId: a.sliceId, leg: a.leg, contract, delta: fx(a.delta), kind: 'recover', now: input.now, evidence: input.evidence });
      }
      insertMovement(this.db, { sliceId: null, leg: null, contract, delta: observed - fx(book.explained), kind: 'external', now: input.now, evidence: input.evidence });
      this.db.prepare('UPDATE contract_book SET explained = ?, baseline_at = ?, flag = NULL WHERE account = ? AND contract = ?')
        .run(fxStr(observed), input.now, ACCOUNT, contract);
    });
  }

  get(id: string): SliceView | null { return getSlice(this.db, id); }
  list(): SliceView[] { return listSlices(this.db); }
  movements(sliceId: string | null): Movement[] { return movementsOf(this.db, sliceId); }
  book(contract: string): ContractBook | null { return bookOf(this.db, contract); }
  trackedContracts(): string[] { return trackedContracts(this.db); }
  contractState(contract: string): ContractState { return contractStateOf(this.db, contract); }
  pendingReduce(contract: string): string { return pendingReduceOn(this.db, contract); }
  rotationOf(dealId: string): DealRotationView | null { return rotationOf(this.db, dealId); }
  activeRotations(): DealRotationView[] { return activeRotations(this.db); }
  hasActiveDeal(sliceId: string): boolean { return hasActiveSliceDeal(this.db, sliceId); }

  reducible(sliceId: string): Record<string, { qty: string; reserved: string; reducible: string }> {
    const slice = this.get(sliceId);
    if (!slice) throw no('unknown-slice', `unknown slice ${sliceId}`);
    return reducibleOf(this.db, slice);
  }

  private refuseOpposite(contract: string, side: SliceSide): void {
    const holder = oppositeHolder(this.db, contract, side);
    if (holder) throw no('opposite-slice', `${contract} is held the other way by slice ${holder}; slices on one net position must point the same way`);
  }

  private anchorRecordedFills(contract: string): void {
    const rows = this.db.prepare('SELECT id, a_contract, b_contract FROM pair WHERE upper(a_contract) = ? OR upper(b_contract) = ?')
      .all(contract, contract) as { id: string; a_contract: string; b_contract: string | null }[];
    for (const row of rows) for (const leg of ['A', 'B'] as const) {
      if ((leg === 'A' ? row.a_contract : row.b_contract)?.toUpperCase() !== contract) continue;
      const filled = filledOn(this.db, row.id, leg);
      const prior = this.db.prepare('SELECT booked FROM fill_booking WHERE deal_id = ? AND deal_leg = ?').get(row.id, leg) as { booked: string } | undefined;
      if (filled === null || filled < fx(prior?.booked ?? '0')) throw no('not-reconciled', 'recorded fills are unreadable or shrank; reconcile before claiming');
      this.db.prepare('INSERT INTO fill_booking (deal_id, deal_leg, booked) VALUES (?,?,?) ON CONFLICT (deal_id, deal_leg) DO UPDATE SET booked = excluded.booked')
        .run(row.id, leg, fxStr(filled));
    }
  }

  private setQty(sliceId: string, leg: string, qty: bigint): void {
    this.db.prepare('UPDATE slice_leg SET qty = ? WHERE slice_id = ? AND leg = ?').run(fxStr(qty), sliceId, leg);
  }
}
