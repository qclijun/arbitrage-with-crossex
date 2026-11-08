/** Full-quantity VWAP. Arithmetic stays rational until the decimal quote boundary. */
import { ZERO, add, cmp, decimal, div, exact, mul, sign, sub } from '../core/funding/exact';
import type { NormalizedBook } from '../core/estimate/books';
import type { Side } from './types';

// Public book adapters normalize levels to numbers. Expand their decimal
// exponent representation without floating-point arithmetic or fixed-place loss.
function level(value: number) {
  const [coefficient, exponent] = String(value).toLowerCase().split('e');
  const parsed = exact(coefficient);
  if (!parsed || exponent === undefined) return parsed;
  const places = Number(exponent);
  const scale = 10n ** BigInt(Math.abs(places));
  return mul(parsed, places < 0 ? { n: 1n, d: scale } : { n: scale, d: 1n });
}

export function depthQuote(book: NormalizedBook | null, side: Side, quantity: string): string | null {
  const qty = exact(quantity);
  if (!book || !qty || sign(qty) <= 0) return null;
  const bid = level(book.bids[0]?.[0]);
  const ask = level(book.asks[0]?.[0]);
  if (!bid || !ask || sign(bid) <= 0 || cmp(ask, bid) <= 0) return null;
  let remaining = qty;
  let cost = ZERO;
  for (const [rawPrice, rawSize] of side === 'BUY' ? book.asks : book.bids) {
    const price = level(rawPrice);
    const size = level(rawSize);
    if (!price || !size || sign(price) <= 0 || sign(size) <= 0) return null;
    const take = cmp(remaining, size) < 0 ? remaining : size;
    cost = add(cost, mul(take, price));
    remaining = sub(remaining, take);
    if (sign(remaining) === 0) return decimal(div(cost, qty));
  }
  return null;
}
