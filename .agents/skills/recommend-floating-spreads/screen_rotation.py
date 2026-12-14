"""Compare holding and replacing the same matched size at a common exit date."""

from decimal import Decimal
from screen_limits import full_sizes, shared_size

from screen_cash import HORIZONS, SIDES, apr, borrow, dec
from screen_margin import assess_margin, position_map
from screen_scoring import pair_key


def _matches(old, new, side):
    symbol = old.get(side + 'Symbol')
    if symbol and new.get(side + 'Symbol'):
        return symbol == new[side + 'Symbol']
    return all(old[k] == new[k] for k in ('coin', side + 'Venue', side + 'Quote'))


def _replace_leg(old, new, side, qty, size, rules):
    """Close the old changed leg and open its replacement at median pricing.

    Value is taken at the held pair's reference price (already in `size`);
    each traded leg pays its taker fee plus half of that leg's 24h median
    bid-ask spread from sampled books. No live quotes are read.
    """
    trades = []
    fees = spread = Decimal(0)
    for row in (old, new):
        symbol = row.get(side + 'Symbol')
        rule = rules.get(symbol) or {}
        if size < dec(rule.get('minNotional') or 0):
            return None
        if rule.get('maxMarketSize') is not None and qty > dec(rule['maxMarketSize']):
            return None
        bid_ask_bp = (row.get('book') or {}).get(side + 'BidAskBp')
        if bid_ask_bp is None:
            return None
        fee = size * dec(row['role'][side + 'TakerFeeBp']) / 10000
        trades.append((row, side, fee, 0))
        fees += fee
        spread += size * dec(bid_ask_bp) / 20000
    cost = fees + spread
    return cost, trades, max(cost, fees, Decimal(0))


def _exit(row, size):
    book = row.get('book') or {}
    spread = book.get('closeMakerExit7dMedBp')
    if spread is not None and book.get('bookStatus') == 'ok' and row['role']['feesVerified']:
        return size * (dec(row['role']['entryFeeBp']) - dec(spread)) / 10000


def _full(old, new, size, target_size):
    # Median pricing only: old pair's 7d median both-taker close spread and
    # new pair's 24h median entry spread, each requiring sampled-book ok.
    old_book, new_book = old.get('book') or {}, new.get('book') or {}
    close = old_book.get('closeBothTaker7dMedBp')
    entry = new_book.get('entrySpread24hMedBp')
    if close is None or entry is None or old_book.get('bookStatus') != 'ok' or new_book.get('bookStatus') != 'ok':
        return None
    trades = [(row, side, amount * dec(row['role'][side + fee]) / 10000, 0)
              for row, fee, amount in ((old, 'TakerFeeBp', size), (new, 'EntryFeeBp', target_size)) for side in SIDES]
    fees = sum(t[2] for t in trades)
    cost = fees - (size * dec(close) + target_size * dec(entry)) / 10000
    return cost, trades, max(cost, fees, 0)


def _compare(source, old, new, account, cap, positions, rules):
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
        qty = shared_size(source, old, new, sides[0], cap, rules)
        if not qty:
            return {**result, 'missing': 'shared lot or size'}
        size = qty * dec(source['referencePrice'])
        change = _replace_leg(old, new, sides[0], qty, size, rules)
        result['retainedSymbol'] = old[retained + 'Symbol']
        target_qty, target_size = qty, size
    else:
        sizes = full_sizes(source, old, new, cap, rules)
        if not sizes:
            return {**result, 'missing': 'order limits or prices'}
        qty, size, target_qty, target_size = sizes
        change = _full(old, new, size, target_size)
    result.update(notionalUsd=size, sourceQty=qty, targetQty=target_qty, targetNotionalUsd=target_size)
    old_exit, new_exit = _exit(old, size), _exit(new, target_size)
    if change is None or old_exit is None or new_exit is None:
        return {**result, 'missing': 'quotes, fees or order limits'}
    cost, trades, reserve = change
    credit = borrow(account, trades)
    if not credit:
        return {**result, 'missing': 'borrow'}

    result.update(assess_margin(account, positions, old, new, sides, size, qty, target_size, target_qty, reserve))
    fixed = cost + new_exit - old_exit
    old_annual = size * apr(old) / 100
    new_annual = target_size * apr(new) / 100 - credit['annualInterestDeltaUsd']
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


def compare_rotations(report, rows, positions_data, rules):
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
            if not old:
                x = {'targetId': new['id'], 'periods': {}, 'missing': 'source', 'executionVerified': False,
                     'marginStatus': 'UNKNOWN'}
            else:
                x = _compare(source, old, new, report['account'], cap, positions, rules)
            if not report['accountComparison']:
                x['marginStatus'] = 'UNKNOWN'
                x['safetyGap'] = 'account or market evidence'
            delta = x['periods'].get(h, {}).get('deltaUsd')
            category = x['marginStatus']
            if category in ('IMPROVING', 'PASS') and (delta <= 0 or x['dailyDeltaUsd'] <= 0):
                category = 'HOLD'
            x['category'] = category
            comparisons.append(x)
        comparisons.sort(key=lambda x: (priority.index(x['category']),
                                        -x['periods'].get(h, {}).get('deltaUsd', Decimal('-Infinity'))))
        source['comparisons'] = comparisons
