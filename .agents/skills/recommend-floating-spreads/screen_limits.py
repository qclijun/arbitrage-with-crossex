"""One batch of equal base units per pair, with venue limits applied before rounding."""

from decimal import Decimal
from math import lcm

from screen_cash import SIDES, dec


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


def full_sizes(source, old, new, cap, rules):
    """Sizes from the held reference price and the new pair's 24h median mids."""
    maker = new['role'].get('makerSide')
    if maker not in SIDES:
        return None
    new_book = new.get('book') or {}
    target_price = dec(new_book.get('shortMedMidUsd') or 0) or dec(new_book.get('longMedMidUsd') or 0)
    prices = [dec(source.get('referencePrice') or 0), target_price]
    if min(prices) <= 0:
        return None

    pairs = []
    for row, reference in zip((old, new), prices):
        orders = []
        for side in SIDES:
            symbol = row.get(side + 'Symbol')
            rule = rules.get(symbol) or {}
            key = 'maxLimitSize' if row is new and side == maker else 'maxMarketSize'
            orders.append((rule, key))
        cap = _apply_caps(reference, cap, orders)
        pairs.append((reference, cap, orders))

    sizes = []
    for price, row_cap, orders in pairs:
        qty = _lot_size(price, row_cap, orders)
        if not qty or any(qty * price < dec(rule.get('minNotional') or 0) for rule, _ in orders):
            return None
        cap = price * qty
        sizes.extend((qty, cap))
    return sizes
