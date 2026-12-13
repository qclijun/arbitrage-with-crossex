import type { LegLeverage, LegSpec, OrderRow, PairMode, PairRow, VenueAckStage } from './types';

export interface PairDbRow {
  id: string;
  mode: string;
  a_contract: string; a_side: string; a_lot: string; a_min_size: string; a_min_notional: string;
  a_tick: string; a_reduce_only: number;
  b_contract: string | null; b_side: string | null; b_lot: string | null;
  b_min_size: string | null; b_min_notional: string | null;
  b_tick: string | null; b_reduce_only: number;
  target_qty: string;
  limit_price: string | null;
  price_policy: string;
  auto_price_policy: string;
  deadline_at: number | null;
  maker_not_before: number;
  hedge_not_before: number;
  poc_rejects: number;
  hedge_reject_streak: number;
  reprice_count: number;
  entry_floor_reprice_count: number;
  last_maker_placement_at: number;
  post_only_rejects: number;
  book_outage_started_at: number;
  max_clip: string | null;
  clip_band_bp: number | null;
  entry_floor_bp: string | null;
  halt_reason: string | null;
  report_json: string | null;
  created_at: number;
  purpose: string | null;
  purpose_context: string | null;
  leverage_json: string | null;
  repeg_behind_bp: number | null;
  repeg_not_before: number;
  halt_kind: string | null;
  repeg_auto_bp: number | null;
}

export interface OrderDbRow {
  pair_id: string; leg: string; seq: number; client_id: string;
  kind: string; side: string; qty: string; price: string | null; tif: string;
  state: string; venue_order_id: string | null; cum_qty: string; avg_fill_price: string;
  close_reason: string | null; cancel_requested: number;
  quarantined_status: string | null; venue_reason: string | null; read_fail_streak: number;
  venue_ack?: number;
  created_at: number; resolved_at: number | null;
}

export function toPair(r: PairDbRow): PairRow {
  const a: LegSpec = {
    contract: r.a_contract,
    side: r.a_side as LegSpec['side'],
    lot: r.a_lot,
    minSize: r.a_min_size,
    minNotional: r.a_min_notional,
    tick: r.a_tick,
    ...(r.a_reduce_only ? { reduceOnly: true } : {}),
  };
  const b: LegSpec | null = r.b_contract
    ? {
        contract: r.b_contract,
        side: r.b_side as LegSpec['side'],
        lot: r.b_lot ?? '0.0001',
        minSize: r.b_min_size ?? '0',
        minNotional: r.b_min_notional ?? '0',
        tick: r.b_tick ?? '0.0001',
        ...(r.b_reduce_only ? { reduceOnly: true } : {}),
      }
    : null;
  return {
    id: r.id,
    mode: r.mode as PairMode,
    a,
    b,
    targetQty: r.target_qty,
    limitPrice: r.limit_price,
    pricePolicy: r.price_policy as PairRow['pricePolicy'],
    // `SELECT *` on a row written before the column existed yields `undefined`.
    // Falling back to `pricePolicy` would be wrong (a pinned legacy deal reads
    // 'fixed', which is not a valid family): 'touch' is the historical default,
    // and every pre-'best' deal was in fact a 'touch'-family deal.
    autoPricePolicy: (r.auto_price_policy as PairRow['autoPricePolicy']) ?? 'touch',
    deadlineAt: r.deadline_at,
    makerNotBefore: r.maker_not_before,
    hedgeNotBefore: r.hedge_not_before,
    pocRejects: r.poc_rejects,
    hedgeRejectStreak: r.hedge_reject_streak,
    // `SELECT *` on a row written before these columns existed yields
    // `undefined`. The defaults are load-bearing: `undefined + 1` is NaN and
    // `undefined >= cap` is false, which would silently disable the reprice cap.
    repriceCount: r.reprice_count ?? 0,
    entryFloorRepriceCount: r.entry_floor_reprice_count ?? 0,
    lastMakerPlacementAt: r.last_maker_placement_at ?? 0,
    postOnlyRejects: r.post_only_rejects ?? 0,
    bookOutageStartedAt: r.book_outage_started_at ?? 0,
    maxClip: r.max_clip,
    clipBandBp: r.clip_band_bp,
    entryFloorBp: r.entry_floor_bp,
    haltReason: r.halt_reason,
    reportJson: r.report_json,
    createdAt: r.created_at,
    purpose: r.purpose as PairRow['purpose'],
    purposeContext: r.purpose_context,
    leverage: r.leverage_json ? (JSON.parse(r.leverage_json) as LegLeverage[]) : null,
    repegBehindBp: r.repeg_behind_bp,
    repegAutoBp: r.repeg_auto_bp,
    repegNotBefore: r.repeg_not_before,
    haltKind: r.halt_kind as PairRow['haltKind'],
  };
}

export function toOrder(r: OrderDbRow): OrderRow {
  return {
    pairId: r.pair_id,
    leg: r.leg as OrderRow['leg'],
    seq: r.seq,
    clientId: r.client_id,
    kind: r.kind as OrderRow['kind'],
    side: r.side as OrderRow['side'],
    qty: r.qty,
    price: r.price,
    tif: r.tif as OrderRow['tif'],
    state: r.state as OrderRow['state'],
    venueOrderId: r.venue_order_id,
    cumQty: r.cum_qty,
    avgFillPrice: r.avg_fill_price,
    closeReason: r.close_reason,
    cancelRequested: (r.cancel_requested ? 1 : 0) as 0 | 1,
    quarantinedStatus: r.quarantined_status,
    venueReason: r.venue_reason,
    readFailStreak: r.read_fail_streak ?? 0,
    venueAck: (r.venue_ack ?? 0) as VenueAckStage,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

/** One finished two-leg deal's realized fills, verbatim journal strings —
 * consumed by the strategy route, which converts to numbers and seconds. */
export interface DealFillReportRow {
  /** The pair row's id — a stable identity for one execution, so the strategy
   * view can address a single deal's contribution to the entry cost. */
  dealId: string;
  aContract: string;
  aSide: string;
  bContract: string;
  bSide: string;
  aFilled: string;
  bFilled: string;
  aAvgFill: string;
  bAvgFill: string;
  createdAtMs: number;
}

/** Patchable pair fields (a patch is one small committed transaction). */
export interface PairPatch {
  mode?: PairMode;
  entryFloorBp?: string | null;
  limitPrice?: string | null;
  pricePolicy?: PairRow['pricePolicy'];
  autoPricePolicy?: PairRow['autoPricePolicy'];
  deadlineAt?: number | null;
  makerNotBefore?: number;
  hedgeNotBefore?: number;
  pocRejects?: number;
  hedgeRejectStreak?: number;
  repriceCount?: number;
  entryFloorRepriceCount?: number;
  lastMakerPlacementAt?: number;
  postOnlyRejects?: number;
  bookOutageStartedAt?: number;
  haltReason?: string | null;
  reportJson?: string | null;
  repegBehindBp?: number | null;
  repegNotBefore?: number;
  haltKind?: PairRow['haltKind'];
}

export interface OrderPatch {
  state?: OrderRow['state'];
  venueOrderId?: string | null;
  cumQty?: string;
  avgFillPrice?: string;
  closeReason?: string | null;
  cancelRequested?: 0 | 1;
  quarantinedStatus?: string | null;
  venueReason?: string | null;
  readFailStreak?: number;
  venueAck?: VenueAckStage;
  resolvedAt?: number | null;
}

export const PAIR_COLS: Record<keyof PairPatch, string> = {
  mode: 'mode',
  entryFloorBp: 'entry_floor_bp',
  limitPrice: 'limit_price',
  pricePolicy: 'price_policy',
  autoPricePolicy: 'auto_price_policy',
  deadlineAt: 'deadline_at',
  makerNotBefore: 'maker_not_before',
  hedgeNotBefore: 'hedge_not_before',
  pocRejects: 'poc_rejects',
  hedgeRejectStreak: 'hedge_reject_streak',
  repriceCount: 'reprice_count',
  entryFloorRepriceCount: 'entry_floor_reprice_count',
  lastMakerPlacementAt: 'last_maker_placement_at',
  postOnlyRejects: 'post_only_rejects',
  bookOutageStartedAt: 'book_outage_started_at',
  haltReason: 'halt_reason',
  reportJson: 'report_json',
  repegBehindBp: 'repeg_behind_bp',
  repegNotBefore: 'repeg_not_before',
  haltKind: 'halt_kind',
};

export const ORDER_COLS: Record<keyof OrderPatch, string> = {
  state: 'state',
  venueOrderId: 'venue_order_id',
  cumQty: 'cum_qty',
  avgFillPrice: 'avg_fill_price',
  closeReason: 'close_reason',
  cancelRequested: 'cancel_requested',
  quarantinedStatus: 'quarantined_status',
  venueReason: 'venue_reason',
  readFailStreak: 'read_fail_streak',
  venueAck: 'venue_ack',
  resolvedAt: 'resolved_at',
};
