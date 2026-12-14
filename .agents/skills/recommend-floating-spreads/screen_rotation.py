"""Compare holding and replacing the same matched size at a common exit date."""

from decimal import Decimal
from math import lcm

from screen_cash import HORIZONS, SIDES, apr, borrow, dec
from screen_margin import assess_margin, position_map
from screen_scoring import pair_key


def _matches(old, new, side):
    symbol = old.get(side + 'Symbol')
    if symbol and new.get(side + 'Symbol'):
        return symbol == new[side + 'Symbol']
    return all(old[k] == new[k] for k in ('coin', side + 'Venue', side + 'Quote'))


def _shared_size(source, old, new, side, cap, rules):
    """Trade only units permitted on both changed legs, never round a cap up."""
    price = dec(source.get('referencePrice') or 0)
    if price <= 0:
        return None
    limits = [rules.get(row.get(side + 'Symbol')) or {} for row in (old, new)]
    steps = [dec(rule.get('lotSize') or 0) for rule in limits]
    if min(steps) <= 0:
        return None
    scale = 10 ** max(0, *(-x.as_tuple().exponent for x in steps))
    step = Decimal(lcm(*(int(x * scale) for x in steps))) / scale
    units = (cap // (price * step)) * step
    if units <= 0 or any(units < dec(rule.get('minSize') or 0) for rule in limits):
        return None
    return units


def _replace_leg(old, new, side, qty, books, rules):
    """Sell the outgoing long and buy its replacement, or the reverse for shorts."""
    trades = []
    cash = Decimal(0)
    reserve = Decimal(0)
    for row, closing in ((old, True), (new, False)):
        symbol = row.get(side + 'Symbol')
        book = books.get(symbol) or {}
        rule = rules.get(symbol) or {}
        buy = (side == 'short') == closing
        price = dec(book.get('bestAsk' if buy else 'bestBid') or 0)
        mid = dec(book.get('mid') or 0)
        value = price * qty
        if price <= 0 or value < dec(rule.get('minNotional') or 0):
            return None
        if rule.get('maxMarketSize') is not None and qty > dec(rule['maxMarketSize']):
            return None
        fee = value * dec(row['role'][side + 'TakerFeeBp']) / 10000
        trades.append((row, side, fee, 0))
        cash += fee + (value if buy else -value)
        reserve += max(0, fee) + (abs(price - mid) * qty if mid else 0)
    return cash, trades, reserve


def _exit(row, size):
    book = row.get('book') or {}
    spread = book.get('closeMakerExit7dMedBp')
    if spread is not None and book.get('bookStatus') == 'ok' and row['role']['feesVerified']:
        return size * (dec(row['role']['entryFeeBp']) - dec(spread)) / 10000


def _full(old, new, size):
    live = (old.get('book') or {}).get('liveCloseBothTakerBp')
    entry = (new.get('book') or {}).get('liveEntrySpreadBp')
    if live is None or entry is None:
        return None
    trades = [(row, side, size * dec(row['role'][side + fee]) / 10000, 0)
              for row, fee in ((old, 'TakerFeeBp'), (new, 'EntryFeeBp')) for side in SIDES]
    fees = sum(t[2] for t in trades)
    cost = fees - size * (dec(live) + dec(entry)) / 10000
    return cost, trades, max(cost, fees, 0)


def _compare(source, old, new, account, cap, positions, books, rules):
    shared = [side for side in SIDES if _matches(old, new, side)]
    sides = [side for side in SIDES if side not in shared]
    result = {'targetId': new['id'], 'periods': {}, 'marginStatus': 'UNKNOWN',
              'retainedSide': shared[0] if shared else None, 'executionVerified': False}
    if not cap:
        return {**result, 'missing': 'no verified reducible size'}
    if not sides or apr(old) is None or apr(new) is None:
        return {**result, 'missing': 'contract or APR'}
    if any(source.get(s + 'Symbol') and source[s + 'Symbol'] != old.get(s + 'Symbol') for s in SIDES):
        return {**result, 'missing': 'source contract mismatch'}

    if shared:
        retained = shared[0]
        if not old.get(retained + 'Symbol') or not new.get(retained + 'Symbol'):
            return {**result, 'missing': 'shared contract'}
        qty = _shared_size(source, old, new, sides[0], cap, rules)
        if not qty:
            return {**result, 'missing': 'shared lot or size'}
        size = qty * dec(source['referencePrice'])
        change = _replace_leg(old, new, sides[0], qty, books, rules)
        result['retainedSymbol'] = old[retained + 'Symbol']
    else:
        size = cap
        px = dec(source.get('referencePrice') or 0)
        qty = size / px if px else None
        change = _full(old, new, size)
    result.update(notionalUsd=size, sourceQty=qty)
    old_exit, new_exit = _exit(old, size), _exit(new, size)
    if change is None or old_exit is None or new_exit is None:
        return {**result, 'missing': 'quotes, fees or order limits'}
    cost, trades, reserve = change
    credit = borrow(account, trades)
    if not credit:
        return {**result, 'missing': 'borrow'}

    result.update(assess_margin(account, positions, old, new, sides, size, qty, reserve))
    fixed = cost + new_exit - old_exit
    old_annual = size * apr(old) / 100
    new_annual = size * apr(new) / 100 - credit['annualInterestDeltaUsd']
    daily = (new_annual - old_annual) / 365
    result.update({
        'transitionUsd': cost, 'oldCloseLaterUsd': old_exit, 'newCloseLaterUsd': new_exit,
        'borrow': credit, 'incrementalCostUsd': fixed, 'dailyDeltaUsd': daily,
        'paybackDays': max(Decimal(0), fixed) / daily if daily > 0 else None,
        'paybackStatus': 'NO_CARRY_GAIN' if daily <= 0 else 'IMMEDIATE' if fixed <= 0 else 'FINITE',
    })
    for h in HORIZONS:
        hold = old_annual * h / 365 - old_exit
        switch = new_annual * h / 365 - cost - new_exit
        result['periods'][str(h)] = {'holdUsd': hold, 'switchUsd': switch, 'deltaUsd': switch - hold}
    return result


def compare_rotations(report, rows, positions_data, books, rules):
    by_key = {pair_key(r): r for r in rows}
    positions = position_map(positions_data)
    h = str(report['horizonDays'])
    priority = ('IMPROVING', 'PASS', 'RISK_REDUCTION_ONLY', 'HOLD', 'BLOCKED', 'UNKNOWN')
    for source in report['rotationSources']:
        old = by_key.get(pair_key(source))
        cap = min(dec(report['notionalUsd']), dec(source['notionalUsd']), dec(source['reducibleUsd']))
        comparisons = []
        for new in report['recommended']:
            if pair_key(source) == pair_key(new):
                continue
            if not old or not report['accountComparison']:
                x = {'targetId': new['id'], 'periods': {}, 'missing': 'source or account',
                     'marginStatus': 'UNKNOWN'}
            else:
                x = _compare(source, old, new, report['account'], cap, positions, books, rules)
            delta = x['periods'].get(h, {}).get('deltaUsd')
            category = x['marginStatus']
            if category in ('IMPROVING', 'PASS') and (delta <= 0 or x['dailyDeltaUsd'] <= 0):
                category = 'HOLD'
            x['category'] = category
            comparisons.append(x)
        comparisons.sort(key=lambda x: (priority.index(x['category']),
                                        -x['periods'].get(h, {}).get('deltaUsd', Decimal('-Infinity'))))
        source['comparisons'] = comparisons
