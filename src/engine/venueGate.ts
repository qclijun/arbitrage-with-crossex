import { depthQuote } from './depth-quote';
/**
 * Gate CrossEx adapter for the VenuePort.
 *
 * Classification doctrine: a create failure is a DEFINITE reject only when the
 * venue answered with an ALLOWLISTED business label; every other shape — network
 * error, timeout, ANY 5xx, unmatched label — is UNKNOWN (per Binance's own
 * doctrine: "execution status is UNKNOWN and could have been a success").
 */
import { performance } from 'node:perf_hooks';
import { type ObservationContext, observeCall, recordObservation } from './observation';
import { CrossexLeverageRequest, CrossexOrderRequest } from 'gate-api';
import type { Clients } from '../core/clients';
import type { CrossExApi } from 'gate-api';
import type { WithEngineClient } from '../core/engine-transport';
import { fetchVenueBook, fetchVenueBookWithDiagnostics, type VenueBookFailure } from '../core/estimate/books';
import { formatRestPrice, parseSymbol } from '../core/numbers';
import { bestQuotePrice, isQuotableBook, topOf } from './bookQuality';
import type {
  CancelOutcome,
  CreateOutcome,
  LeverageOutcome,
  OrderSnapshot,
  ReadOutcome,
  Side,
  SweepResult,
  VenuePort,
} from './types';

/** Venue labels that constitute a DEFINITE business rejection of a create. */
const LEVERAGE_LABELS = /LEVERAGE|RISK_LIMIT/i;
const BAD_REQUEST_LABELS = /INVALID_PARAM|BAD_REQUEST|CONTRACT_NOT_FOUND|SYMBOL/i;
const DEFINITE_REJECT = [
  /POST_ONLY|POC_|IMMEDIATE/i,
  /BALANCE|MARGIN|INSUFFICIENT_(BALANCE|MARGIN|AVAILABLE|FUND)|NOT_ENOUGH/i,
  /MIN_NOTIONAL|SIZE_TOO_SMALL|MIN_SIZE|TOO_SMALL/i,
  /MAX_MARKET_SIZE|MAX_LIMIT_SIZE|SIZE_TOO_LARGE|TOO_LARGE/i,
  /SIGNIFICANT_FIGURES|PRICE/i,
  /REDUCE_ONLY/i,
  /ORDER_LIMIT_ERROR|MAX_ORDERS_ERROR/i,
  LEVERAGE_LABELS,
  BAD_REQUEST_LABELS,
];

/** Labels meaning "no further fills can occur" on a CANCEL (success-equivalent). */
const CANCEL_GONE = /ORDER_NOT_FOUND|ORDER_CLOSED|ORDER_FINISHED|CLIENT_ID_NOT_FOUND|NOT_FOUND/i;
/** Labels meaning "this order does not exist" on a READ. Deliberately EXCLUDES
 * ORDER_CLOSED/ORDER_FINISHED: those mean "exists and is terminal" — mapping
 * them to not-found would make every routinely-finished order read as absent
 * (quarantining healthy pairs). They classify as read errors instead, so the
 * loop keeps probing and the resolution ladder's history sweep finds the truth. */
const READ_GONE = /ORDER_NOT_FOUND|CLIENT_ID_NOT_FOUND/i;
/** The create allowlist's leverage and bad-request entries: the labels that
 * make a leverage change a DEFINITE refusal. Anything else is unknown and
 * left to the engine's read-back. */
const LEVERAGE_REJECT = [LEVERAGE_LABELS, BAD_REQUEST_LABELS];

interface GateErr {
  response?: { status?: number; data?: { label?: string; message?: string } };
  message?: string;
}

function labelOf(err: unknown): string | null {
  const e = err as GateErr;
  const label = e?.response?.data?.label;
  const status = e?.response?.status;
  // Only 4xx responses with a label are candidates for a definitive verdict: a
  // 5xx may have been emitted AFTER the venue processed the request.
  if (!label || status === undefined || status >= 500) return null;
  return label;
}

function snapshotOf(o: {
  orderId?: unknown;
  state?: unknown;
  reason?: unknown;
  executedQty?: unknown;
  executedAvgPrice?: unknown;
  executedAmount?: unknown;
  createTime?: unknown;
  updateTime?: unknown;
}): OrderSnapshot {
  const createTime = Number(o.createTime);
  const updateTime = Number(o.updateTime);
  return {
    venueOrderId: String(o.orderId ?? ''),
    rawStatus: String(o.state ?? ''),
    cumQty: String(o.executedQty ?? '0') || '0',
    // executed_avg_price is '0'/'' until a fill; numToDec caps it to an
    // fx-safe plain decimal (no exponent, ≤12 dp) or null → '0'. Deribit's
    // executedAvgPrice is cut to the tick (2026-11-20 DOGE: 0.05801 for a
    // 0.0580194 VWAP), so amount/qty wins when both are positive.
    avgFillPrice: numToDec(Number(o.executedAmount) / Number(o.executedQty)) ?? numToDec(o.executedAvgPrice) ?? '0',
    reason: String(o.reason ?? ''),
    ...(createTime > 0 ? { createTime } : {}),
    ...(updateTime > 0 ? { updateTime } : {}),
  };
}

/** Format a float price as a plain decimal string the exact-arithmetic layer
 * accepts: never exponential notation, capped at 12 decimals. Null for
 * non-positive/non-finite values. */
function numToDec(px: unknown): string | null {
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) return null;
  const s = n.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  return s === '0' ? null : s;
}

export function gateVenue(getClients: () => Clients,
  withClient: WithEngineClient = async fn => fn(getClients().crossEx)): VenuePort {

  // Short-TTL memo for the slow public book fetches (esp. Hyperliquid): the loop
  // may re-tick every ~150ms while actively hedging, and a fresh book that often
  // adds no value but can stall the whole loop on a slow venue. 1s keeps prices
  // fresh enough for sizing/pegging while making back-to-back ticks cheap.
  const PRICE_TTL_MS = 1_000;
  const priceCache = new Map<string, { at: number; receivedAt: number; storedMono: number; value: string | null }>();
  const priceInflight = new Map<string, Promise<string | null>>();
  const entryQuoteFailures = new Map<string, VenueBookFailure | null>();
  // No two-sided book: fall back to the held position's mark, so a close can still size.
  const heldMark = async (contract: string): Promise<string | null> =>
    withClient(async client => {
      const { body } = await client.listCrossexPositions({ symbol: contract });
      const held = (body ?? []).find((p) => p.symbol?.toUpperCase() === contract.toUpperCase() && Number(p.positionQty) !== 0);
      const mark = Number(held?.markPrice);
      return mark > 0 ? numToDec(mark) : null;
    });
  const cachedPrice = async (key: string, contract: string, fetch: () => Promise<string | null>, evidence?: ObservationContext, fresh = false): Promise<string | null> => {
    const hit = fresh ? undefined : priceCache.get(key);
    const nowMs = Date.now();
    if (hit && nowMs - hit.at < PRICE_TTL_MS) {
      recordObservation(evidence, 'cache', { contract, cacheKey: key, cacheHit: true, cacheWrittenUtcMs: hit.receivedAt,
        cacheResidenceMs: performance.now() - hit.storedMono, outcome: hit.value === null ? 'unknown' : 'ok' });
      return hit.value;
    }
    const existing = priceInflight.get(key);
    if (existing) return existing;
    const request = (async () => {
      const value = await fetch();
      const receivedAt = Date.now();
      priceCache.set(key, { at: nowMs, receivedAt, storedMono: performance.now(), value });
      recordObservation(evidence, 'cache', { contract, cacheKey: key, cacheHit: false, cacheWrittenUtcMs: receivedAt,
        receivedUtcMs: receivedAt, cacheResidenceMs: 0, outcome: value === null ? 'unknown' : 'ok' });
      return value;
    })();
    priceInflight.set(key, request);
    try { return await request; }
    finally { if (priceInflight.get(key) === request) priceInflight.delete(key); }
  };

  const getByVenueId = async (client: CrossExApi, venueOrderId: string, evidence?: ObservationContext): Promise<ReadOutcome> => {
    try {
      const { body } = await observeCall(evidence, 'sdk-order-read', { order: venueOrderId }, () => client.getCrossexOrder(venueOrderId));
      return { kind: 'found', snapshot: snapshotOf(body) };
    } catch (err) {
      const label = labelOf(err);
      if (label && READ_GONE.test(label)) return { kind: 'notFound' };
      return { kind: 'error', message: (err as Error).message ?? String(err) };
    }
  };

  return {
    async create(req, evidence): Promise<CreateOutcome> {
      return withClient<CreateOutcome>(async client => {
        const order = new CrossexOrderRequest();
        order.symbol = req.contract;
        order.side = req.side === 'BUY' ? CrossexOrderRequest.Side.BUY : CrossexOrderRequest.Side.SELL;
        order.type = req.price ? CrossexOrderRequest.Type.LIMIT : CrossexOrderRequest.Type.MARKET;
        order.timeInForce =
          req.tif === 'poc' ? CrossexOrderRequest.TimeInForce.POC : CrossexOrderRequest.TimeInForce.IOC;
        order.qty = req.qty;
        if (req.price) order.price = req.price;
        if (req.reduceOnly) order.reduceOnly = CrossexOrderRequest.ReduceOnly.True;
        order.text = req.clientText;
        try {
          const { body } = await observeCall(evidence, 'sdk-create', { client: req.clientText, contract: req.contract, quantity: req.qty },
            () => client.createCrossexOrder({ crossexOrderRequest: order }));
          // The create response carries ONLY {orderId, text} (CrossexOrderActionResponse)
          // — no status/fill. Follow up with one read so the loop gets a real
          // snapshot (this is also what detects a POC accepted-then-insta-cancel).
          const venueOrderId = String(body.orderId ?? '');
          recordObservation(evidence, 'order-linked', { client: req.clientText, order: venueOrderId });
          try {
            const { body: full } = await observeCall(evidence, 'sdk-confirm', { client: req.clientText, order: venueOrderId },
              () => client.getCrossexOrder(venueOrderId));
            return { kind: 'ok', snapshot: snapshotOf(full) };
          } catch {
            // The order IS accepted (create succeeded); the confirm read just
            // failed. 'NEW' keeps it non-blocking; `unconfirmed` keeps venueAck=0.
            return {
              kind: 'ok',
              snapshot: { venueOrderId, rawStatus: 'NEW', cumQty: '0', avgFillPrice: '0', reason: '', unconfirmed: true },
            };
          }
        } catch (err) {
          const label = labelOf(err);
          if (label && DEFINITE_REJECT.some((re) => re.test(label))) {
            return { kind: 'reject', label, message: (err as GateErr).response?.data?.message ?? label };
          }
          return { kind: 'unknown', message: (err as Error).message ?? String(err) };
        }
      }).catch(err => ({ kind: 'unknown' as const, message: (err as Error).message }));
    },

    async cancel(ref, evidence): Promise<CancelOutcome> {
      return withClient<CancelOutcome>(async client => {
        const id = ref.venueOrderId ?? ref.clientText;
        try {
          await observeCall(evidence, 'sdk-cancel', { client: ref.clientText, order: ref.venueOrderId }, () => client.cancelCrossexOrder(id));
          return { kind: 'ok' };
        } catch (err) {
          const label = labelOf(err);
          if (label && CANCEL_GONE.test(label)) return { kind: 'ok' }; // already terminal = success
          return { kind: 'unknown', message: (err as Error).message ?? String(err) };
        }
      }).catch(err => ({ kind: 'unknown' as const, message: (err as Error).message }));
    },

    async getOrder(ref, evidence): Promise<ReadOutcome> {
      // Live-verified (2026-07-23 smoke): getCrossexOrder accepts the client
      // text as the order-id path param — while the order is live AND well past
      // the documented 60s post-terminal window. One authoritative GET either
      // way; no listing scans in the hot path.
      return withClient(client => getByVenueId(client, ref.venueOrderId ?? ref.clientText, evidence))
        .catch(err => ({ kind: 'error' as const, message: (err as Error).message }));
    },

    async setLeverage(contract, leverage, evidence): Promise<LeverageOutcome> {
      return withClient<LeverageOutcome>(async client => {
        const request = new CrossexLeverageRequest();
        request.symbol = contract;
        request.leverage = leverage;
        try {
          await observeCall(evidence, 'sdk-leverage', { contract }, () => client.updateCrossexPositionsLeverage({ crossexLeverageRequest: request }));
          return { kind: 'ok' };
        } catch (err) {
          const label = labelOf(err);
          if (label && LEVERAGE_REJECT.some((re) => re.test(label))) {
            return { kind: 'reject', label, message: (err as GateErr).response?.data?.message ?? label };
          }
          return { kind: 'unknown', message: (err as Error).message ?? String(err) };
        }
      }).catch(err => ({ kind: 'unknown' as const, message: (err as Error).message }));
    },

    async readLeverage(contract, evidence): Promise<string | null> {
      return withClient(async client => {
        const { body } = await observeCall(evidence, 'sdk-leverage-read', { contract }, () => client.getCrossexPositionsLeverage({ symbols: contract }));
        const raw: unknown = body?.[contract];
        const value = typeof raw === 'number' ? String(raw) : raw;
        return typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? value : null;
      }).catch(() => null);
    },

    async sweepForOrder(contract, clientText, fromMs, evidence): Promise<SweepResult> {
      return withClient(async client => {
        // Live-verified (2026-07-23 smoke, both runs): /crossex/history_orders
        // takes `from` in MILLISECONDS — seconds get 400/COMMON_PARAM_BIND_ERROR.
        // Symbol-filtered + ms-time-bounded + paginated to exhaustion: 'covered'
        // is true only when every read succeeded and the final page was short
        // (the listing provably spanned [fromMs, now]). The direct GET-by-text
        // pre-check resolves most in-doubt orders before any listing is touched.
        try {
          const byText = await getByVenueId(client, clientText, evidence); // cheap authoritative pre-check
          if (byText.kind === 'found') return { covered: true, found: byText.snapshot };
          const open = (await client.listCrossexOpenOrders({ symbol: contract })).body ?? [];
          const liveHit = open.find((o) => String(o.text ?? '') === clientText);
          if (liveHit) return { covered: true, found: snapshotOf(liveHit) };
          const limit = 100;
          for (let page = 1; page <= 50; page++) {
            const rows =
              (await client.listCrossexHistoryOrders({ symbol: contract, from: fromMs, limit, page }))
                .body ?? [];
            const hit = rows.find((o) => String(o.text ?? '') === clientText);
            if (hit) return { covered: true, found: snapshotOf(hit) };
            if (rows.length < limit) return { covered: true }; // exhausted the window
          }
          return { covered: false }; // page cap hit — do NOT claim absence
        } catch {
          return { covered: false };
        }
      }).catch(() => ({ covered: false }));
    },

    async touch(contract: string, side: Side, tick: string, evidence?: ObservationContext): Promise<string | null> {
      return cachedPrice(`touch:${contract}:${side}:${tick}`, contract, async () => {
      try {
        const { exchange, base, quote } = parseSymbol(contract);
        const book = await observeCall(evidence, 'public-book', { contract }, () => fetchVenueBook(exchange, base, quote));
        const bid = Number(book?.bids?.[0]?.[0]);
        const ask = Number(book?.asks?.[0]?.[0]);
        // The maker rests ONE bid–ask gap BEHIND the touch: BUY at
        // bid − (ask − bid), SELL at ask + (ask − bid). Degenerate books
        // (one-sided, crossed, or an offset that would go non-positive) fall
        // back to the plain same-side touch. The result is formatted for the
        // venue (tick-snap + Hyperliquid 5-sig-fig cap) — a raw HL touch with
        // 6 sig figs is rejected at create.
        let px: number;
        if (Number.isFinite(bid) && Number.isFinite(ask) && ask > bid) {
          const behind = side === 'BUY' ? 2 * bid - ask : 2 * ask - bid;
          px = behind > 0 ? behind : side === 'BUY' ? bid : ask;
        } else {
          px = side === 'BUY' ? bid : ask;
        }
        if (!Number.isFinite(px) || px <= 0) return null;
        // formatRestPrice, not formatLimitPrice: this price is about to REST
        // post-only. A nearest-tick snap (and the nearest-mode 5-sig-fig cap)
        // can push a BUY up onto the ask, which the venue insta-rejects as
        // would-cross — and with pricePolicy 'fixed' the same price is re-placed
        // every retry until the POC budget kills the deal.
        return formatRestPrice(px, side, contract, tick);
      } catch {
        return null;
      }
      }, evidence);
    },

    async bestQuote(contract: string, side: Side, tick: string, evidence?: ObservationContext): Promise<string | null> {
      // Deliberately a SEPARATE cache key from `touch`: same raw levels, but the
      // 'best' price is the bare best (no one-gap offset), and the two policies
      // may coexist on the same contract across deals.
      return cachedPrice(`best:${contract}:${side}:${tick}`, contract, async () => {
      try {
        const { exchange, base, quote } = parseSymbol(contract);
        const { book } = await observeCall(evidence, 'public-book', { contract }, () => fetchVenueBookWithDiagnostics(exchange, base, quote));
        // The shared availability predicate: both sides present, both positive
        // finite, and ask > bid. A degenerate book (one-sided, crossed) is NOT
        // quotable — return null so the loop places/replaces nothing rather than
        // reading a broken book as a price.
        return bestQuotePrice(topOf(book?.bids?.[0]?.[0], book?.asks?.[0]?.[0]), side, contract, tick);
      } catch {
        return null;
      }
      }, evidence);
    },

    async takerQuote(contract: string, side: Side, qty: string, evidence?: ObservationContext, fresh = false): Promise<string | null> {
      const key = `depth:${contract}:${side}:${qty}`;
      return cachedPrice(key, contract, async () => {
        try {
          const { exchange, base, quote } = parseSymbol(contract);
          const { book, failure } = await observeCall(evidence, 'public-book', { contract }, () => fetchVenueBookWithDiagnostics(exchange, base, quote));
          entryQuoteFailures.set(key, failure);
          return depthQuote(book, side, qty);
        } catch {
          entryQuoteFailures.set(key, { category: 'unexpected', stage: 'book', httpStatus: null, errorCode: null, elapsedMs: 0 });
          return null;
        }
      }, evidence, fresh);
    },

    entryQuoteFailure(contract, side, qty) {
      return entryQuoteFailures.get(`depth:${contract}:${side}:${qty}`) ?? null;
    },

    async refPrice(contract: string, requireQuotableBook = false, evidence?: ObservationContext): Promise<string | null> {
      return cachedPrice(`${requireQuotableBook ? 'quotable-ref' : 'ref'}:${contract}`, contract, async () => {
      try {
        const { exchange, base, quote } = parseSymbol(contract);
        const book = await observeCall(evidence, 'public-book', { contract }, () => fetchVenueBook(exchange, base, quote));
        if (requireQuotableBook) {
          const top = topOf(book?.bids?.[0]?.[0], book?.asks?.[0]?.[0]);
          return isQuotableBook(top) ? numToDec((top.bid + top.ask) / 2) : null;
        }
        const bid = book?.bids?.[0]?.[0];
        const ask = book?.asks?.[0]?.[0];
        if (Number.isFinite(bid) && Number.isFinite(ask)) {
          return numToDec(((bid as number) + (ask as number)) / 2);
        }
        return await heldMark(contract);
      } catch {
        return null;
      }
      }, evidence);
    },
  };
}
