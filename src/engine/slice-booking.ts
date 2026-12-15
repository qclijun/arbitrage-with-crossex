/**
 * Booking engine fills into the slice ledger (ticket 15 + ADR-0004) — database
 * only, run by the engine after every tick (loop.ts) and once when the loop
 * starts, so it is the single writer of fill-derived quantities. Per deal leg,
 * cumulative fill is booked ONCE by delta. For a mixed single-leg rotation
 * deal (`deal_rotation`), the old leg's fill reduces `from_slice`, the new leg's
 * fill adds to `to_slice`, and `min(oldBooked, newBooked)` incrementally
 * migrates the untouched retained leg from `from_slice` to `to_slice`
 * (`kind = 'rotate'`) with strict quantity conservation.
 */
import type { DatabaseSync } from 'node:sqlite';
import { fx, fxMin, fxStr } from './fx';
import type { AlertRow } from './types';

/** The one configured CrossEx account; multi-account is not supported. */
export const ACCOUNT = 'crossex';

export const normContract = (contract: string): string => contract.toUpperCase();

export type Alert = (level: AlertRow['level'], pairId: string | null, message: string, now: number) => void;

export type MovementKind = 'fill' | 'excess' | 'claim' | 'recover' | 'external' | 'rotate';

export interface MovementInput {
  sliceId: string | null; leg: string | null; contract: string; delta: bigint; kind: MovementKind;
  dealId?: string | null; dealLeg?: string | null; now: number; evidence?: string | null;
}

export function insertMovement(db: DatabaseSync, m: MovementInput): void {
  db.prepare(
    'INSERT INTO slice_movement (slice_id, leg, account, contract, delta, kind, deal_id, deal_leg, observed_at, evidence) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(m.sliceId, m.leg, ACCOUNT, m.contract, fxStr(m.delta), m.kind, m.dealId ?? null, m.dealLeg ?? null, m.now, m.evidence ?? null);
}

/** Σ cum over a deal leg's orders; null when a venue value is unreadable. */
export function filledOn(db: DatabaseSync, dealId: string, leg: 'A' | 'B'): bigint | null {
  let sum = 0n;
  for (const r of db.prepare('SELECT cum_qty FROM orders WHERE pair_id = ? AND leg = ?').all(dealId, leg) as { cum_qty: string }[]) {
    try {
      sum += fx(r.cum_qty);
    } catch {
      return null;
    }
  }
  return sum;
}

interface PairLegs { a_contract: string; a_side: string; b_contract: string | null; b_side: string | null; created_at: number }

interface RotationBookingRow {
  deal_id: string;
  from_slice_id: string;
  to_slice_id: string;
  retained_contract: string;
  old_deal_leg: 'A' | 'B';
  new_deal_leg: 'A' | 'B';
  old_slice_leg: string;
  new_slice_leg: string;
  retained_from_leg: string;
  retained_to_leg: string;
  migrated_qty: string;
}

function bookedOf(db: DatabaseSync, dealId: string, dealLeg: 'A' | 'B'): bigint {
  const row = db.prepare('SELECT booked FROM fill_booking WHERE deal_id = ? AND deal_leg = ?')
    .get(dealId, dealLeg) as { booked: string } | undefined;
  return fx(row?.booked ?? '0');
}

function applySliceLegDelta(
  db: DatabaseSync,
  alert: Alert,
  opts: {
    sliceId: string;
    sliceLeg: string;
    contract: string;
    delta: bigint;
    reduce: boolean;
    dealId: string;
    dealLeg: 'A' | 'B';
    now: number;
  },
): void {
  const qty = fx((db.prepare('SELECT qty FROM slice_leg WHERE slice_id = ? AND leg = ?')
    .get(opts.sliceId, opts.sliceLeg) as { qty: string }).qty);
  const take = opts.reduce ? fxMin(opts.delta, qty) : opts.delta;
  if (take > 0n) {
    db.prepare('UPDATE slice_leg SET qty = ? WHERE slice_id = ? AND leg = ?')
      .run(fxStr(opts.reduce ? qty - take : qty + take), opts.sliceId, opts.sliceLeg);
    insertMovement(db, {
      sliceId: opts.sliceId,
      leg: opts.sliceLeg,
      contract: opts.contract,
      delta: opts.reduce ? -take : take,
      kind: 'fill',
      dealId: opts.dealId,
      dealLeg: opts.dealLeg,
      now: opts.now,
    });
  }
  const excess = opts.delta - take;
  if (excess > 0n) {
    const why = `reduce ${opts.dealId} exceeded slice ${opts.sliceId}/${opts.sliceLeg} by ${fxStr(excess)}`;
    insertMovement(db, {
      sliceId: null,
      leg: null,
      contract: opts.contract,
      delta: -excess,
      kind: 'excess',
      dealId: opts.dealId,
      dealLeg: opts.dealLeg,
      now: opts.now,
      evidence: why,
    });
    db.prepare('UPDATE contract_book SET flag = ? WHERE account = ? AND contract = ?').run(why, ACCOUNT, opts.contract);
    alert('error', opts.dealId, `slice ledger: ${why}; ${opts.contract} needs an explicit reconciliation`, opts.now);
  }
}

function migratePairedRetainedLeg(
  db: DatabaseSync,
  alert: Alert,
  dealId: string,
  rot: RotationBookingRow,
  now: number,
): void {
  const oldBooked = bookedOf(db, dealId, rot.old_deal_leg);
  const newBooked = bookedOf(db, dealId, rot.new_deal_leg);
  const paired = fxMin(oldBooked, newBooked);
  const migrated = fx(rot.migrated_qty);
  const moveDelta = paired - migrated;
  if (moveDelta <= 0n) return;

  const fromQty = fx((db.prepare('SELECT qty FROM slice_leg WHERE slice_id = ? AND leg = ?')
    .get(rot.from_slice_id, rot.retained_from_leg) as { qty: string }).qty);
  const toQty = fx((db.prepare('SELECT qty FROM slice_leg WHERE slice_id = ? AND leg = ?')
    .get(rot.to_slice_id, rot.retained_to_leg) as { qty: string }).qty);
  const take = fxMin(moveDelta, fromQty);
  if (take > 0n) {
    db.prepare('UPDATE slice_leg SET qty = ? WHERE slice_id = ? AND leg = ?')
      .run(fxStr(fromQty - take), rot.from_slice_id, rot.retained_from_leg);
    db.prepare('UPDATE slice_leg SET qty = ? WHERE slice_id = ? AND leg = ?')
      .run(fxStr(toQty + take), rot.to_slice_id, rot.retained_to_leg);
    db.prepare('UPDATE deal_rotation SET migrated_qty = ? WHERE deal_id = ?')
      .run(fxStr(migrated + take), dealId);
    const evidence = `rotate:${rot.from_slice_id}->${rot.to_slice_id}`;
    insertMovement(db, {
      sliceId: rot.from_slice_id,
      leg: rot.retained_from_leg,
      contract: rot.retained_contract,
      delta: -take,
      kind: 'rotate',
      dealId,
      dealLeg: null,
      now,
      evidence,
    });
    insertMovement(db, {
      sliceId: rot.to_slice_id,
      leg: rot.retained_to_leg,
      contract: rot.retained_contract,
      delta: take,
      kind: 'rotate',
      dealId,
      dealLeg: null,
      now,
      evidence,
    });
  }
  const excess = moveDelta - take;
  if (excess > 0n) {
    const why = `rotate ${dealId} retained migration exceeded slice ${rot.from_slice_id}/${rot.retained_from_leg} by ${fxStr(excess)}`;
    db.prepare('UPDATE contract_book SET flag = ? WHERE account = ? AND contract = ?')
      .run(why, ACCOUNT, rot.retained_contract);
    alert('error', dealId, `slice ledger: ${why}; ${rot.retained_contract} needs an explicit reconciliation`, now);
  }
}

export function bookDealFills(db: DatabaseSync, alert: Alert, dealId: string, now: number): void {
  const pair = db.prepare('SELECT a_contract, a_side, b_contract, b_side, created_at FROM pair WHERE id = ?').get(dealId) as PairLegs | undefined;
  if (!pair) return;
  const attached = db.prepare('SELECT slice_id, action, a_leg, b_leg FROM deal_slice WHERE deal_id = ?').get(dealId) as
    { slice_id: string; action: string; a_leg: string; b_leg: string | null } | undefined;
  const rotation = db.prepare(
    `SELECT deal_id, from_slice_id, to_slice_id, retained_contract, old_deal_leg, new_deal_leg,
            old_slice_leg, new_slice_leg, retained_from_leg, retained_to_leg, migrated_qty
     FROM deal_rotation WHERE deal_id = ?`,
  ).get(dealId) as RotationBookingRow | undefined;

  const legs: Array<{ name: 'A' | 'B'; contract: string; side: string }> = [{ name: 'A', contract: normContract(pair.a_contract), side: pair.a_side }];
  if (pair.b_contract) legs.push({ name: 'B', contract: normContract(pair.b_contract), side: pair.b_side! });

  for (const leg of legs) {
    const book = db.prepare('SELECT explained, baseline_at FROM contract_book WHERE account = ? AND contract = ?').get(ACCOUNT, leg.contract) as
      { explained: string; baseline_at: number } | undefined;
    const explains = book !== undefined && pair.created_at >= book.baseline_at;
    if (!explains && !attached && !rotation) continue;
    const filled = filledOn(db, dealId, leg.name);
    if (filled === null) continue; // the loop quarantines an unreadable cum; book nothing
    const booked = bookedOf(db, dealId, leg.name);
    if (filled < booked) {
      alert('error', dealId, `slice ledger: leg ${leg.name} fill shrank from ${fxStr(booked)} to ${fxStr(filled)}; nothing unbooked`, now);
      continue;
    }
    const delta = filled - booked;
    if (delta === 0n) continue;
    db.prepare('INSERT INTO fill_booking (deal_id, deal_leg, booked) VALUES (?,?,?) ON CONFLICT (deal_id, deal_leg) DO UPDATE SET booked = excluded.booked')
      .run(dealId, leg.name, fxStr(filled));
    if (explains) {
      const signed = leg.side === 'BUY' ? delta : -delta;
      db.prepare('UPDATE contract_book SET explained = ? WHERE account = ? AND contract = ?').run(fxStr(fx(book!.explained) + signed), ACCOUNT, leg.contract);
    }

    if (rotation) {
      const isOld = leg.name === rotation.old_deal_leg;
      applySliceLegDelta(db, alert, {
        sliceId: isOld ? rotation.from_slice_id : rotation.to_slice_id,
        sliceLeg: isOld ? rotation.old_slice_leg : rotation.new_slice_leg,
        contract: leg.contract,
        delta,
        reduce: isOld,
        dealId,
        dealLeg: leg.name,
        now,
      });
      continue;
    }

    const sliceLeg = attached ? (leg.name === 'A' ? attached.a_leg : attached.b_leg) : null;
    if (!attached || !sliceLeg) continue;
    applySliceLegDelta(db, alert, {
      sliceId: attached.slice_id,
      sliceLeg,
      contract: leg.contract,
      delta,
      reduce: attached.action === 'reduce',
      dealId,
      dealLeg: leg.name,
      now,
    });
  }

  if (rotation) migratePairedRetainedLeg(db, alert, dealId, rotation, now);
}

/** Book every deal the ledger follows — attached, rotating, or on a tracked
 * contract since its baseline. Idempotent; catches fills a crash or a failed
 * booking left behind on a deal the loop no longer ticks. */
export function bookPendingFills(db: DatabaseSync, alert: Alert, now: number): void {
  const ids = db.prepare(
    `SELECT p.id FROM pair p
     WHERE EXISTS (SELECT 1 FROM deal_slice ds WHERE ds.deal_id = p.id)
        OR EXISTS (SELECT 1 FROM deal_rotation dr WHERE dr.deal_id = p.id)
        OR EXISTS (SELECT 1 FROM contract_book cb WHERE cb.account = ?
             AND (cb.contract = upper(p.a_contract) OR cb.contract = upper(p.b_contract)) AND p.created_at >= cb.baseline_at)
     ORDER BY p.created_at`,
  ).all(ACCOUNT) as { id: string }[];
  for (const { id } of ids) bookDealFills(db, alert, id, now);
}
