"""Compare holding and replacing the same matched size at a common exit date."""

from decimal import Decimal

from screen_cash import HORIZONS, SIDES, SPOT_FLOOR, apr, borrow, dec
from screen_debt import can_realize_shared_leg, plan_debt_repayment, standalone_realize_only
from screen_limits import full_sizes, shared_size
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


def _spot_loop_feasible(pre_margin, account, reserve):
    if pre_margin.get('spotFloorAfterUsd') is not None:
        return pre_margin['spotFloorAfterUsd'] > 0
    if account.get('marginBalance') is not None and account.get('initialMargin') is not None:
        return (dec(account['marginBalance']) - reserve - SPOT_FLOOR * dec(account['initialMargin'])) > 0
    return False


def _compare_path(source, old, new, account, cap, positions, rules, horizon_days, force_full=False):
    shared = [side for side in SIDES if _matches(old, new, side)]
    is_shared = bool(shared) and not force_full
    sides = [side for side in SIDES if side not in shared] if is_shared else list(SIDES)
    result = {
        'targetId': new['id'], 'periods': {}, 'marginStatus': 'UNKNOWN',
        'retainedSide': shared[0] if is_shared else None,
        'fullToRealize': bool(shared and force_full),
        'executionVerified': False,
    }
    if not cap:
        return {**result, 'missing': 'no verified reducible size'}
    if not sides or apr(old) is None or apr(new) is None:
        return {**result, 'missing': 'contract or APR'}
    if any(source.get(s + 'Symbol') and source[s + 'Symbol'] != old.get(s + 'Symbol') for s in SIDES):
        return {**result, 'missing': 'source contract mismatch'}

    if is_shared:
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

    pre_margin = assess_margin(account, positions, old, new, sides, size, qty, target_size, target_qty, reserve)
    spot_loop_ok = _spot_loop_feasible(pre_margin, account, reserve)
    debt_repay = plan_debt_repayment(account, positions, old, sides, qty, trades, horizon_days, spot_loop_ok)
    result.update(assess_margin(
        account, positions, old, new, sides, size, qty, target_size, target_qty, reserve,
        borrow_im_freed=debt_repay['borrowImFreedUsd'],
        borrow_mm_freed=debt_repay['borrowMmFreedUsd'],
        transfer_fee=debt_repay['transferFeeUsd'],
    ))
    realize_only = standalone_realize_only(account, positions, old, sides, qty, size, horizon_days, spot_loop_ok)

    transfer_fee = debt_repay['transferFeeUsd']
    fixed = cost + transfer_fee + new_exit - old_exit
    old_annual = size * apr(old) / 100
    new_annual = target_size * apr(new) / 100 - credit['annualInterestDeltaUsd'] + debt_repay['annualInterestSavedUsd']
    daily = (new_annual - old_annual) / 365
    result.update({
        'transitionUsd': cost, 'oldCloseLaterUsd': old_exit, 'newCloseLaterUsd': new_exit,
        'borrow': credit, 'debtRepay': debt_repay, 'realizeOnly': realize_only,
        'preferRealizeOnly': False,
        'incrementalCostUsd': fixed, 'dailyDeltaUsd': daily,
        'paybackDays': max(Decimal(0), fixed) / daily if daily > 0 else None,
        'paybackStatus': 'NO_CARRY_GAIN' if daily <= 0 else 'IMMEDIATE' if fixed <= 0 else 'FINITE',
    })
    for h in HORIZONS:
        hold = old_annual * h / 365 - old_exit
        switch = new_annual * h / 365 - cost - transfer_fee - new_exit
        delta = switch - hold
        if realize_only['status'] == 'UNVERIFIED':
            hold_realize = delta_vs_realize = None
        else:
            r_gain = max(Decimal(0), realize_only['netBenefitByHorizon'].get(str(h), Decimal(0)))
            hold_realize = hold + r_gain
            delta_vs_realize = switch - hold_realize
        result['periods'][str(h)] = {
            'holdUsd': hold, 'holdRealizeUsd': hold_realize,
            'switchUsd': switch, 'deltaUsd': delta, 'deltaVsRealizeUsd': delta_vs_realize,
        }
    return result


def compare_rotations(report, rows, positions_data, rules):
    by_key = {pair_key(r): r for r in rows}
    positions = position_map(positions_data)
    h_int = report['horizonDays']
    h = str(h_int)
    tier = {'IMPROVING': 0, 'PASS': 0, 'RISK_REDUCTION_ONLY': 1, 'HOLD': 2, 'BLOCKED': 3, 'UNKNOWN': 4}

    def sort_key(x):
        cat = x['category']
        p = x['periods'].get(h) or {}
        delta = p.get('deltaUsd')
        dvr = p.get('deltaVsRealizeUsd')
        primary = dvr if dvr is not None else delta
        return (
            tier[cat],
            -(primary if primary is not None else Decimal('-Infinity')),
            -(delta if delta is not None else Decimal('-Infinity')),
            0 if cat == 'IMPROVING' else 1,
        )

    for source in report['rotationSources']:
        old = by_key.get(pair_key(source))
        cap = min(dec(report['notionalUsd']), dec(source['notionalUsd']), dec(source['reducibleUsd']))
        comparisons = []
        for new in report['recommended']:
            if pair_key(source) == pair_key(new):
                continue
            if not old:
                candidates = [{
                    'targetId': new['id'], 'periods': {}, 'missing': 'source',
                    'executionVerified': False, 'marginStatus': 'UNKNOWN',
                }]
            else:
                candidates = [_compare_path(source, old, new, report['account'], cap, positions, rules, h_int, False)]
                shared = [side for side in SIDES if _matches(old, new, side)]
                if len(shared) == 1 and cap and can_realize_shared_leg(report['account'], positions, old, shared[0]):
                    candidates.append(
                        _compare_path(source, old, new, report['account'], cap, positions, rules, h_int, True)
                    )
            for x in candidates:
                if not report['accountComparison']:
                    x['marginStatus'] = 'UNKNOWN'
                    x['safetyGap'] = 'account or market evidence'
                period = x['periods'].get(h) or {}
                delta = period.get('deltaUsd')
                dvr = period.get('deltaVsRealizeUsd')
                category = x['marginStatus']
                if category in ('IMPROVING', 'PASS'):
                    if dvr is None or delta is None:
                        category = 'UNKNOWN'
                    elif delta <= 0 or x['dailyDeltaUsd'] <= 0:
                        category = 'HOLD'
                    elif dvr <= 0:
                        category = 'HOLD'
                        x['preferRealizeOnly'] = True
                x['category'] = category
                comparisons.append(x)
        comparisons.sort(key=sort_key)
        source['comparisons'] = comparisons
