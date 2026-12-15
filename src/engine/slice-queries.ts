/** Read-only queries over the slice ledger (ticket 15 + ADR-0004; engine/slices.ts). */
import type { DatabaseSync } from 'node:sqlite';
import { fx, fxStr } from './fx';
import { ACCOUNT, filledOn, normContract } from './slice-booking';
import type { ContractState } from './slice-reconcile';

export type SliceSide = 'long' | 'short';
export interface SliceLegView { leg: string; account: string; contract: string; side: SliceSide; unit: string; qty: string }
export interface SliceView { id: string; kind: string; source: unknown; createdAt: number; legs: SliceLegView[] }
export interface Movement {
  id: number; sliceId: string | null; leg: string | null; contract: string; delta: string; kind: string;
  dealId: string | null; dealLeg: string | null; observedAt: number; evidence: string | null;
}
export interface ContractBook { explained: string; baselineAt: number; flag: string | null }

export interface DealRotationView {
  dealId: string;
  fromSliceId: string;
  toSliceId: string;
  toAction: 'open' | 'add';
  changedSide: SliceSide;
  retainedSide: SliceSide;
  retainedContract: string;
  oldDealLeg: 'A' | 'B';
  newDealLeg: 'A' | 'B';
  oldSliceLeg: string;
  newSliceLeg: string;
  retainedFromLeg: string;
  retainedToLeg: string;
  migratedQty: string;
  oldContract: string;
  newContract: string;
}

interface RotationQueryRow {
  deal_id: string;
  from_slice_id: string;
  to_slice_id: string;
  to_action: 'open' | 'add';
  changed_side: SliceSide;
  retained_side: SliceSide;
  retained_contract: string;
  old_deal_leg: 'A' | 'B';
  new_deal_leg: 'A' | 'B';
  old_slice_leg: string;
  new_slice_leg: string;
  retained_from_leg: string;
  retained_to_leg: string;
  migrated_qty: string;
  a_contract: string;
  b_contract: string;
}

const toRotationView = (r: RotationQueryRow): DealRotationView => ({
  dealId: r.deal_id,
  fromSliceId: r.from_slice_id,
  toSliceId: r.to_slice_id,
  toAction: r.to_action,
  changedSide: r.changed_side,
  retainedSide: r.retained_side,
  retainedContract: r.retained_contract,
  oldDealLeg: r.old_deal_leg,
  newDealLeg: r.new_deal_leg,
  oldSliceLeg: r.old_slice_leg,
  newSliceLeg: r.new_slice_leg,
  retainedFromLeg: r.retained_from_leg,
  retainedToLeg: r.retained_to_leg,
  migratedQty: r.migrated_qty,
  oldContract: normContract(r.old_deal_leg === 'A' ? r.a_contract : r.b_contract),
  newContract: normContract(r.new_deal_leg === 'A' ? r.a_contract : r.b_contract),
});

export function getSlice(db: DatabaseSync, id: string): SliceView | null {
  const row = db.prepare('SELECT * FROM strategy_slice WHERE id = ?').get(id) as { id: string; kind: string; source_json: string; created_at: number } | undefined;
  if (!row) return null;
  const legs = db.prepare('SELECT leg, account, contract, side, unit, qty FROM slice_leg WHERE slice_id = ? ORDER BY rowid').all(id) as unknown as SliceLegView[];
  return { id: row.id, kind: row.kind, source: JSON.parse(row.source_json), createdAt: row.created_at, legs };
}

export function listSlices(db: DatabaseSync): SliceView[] {
  return (db.prepare('SELECT id FROM strategy_slice ORDER BY created_at, id').all() as { id: string }[]).map((r) => getSlice(db, r.id)!);
}

export function movementsOf(db: DatabaseSync, sliceId: string | null): Movement[] {
  return (db.prepare('SELECT * FROM slice_movement WHERE slice_id IS ? ORDER BY id').all(sliceId) as Array<Record<string, unknown>>).map((m) => ({
    id: m.id as number, sliceId: m.slice_id as string | null, leg: m.leg as string | null, contract: m.contract as string,
    delta: m.delta as string, kind: m.kind as string, dealId: m.deal_id as string | null, dealLeg: m.deal_leg as string | null,
    observedAt: m.observed_at as number, evidence: m.evidence as string | null,
  }));
}

export function bookOf(db: DatabaseSync, contract: string): ContractBook | null {
  const row = db.prepare('SELECT explained, baseline_at, flag FROM contract_book WHERE account = ? AND contract = ?')
    .get(ACCOUNT, normContract(contract)) as { explained: string; baseline_at: number; flag: string | null } | undefined;
  return row ? { explained: row.explained, baselineAt: row.baseline_at, flag: row.flag } : null;
}

export function trackedContracts(db: DatabaseSync): string[] {
  return (db.prepare('SELECT contract FROM contract_book WHERE account = ? ORDER BY contract').all(ACCOUNT) as { contract: string }[]).map((r) => r.contract);
}

export function rotationOf(db: DatabaseSync, dealId: string): DealRotationView | null {
  const row = db.prepare(
    `SELECT dr.*, p.a_contract, p.b_contract
     FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
     WHERE dr.deal_id = ?`,
  ).get(dealId) as RotationQueryRow | undefined;
  return row ? toRotationView(row) : null;
}

export function activeRotations(db: DatabaseSync): DealRotationView[] {
  const rows = db.prepare(
    `SELECT dr.*, p.a_contract, p.b_contract
     FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
     WHERE p.mode != 'DONE'
     ORDER BY p.created_at, dr.deal_id`,
  ).all() as unknown as RotationQueryRow[];
  return rows.map(toRotationView);
}

export function hasActiveSliceDeal(db: DatabaseSync, sliceId: string): boolean {
  const direct = db.prepare(
    `SELECT 1 FROM deal_slice ds JOIN pair p ON p.id = ds.deal_id
     WHERE ds.slice_id = ? AND p.mode != 'DONE' LIMIT 1`,
  ).get(sliceId);
  if (direct) return true;
  const rot = db.prepare(
    `SELECT 1 FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
     WHERE (dr.from_slice_id = ? OR dr.to_slice_id = ?) AND p.mode != 'DONE' LIMIT 1`,
  ).get(sliceId, sliceId);
  return rot !== undefined;
}

/** An unfinished deal (any mode but DONE, HALTED included) touches the contract
 * directly or locks it as a rotation retained leg. */
export function inFlight(db: DatabaseSync, contract: string): boolean {
  const c = normContract(contract);
  const direct = db.prepare("SELECT 1 FROM pair WHERE mode != 'DONE' AND (upper(a_contract) = ? OR upper(b_contract) = ?) LIMIT 1").get(c, c);
  if (direct !== undefined) return true;
  const retained = db.prepare(
    `SELECT 1 FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
     WHERE p.mode != 'DONE' AND upper(dr.retained_contract) = ? LIMIT 1`,
  ).get(c);
  return retained !== undefined;
}

export function legsOn(db: DatabaseSync, contract: string): ContractState['legs'] {
  return db.prepare('SELECT slice_id AS sliceId, leg, side, qty FROM slice_leg WHERE account = ? AND contract = ? ORDER BY rowid')
    .all(ACCOUNT, normContract(contract)) as unknown as ContractState['legs'];
}

export function contractStateOf(db: DatabaseSync, contract: string): ContractState {
  const c = normContract(contract);
  const book = bookOf(db, c);
  return { contract: c, explained: book?.explained ?? null, flag: book?.flag ?? null, inFlight: inFlight(db, c), legs: legsOn(db, c) };
}

/** A slice holding `contract` the other way: a leg with quantity, or one an
 * unfinished open/add/rotate deal is filling. */
export function oppositeHolder(db: DatabaseSync, contract: string, side: SliceSide): string | null {
  const row = db.prepare(
    `SELECT sl.slice_id FROM slice_leg sl
     WHERE sl.account = ? AND sl.contract = ? AND sl.side != ?
       AND (sl.qty NOT IN ('0', '')
         OR EXISTS (
           SELECT 1 FROM deal_slice ds JOIN pair p ON p.id = ds.deal_id
           WHERE ds.slice_id = sl.slice_id AND ds.action != 'reduce' AND p.mode != 'DONE')
         OR EXISTS (
           SELECT 1 FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
           WHERE dr.to_slice_id = sl.slice_id AND p.mode != 'DONE'))
     LIMIT 1`,
  ).get(ACCOUNT, normContract(contract), side) as { slice_id: string } | undefined;
  return row?.slice_id ?? null;
}

/** Per slice leg: actual qty, what unfinished reduce or source-rotation deals still
 * reserve (both old changed leg and retained leg), and what is left to reduce. */
export function reducibleOf(db: DatabaseSync, slice: SliceView): Record<string, { qty: string; reserved: string; reducible: string }> {
  const rows = db.prepare(
    `SELECT ds.deal_id, ds.a_leg, ds.b_leg, p.target_qty FROM deal_slice ds JOIN pair p ON p.id = ds.deal_id
     WHERE ds.slice_id = ? AND ds.action = 'reduce' AND p.mode != 'DONE'`,
  ).all(slice.id) as Array<{ deal_id: string; a_leg: string; b_leg: string | null; target_qty: string }>;
  const rotRows = db.prepare(
    `SELECT dr.deal_id, dr.old_deal_leg, dr.old_slice_leg, dr.retained_from_leg, dr.migrated_qty, p.target_qty
     FROM deal_rotation dr JOIN pair p ON p.id = dr.deal_id
     WHERE dr.from_slice_id = ? AND p.mode != 'DONE'`,
  ).all(slice.id) as Array<{
    deal_id: string;
    old_deal_leg: 'A' | 'B';
    old_slice_leg: string;
    retained_from_leg: string;
    migrated_qty: string;
    target_qty: string;
  }>;
  const out: Record<string, { qty: string; reserved: string; reducible: string }> = {};
  for (const l of slice.legs) {
    let reserved = 0n;
    for (const r of rows) {
      const dealLeg = r.a_leg === l.leg ? 'A' : r.b_leg === l.leg ? 'B' : null;
      if (!dealLeg) continue;
      const left = fx(r.target_qty) - (filledOn(db, r.deal_id, dealLeg) ?? 0n);
      if (left > 0n) reserved += left;
    }
    for (const rot of rotRows) {
      if (rot.old_slice_leg === l.leg) {
        const left = fx(rot.target_qty) - (filledOn(db, rot.deal_id, rot.old_deal_leg) ?? 0n);
        if (left > 0n) reserved += left;
      } else if (rot.retained_from_leg === l.leg) {
        const left = fx(rot.target_qty) - fx(rot.migrated_qty);
        if (left > 0n) reserved += left;
      }
    }
    const left = fx(l.qty) - reserved;
    out[l.leg] = { qty: l.qty, reserved: fxStr(reserved), reducible: fxStr(left > 0n ? left : 0n) };
  }
  return out;
}

/** What unfinished reduce-only deal legs on `contract` may still take from the
 * position: target minus filled (an unreadable fill counts as nothing filled). */
export function pendingReduceOn(db: DatabaseSync, contract: string): string {
  const c = normContract(contract);
  const rows = db.prepare(
    `SELECT id, target_qty, CASE WHEN upper(a_contract) = ? AND a_reduce_only = 1 THEN 'A' ELSE 'B' END AS leg
     FROM pair WHERE mode != 'DONE' AND ((upper(a_contract) = ? AND a_reduce_only = 1) OR (upper(b_contract) = ? AND b_reduce_only = 1))`,
  ).all(c, c, c) as Array<{ id: string; target_qty: string; leg: 'A' | 'B' }>;
  let pending = 0n;
  for (const r of rows) {
    const left = fx(r.target_qty) - (filledOn(db, r.id, r.leg) ?? 0n);
    if (left > 0n) pending += left;
  }
  return fxStr(pending);
}
