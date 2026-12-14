"""Conditional, equal-notional comparisons. All cash flows use USD per one spread."""

from collections import defaultdict

from screen_market import settlement_boundary
from screen_scoring import pair_key

HORIZONS = (7, 14, 30)


def _apr(row):
    rates = row['apr30d'], row['apr7d']
    return min(rates) if None not in rates else None


def _minimum_im(row, size):
    short, long = row.get('shortMaxLeverage'), row.get('longMaxLeverage')
    if short and long:
        return size / short + size / long


def _borrow(account, target, size, shock=0, source=None):
    """Net immediate fees and price shock by bucket before applying the debt floor."""
    if not account.get('interestRatesAvailable'):
        return None
    buckets = {(b['venue'], b['coin']): b for b in account['interestBuckets']}
    changes = defaultdict(float)
    for row, fee, move in ((target, 'EntryFeeBp', shock), (source, 'TakerFeeBp', 0)):
        if row is None:
            continue
        for side, sign in (('short', -1), ('long', 1)):
            quote = row[side + 'Quote']
            key = (row[side + 'Venue'], quote)
            if key not in buckets and quote == 'USDT':
                key = ('CROSSEX', quote)
            if key not in buckets:
                return None
            changes[key] += size * (sign * move - row['role'][side + fee] / 10000)

    debt = annual = 0
    details = []
    for key, change in changes.items():
        b = buckets[key]
        # Difference of deficits isolates this trade from existing liabilities.
        delta = max(0, -b['equity'] - change) - max(0, -b['equity'])
        delta = max(-b['borrow'], delta)
        cost = delta * b['rateAprPct'] / 100
        debt += delta
        annual += cost
        details.append({'venue': key[0], 'coin': key[1], 'debtDeltaUsd': round(delta, 4),
                        'annualInterestDeltaUsd': round(cost, 6)})
    return {'debtDeltaUsd': round(debt, 4), 'annualInterestDeltaUsd': round(annual, 6),
            'buckets': details}


def _estimates(row, account, size, days):
    im = _minimum_im(row, size)
    apr = _apr(row)
    role, costs = row['role'], row['costs']
    buffer = account.get('bufferToWarn115Usd')
    after = None
    if im and buffer is not None and role['feesVerified']:
        after = buffer - 1.15 * im - size * role['entryFeeBp'] / 10000
    book = row.get('book') or {}
    missing = []
    if not im:
        missing.append('leverage')
    if apr is None:
        missing.append('apr')
    if not role['feesVerified']:
        missing.append('fees')
    if book.get('bookStatus') != 'ok' or costs['rtBasisAwareMakerExitBp'] is None:
        missing.append('entry/exit')
    if book.get('liveEntrySpreadBp') is None:
        missing.append('live-entry')
    scenarios = {name: _borrow(account, row, size, move) if role['feesVerified'] else None
                 for name, move in [('flat', 0), ('down10', -0.1), ('up10', 0.1)]}
    flat = scenarios['flat']
    if flat is None:
        missing.append('borrow')
    rt = costs['rtBasisAwareMakerExitBp']
    result = {
        'aprPct': apr, 'minimumImUsd': round(im, 4) if im else None,
        'bufferAfterEntryUsd': round(after, 2) if after is not None else None,
        'borrow': scenarios, 'missing': missing, 'periods': {}, 'stressNetUsd': {},
        'netPaybackDays': None, 'efficiencyRank': None, 'beforeInterestUsd': {},
    }
    if set(missing) - {'leverage', 'borrow'}:
        return result
    gross = size * apr / 100
    expense = size * rt / 10000
    result['beforeInterestUsd'] = {str(h): round(gross * h / 365 - expense, 4) for h in HORIZONS}
    if flat is None:
        return result
    interest = flat['annualInterestDeltaUsd']
    if gross > interest:
        result['netPaybackDays'] = round(max(0, expense) * 365 / (gross - interest), 2)
    for h in HORIZONS:
        net = (gross - interest) * h / 365 - expense
        result['periods'][str(h)] = {
            'fundingUsd': round(gross * h / 365, 4), 'interestUsd': round(interest * h / 365, 4),
            'roundTripUsd': round(expense, 4), 'netUsd': round(net, 4),
            'returnOnImPct': round(100 * net / im, 5) if im else None,
        }
    stress = {
        'halfCarry': (gross / 2 - interest) * days / 365 - expense,
        'reverse3d': (gross * (days - 6) - interest * days) / 365 - expense,
        'exitWorse5bp': (gross - interest) * days / 365 - expense - size * 5 / 10000,
        'doubleRates': (gross - 2 * interest) * days / 365 - expense,
    }
    for key in ('down10', 'up10'):
        stress[key] = (gross - scenarios[key]['annualInterestDeltaUsd']) * days / 365 - expense
    tt = costs['rtBasisAwareBothTakerBp']
    if tt is not None:
        stress['takerExit'] = (gross - interest) * days / 365 - size * tt / 10000
    result['stressNetUsd'] = {k: round(v, 4) for k, v in stress.items()}
    return result


def _rotation(old, new, size, account):
    """Switch now versus holding the same notional to a common liquidation date."""
    result = {'targetId': new['id'], 'notionalUsd': size, 'periods': {}}
    if not size:
        return {**result, 'missing': 'no verified reducible size'}
    if not old or _apr(old) is None or not old['role']['feesVerified']:
        return {**result, 'missing': 'source size, APR or fees'}
    book = old.get('book') or {}
    live, future = book.get('liveCloseBothTakerBp'), book.get('closeMakerExit7dMedBp')
    if live is None or future is None or book.get('bookStatus') != 'ok':
        return {**result, 'missing': 'source exit'}
    if not new['economics']['periods']:
        return {**result, 'missing': 'target economics'}
    borrow = _borrow(account, new, size, source=old)
    if not borrow:
        return {**result, 'missing': 'borrow'}
    fees = old['role']
    close_now = size * (fees['shortTakerFeeBp'] + fees['longTakerFeeBp'] - live) / 10000
    close_later = size * (fees['entryFeeBp'] - future) / 10000
    new_cost = size * new['costs']['rtBasisAwareMakerExitBp'] / 10000
    old_im, new_im = _minimum_im(old, size), _minimum_im(new, size)
    result.update({
        'oldCloseNowUsd': round(close_now, 4), 'oldCloseLaterUsd': round(close_later, 4),
        'newRoundTripUsd': round(new_cost, 4), 'borrow': borrow,
        'minimumImDeltaUsd': round(new_im - old_im, 4) if old_im and new_im else None,
    })
    for h in HORIZONS:
        hold = size * _apr(old) / 100 * h / 365 - close_later
        switch = (size * _apr(new) / 100 - borrow['annualInterestDeltaUsd']) * h / 365 - close_now - new_cost
        result['periods'][str(h)] = {'holdUsd': round(hold, 4), 'switchUsd': round(switch, 4),
                                     'deltaUsd': round(switch - hold, 4)}
    return result


def enrich_report(report, rows, days):
    account, size = report['account'], report['notionalUsd']
    by_key = {pair_key(r): r for r in rows}
    report['horizonDays'] = days
    h = str(days)
    risk = account.get('risk') or {}
    counts = risk.get('counts') or {}
    verified = risk.get('status') in ('OK', 'WARNING') and counts.get('UNKNOWN') == 0
    # A missed book or symbol disqualifies its own row, not unrelated pairs.
    local = ('books:', 'symbols:', 'selected:', 'rotation-unpriced:')
    report['accountComparison'] = (verified and not counts.get('CRITICAL')
                                   and account['interestRatesAvailable']
                                   and not any(not g.startswith(local) for g in report['gaps']))
    eligible = []
    for row in report['recommended'] + report['watchOrRotate']:
        e = row['economics'] = _estimates(row, account, size, days)
        period = e['periods'].get(h)
        if (report['accountComparison'] and row['bucket'] == 'recommended' and period
                and period['returnOnImPct'] is not None and period['netUsd'] > 0
                and (e['bufferAfterEntryUsd'] or 0) > 0
                and row.get('aprNow') is not None and (row.get('stability') or {}).get('totalDays30')):
            eligible.append(row)
    eligible.sort(key=lambda r: -r['economics']['periods'][h]['returnOnImPct'])
    for rank, row in enumerate(eligible, 1):
        row['economics']['efficiencyRank'] = rank

    for source in report['rotationSources']:
        old = by_key.get(pair_key(source))
        amount = min(size, source['notionalUsd'], source['reducibleUsd'])
        comparisons = []
        for new in report['recommended']:
            if pair_key(source) == pair_key(new):
                continue
            comparisons.append(_rotation(old, new, amount, account) if report['accountComparison']
                               else {'targetId': new['id'], 'periods': {}, 'missing': 'account'})
        comparisons.sort(key=lambda x: -x['periods'].get(h, {}).get('deltaUsd', -float('inf')))
        source['comparisons'] = comparisons


def venue_stress(held, rows, stability, cutoff):
    """Gross daily cash flow change if one venue stops paying/charging funding."""
    cutoff = settlement_boundary(cutoff)
    impact = defaultdict(float)
    covered = 0
    for pair in held:
        row = rows.get(pair_key(pair))
        stats = stability.get(row['id'], {}) if row else {}
        short, long = stats.get('shortDailyRate7d'), stats.get('longDailyRate7d')
        size = pair['notionalUsd']
        if not size or None in (short, long, cutoff) or stats.get('stressCutoffMs') != cutoff:
            continue
        covered += 1
        impact[pair['shortVenue']] -= size * short
        impact[pair['longVenue']] += size * long
    return {'cutoffMs': cutoff, 'covered': covered, 'total': len(held),
            'dailyDeltaUsd': {v: round(delta, 5) for v, delta in sorted(impact.items())}}
