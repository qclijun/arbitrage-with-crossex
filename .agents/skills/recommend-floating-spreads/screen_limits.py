"""One batch of equal base units per pair, with venue limits applied before rounding."""

from decimal import Decimal
from math import lcm

from screen_cash import SIDES, dec


def midpoint(book):
    mid = dec(book.get('mid') or 0)
    if mid > 0:
        return mid
    bid, ask = (dec(book.get(k) or 0) for k in ('bestBid', 'bestAsk'))
    return (bid + ask) / 2 if 0 < bid <= ask else Decimal(0)


def _apply_caps(price, cap, orders):
    for rule, key in orders:
        if rule.get(key) is not None:
            cap = min(cap, price * dec(rule[key]))
    return cap


def shared_size(source, old, new, side, cap, rules):
    """Trade only units permitted on both changed legs, never round a cap up."""
    price = dec(source.get('referencePrice') or 0)
    if price <= 0:
        return None
    orders = [(rules.get(row.get(side + 'Symbol')) or {}, 'maxMarketSize') for row in (old, new)]
    return _lot_size(price, _apply_caps(price, cap, orders), orders)


def _lot_size(price, cap, orders):
    steps = [dec(rule.get('lotSize') or 0) for rule, _ in orders]
    if min(steps) <= 0:
        return None
    scale = 10 ** max(0, *(-x.as_tuple().exponent for x in steps))
    step = Decimal(lcm(*(int(x * scale) for x in steps))) / scale
    units = (cap // (price * step)) * step
    if units <= 0 or any(units < dec(rule.get('minSize') or 0) for rule, _ in orders):
        return None
    return units


def full_sizes(source, old, new, cap, books, rules):
    prices = [dec(source.get('referencePrice') or 0)]
    maker = new['role'].get('makerSide')
    if maker not in SIDES:
        return None
    target_price = (midpoint(books.get(new.get('shortSymbol')) or {})
                    or midpoint(books.get(new.get('longSymbol')) or {}))
    prices.append(target_price)
    if min(prices) <= 0:
        return None

    pairs = []
    for row, reference in zip((old, new), prices):
        orders, touches = [], []
        for side in SIDES:
            symbol = row.get(side + 'Symbol')
            rule = rules.get(symbol) or {}
            key = 'maxLimitSize' if row is new and side == maker else 'maxMarketSize'
            ask = (side == 'short') if row is old else maker == 'short'
            touch = dec((books.get(symbol) or {}).get('bestAsk' if ask else 'bestBid') or 0)
            if touch <= 0:
                return None
            orders.append((rule, key))
            touches.append(touch)
        cap = _apply_caps(reference, cap, orders)
        pairs.append((reference, orders, touches))

    sizes = []
    for price, orders, touches in pairs:
        qty = _lot_size(price, cap, orders)
        if not qty or any(qty * px < dec(rule.get('minNotional') or 0)
                          for (rule, _), px in zip(orders, touches)):
            return None
        cap = price * qty
        sizes.extend((qty, cap))
    return sizes
