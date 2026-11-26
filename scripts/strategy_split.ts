/**
 * Which dollars belong to a locked spread and which to a floating one.
 *
 * The account runs two constructions side by side (docs/OPPORTUNITY-SCREENING.zh-CN.md):
 *
 *   fixed    — a locked Boros rate (4-leg `singles`, or 3-leg `spread`) plus the
 *              perps that hedge it. Boros settlement is the fixed side; the
 *              hedge's own funding is the floating side that cancels.
 *   floating — a `funding-two-leg` slice: two perps whose funding spread IS the
 *              return, with no Boros leg anywhere.
 *
 * The venue keeps ONE position per contract, so a contract both kinds use
 * (OKX ETH = 3.988 fixed + 1.795 floating) arrives as one positionId and one
 * funding stream. Splitting it needs the sub-book size at every settlement, so
 * the slice record supplies the floating size from its creation onward and the
 * residual (position − floating) is assumed to have held since then. That
 * assumption is exact for a coin with no Boros leg — DOGE is nothing but
 * slices — and is wrong only if the FIXED book was resized inside the window,
 * which the caller reports as a problem rather than hiding.
 *
 * Nothing here guesses a coin that the symbol does not name, and a position the
 * venue no longer holds cannot be placed at all: both count as `unknown`.
 */

/** A coin's construction: a locked Boros spread, a floating pair, or unattributable. */
export type SpreadKind = 'fixed' | 'floating' | 'unknown';

/** One open venue position, signed: negative qty is a short. */
export interface StrategyPosition {
  positionId: string;
  symbol: string;
  qty: number;
  /** Venue-reported initial margin (USD) for this position, 0 when it reports none. */
  marginUsd: number;
}

/** One leg of one `funding-two-leg` slice (unit: base coin). */
export interface StrategySliceLeg {
  contract: string;
  side: 'short' | 'long';
  qty: number;
  createdAtSec: number;
}

export interface PositionRef {
  symbol: string;
  side: 'short' | 'long';
  /** Base coin the contract names, or null when the symbol carries none. */
  coin: string | null;
}

export interface StrategySplit {
  /** positionId → the contract and coin its funding stream belongs to. */
  position: Map<string, PositionRef>;
  /** Floating share of `${symbol}|${side}` funding at `sec`, in [0, 1]. */
  share: (symbol: string, side: 'short' | 'long', sec: number) => number;
  /** The same share for a feed that names the contract but not the side (fills). */
  shareEither: (symbol: string, sec: number) => number;
  /** Coins whose residual (non-slice) quantity is a locked Boros hedge. */
  fixedCoins: Set<string>;
  /** Venue initial margin per `${symbol}|${side}` — the perp side of capital. */
  perpMargin: Map<string, number>;
  /**
   * Boros initial margin per coin, off the position page. `null` when the page
   * could not be read: a fixed bucket's capital would then be understated, so
   * it reports no return rather than a flattering one.
   */
  borosMargin: Map<string, number> | null;
  /** Everything the split could not place; reported, never silently zeroed. */
  problems: string[];
}

/** `GATE_FUTURE_BTC_USDT` → `BTC`; a symbol without a coin segment → null. */
export function coinOfSymbol(symbol: string): string | null {
  const parts = symbol.split('_');
  return parts.length >= 3 && parts[1] === 'FUTURE' && parts[2] ? parts[2] : null;
}

const keyOf = (symbol: string, side: string) => `${symbol}|${side}`;

export function buildStrategySplit(input: {
  positions: StrategyPosition[];
  slices: StrategySliceLeg[];
  /** Coins with a live Boros leg; their residual perp quantity is a hedge. */
  borosCoins: Iterable<string>;
  /** Boros initial margin per coin; null when that read failed. */
  borosMargin?: Record<string, number> | null;
}): StrategySplit {
  const problems: string[] = [];
  const position = new Map<string, PositionRef>();
  const held = new Map<string, number>();
  const perpMargin = new Map<string, number>();
  for (const p of input.positions) {
    if (!Number.isFinite(p.qty) || p.qty === 0) continue;
    const side = p.qty < 0 ? 'short' as const : 'long' as const;
    const key = keyOf(p.symbol, side);
    held.set(key, (held.get(key) ?? 0) + Math.abs(p.qty));
    if (Number.isFinite(p.marginUsd) && p.marginUsd > 0) {
      perpMargin.set(key, (perpMargin.get(key) ?? 0) + p.marginUsd);
    }
    position.set(p.positionId, { symbol: p.symbol, side, coin: coinOfSymbol(p.symbol) });
  }

  const legs = new Map<string, StrategySliceLeg[]>();
  const floatingNow = new Map<string, number>();
  for (const leg of input.slices) {
    if (!Number.isFinite(leg.qty) || leg.qty <= 0) continue;
    const key = keyOf(leg.contract, leg.side);
    legs.set(key, [...(legs.get(key) ?? []), leg]);
    floatingNow.set(key, (floatingNow.get(key) ?? 0) + leg.qty);
  }

  const fixedQty = new Map<string, number>();
  for (const [key, qty] of held) {
    const floating = floatingNow.get(key) ?? 0;
    if (floating > qty + 1e-9) {
      problems.push(`${key}: slices hold ${floating} but the venue position is ${qty} — the difference is not classified`);
    }
    fixedQty.set(key, Math.max(0, qty - floating));
  }
  for (const [key, qty] of floatingNow) {
    if (!held.has(key)) problems.push(`${key}: slice holds ${qty} with no open position — its funding cannot be placed on a coin`);
  }

  const floatingAt = (key: string, sec: number): number =>
    (legs.get(key) ?? []).reduce((sum, leg) => (leg.createdAtSec <= sec ? sum + leg.qty : sum), 0);

  const share = (symbol: string, side: 'short' | 'long', sec: number): number => {
    const key = keyOf(symbol, side);
    // No live position for the contract: nothing can be placed, so nothing is.
    if (!held.has(key)) return 0;
    const floating = floatingAt(key, sec);
    const denominator = floating + (fixedQty.get(key) ?? 0);
    return denominator > 0 ? Math.min(1, floating / denominator) : 0;
  };

  const shareEither = (symbol: string, sec: number): number => {
    const parts = (['short', 'long'] as const).map((side) => {
      const key = keyOf(symbol, side);
      const floating = floatingAt(key, sec);
      return { floating, fixed: fixedQty.get(key) ?? 0 };
    });
    const floating = parts.reduce((a, p) => a + p.floating, 0);
    const denominator = parts.reduce((a, p) => a + p.floating + p.fixed, 0);
    const anyHeld = (['short', 'long'] as const).some((side) => held.has(keyOf(symbol, side)));
    return anyHeld && denominator > 0 ? Math.min(1, floating / denominator) : 0;
  };

  const fixedCoins = new Set(input.borosCoins);
  const borosMargin = input.borosMargin === undefined || input.borosMargin === null
    ? null
    : new Map(Object.entries(input.borosMargin).map(([coin, usd]) => [coin, Number(usd)]));
  if (borosMargin) {
    // A fixed bucket's capital is perps + Boros. Borrowing the perp figure alone
    // would overstate its return, so a missing leg is named, not filled with 0.
    const coins = new Set([...position.values()].map((r) => r.coin).filter((c): c is string => c !== null));
    for (const coin of coins) {
      if (fixedCoins.has(coin) && !borosMargin.has(coin)) {
        problems.push(`${coin}: 页面未给 Boros 保证金 — 固定利差的保证金与年化留空`);
      }
    }
  }

  return { position, share, shareEither, fixedCoins, perpMargin, borosMargin, problems };
}

/** Kind a coin's residual (non-slice) quantity belongs to. */
export function residualKind(split: StrategySplit, coin: string | null): SpreadKind {
  if (!coin) return 'unknown';
  return split.fixedCoins.has(coin) ? 'fixed' : 'unknown';
}
