"""Conditional, equal-notional comparisons. All cash flows use USD per one spread."""

from collections import defaultdict
from decimal import Decimal

from screen_market import settlement_boundary
from screen_scoring import pair_key
from screen_cash import HORIZONS, SHOCKS, SIDES, WARN, MM_WARN, apr as _apr, borrow, dec
from screen_rotation import compare_rotations
from screen_margin import position_map
from screen_tiers import contract_changes, fee_debt_margin


def _entry_borrow(account, row, size, move):
    trades = [(row, side, size * dec(row['role'][side + 'EntryFeeBp']) / 10000,
               size * move * (-1 if side == 'short' else 1)) for side in SIDES]
    return borrow(account, trades)


def _entry_margin(row, account, size, positions, rules, flat, missing):
    result = dict(minimumImUsd=None, requiredMmUsd=None, bufferAfterEntryUsd=None,
                  availableAfterEntryUsd=None, mmHealthAfterEntry=None)
    try:
        if positions is None:
            raise ValueError('positions')
        tiers = {}
        im, mm, _, _ = contract_changes(positions, rules, row, SIDES, size, peak_tiers=tiers)
        result['entryTiers'] = {side: tiers[row[side + 'Symbol']] for side in SIDES}
        result.update(minimumImUsd=im, requiredMmUsd=mm)
        if flat is None:
            return result
        extra_i, extra_m, _, _ = fee_debt_margin(account, flat)
    except ValueError as exc:
        missing.append(str(exc))
        return result

    fee = size * dec(row['role']['entryFeeBp']) / 10000
    result.update(borrowImAddedUsd=extra_i, borrowMmAddedUsd=extra_m, entryFeeUsd=fee)
    buffer = account.get('bufferToWarn115Usd')
    if buffer is not None:
        result['bufferAfterEntryUsd'] = dec(buffer) - WARN * (im + extra_i) - fee
    if account.get('availableMargin') is not None:
        result['availableAfterEntryUsd'] = dec(account['availableMargin']) - im - extra_i - max(0, fee)
    if None not in (account.get('marginBalance'), account.get('maintenanceMargin')):
        total_mm = dec(account['maintenanceMargin']) + mm + extra_m
        if total_mm > 0:
            result['mmHealthAfterEntry'] = (dec(account['marginBalance']) - fee) / total_mm
    if buffer is None or account.get('availableMargin') is None:
        missing.append('account IM')
    if result['mmHealthAfterEntry'] is None:
        missing.append('account MM')
    return result


def _estimates(row, account, size, days, positions, rules):
    apr = _apr(row)
    role, costs = row['role'], row['costs']
    book = row.get('book') or {}
    missing = []
    if apr is None:
        missing.append('apr')
    if not role['feesVerified']:
        missing.append('fees')
    if book.get('bookStatus') != 'ok' or costs['rtBasisAwareMakerExitBp'] is None:
        missing.append('entry/exit')
    scenarios = {name: _entry_borrow(account, row, size, move) if role['feesVerified'] else None
                 for name, _, move in SHOCKS}
    flat = scenarios['flat']
    if flat is None:
        missing.append('borrow')
    margin = _entry_margin(row, account, size, positions, rules, flat, missing)
    im = margin['minimumImUsd']
    rt = costs['rtBasisAwareMakerExitBp']
    result = {
        'aprPct': apr, **margin,
        'borrow': scenarios, 'missing': missing, 'periods': {}, 'stressNetUsd': {},
        'netPaybackDays': None, 'efficiencyRank': None, 'beforeInterestUsd': {},
    }
    if {'apr', 'fees', 'entry/exit'}.intersection(missing):
        return result
    gross = size * apr / 100
    expense = size * dec(rt) / 10000
    result['beforeInterestUsd'] = {str(h): gross * h / 365 - expense for h in HORIZONS}
    if flat is None:
        return result
    interest = flat['annualInterestDeltaUsd']
    if gross > interest:
        result['netPaybackDays'] = max(0, expense) * 365 / (gross - interest)
    for h in HORIZONS:
        net = (gross - interest) * h / 365 - expense
        result['periods'][str(h)] = {
            'fundingUsd': gross * h / 365, 'interestUsd': interest * h / 365,
            'roundTripUsd': expense, 'netUsd': net,
            'returnOnImPct': 100 * net / im if im else None,
        }
    stress = {
        'halfCarry': (gross / 2 - interest) * days / 365 - expense,
        'reverse3d': (gross * (days - 6) - interest * days) / 365 - expense,
        'exitWorse5bp': (gross - interest) * days / 365 - expense - size * 5 / 10000,
        'doubleRates': (gross - 2 * interest) * days / 365 - expense,
    }
    for key, _, _ in SHOCKS[1:]:
        stress[key] = (gross - scenarios[key]['annualInterestDeltaUsd']) * days / 365 - expense
    tt = costs['rtBasisAwareBothTakerBp']
    if tt is not None:
        stress['takerExit'] = (gross - interest) * days / 365 - size * dec(tt) / 10000
    result['stressNetUsd'] = stress
    return result


def enrich_report(report, rows, days, positions_data=None, rules=None):
    account, size = report['account'], dec(report['notionalUsd'])
    report['horizonDays'] = days
    h = str(days)
    risk = account.get('risk') or {}
    counts = risk.get('counts') or {}
    verified = risk.get('status') in ('OK', 'WARNING') and counts.get('UNKNOWN') == 0
    # A missed book or symbol disqualifies its own row, not unrelated pairs.
    local = ('risk-limits:', 'symbols:', 'selected:', 'rotation-unpriced:')
    report['accountComparison'] = (verified and not counts.get('CRITICAL')
                                   and account['interestRatesAvailable']
                                   and not any(not g.startswith(local) for g in report['gaps']))
    eligible = []
    positions = position_map(positions_data) if positions_data is not None else None
    for row in report['recommended'] + report['watchOrRotate']:
        e = row['economics'] = _estimates(row, account, size, days, positions, rules or {})
        period = e['periods'].get(h)
        if (report['accountComparison'] and row['bucket'] == 'recommended' and period
                and period['returnOnImPct'] is not None and period['netUsd'] > 0
                and e['availableAfterEntryUsd'] is not None and e['availableAfterEntryUsd'] >= 0
                and (e['bufferAfterEntryUsd'] or 0) > 0
                and (e['mmHealthAfterEntry'] or 0) >= MM_WARN
                and row.get('aprNow') is not None and (row.get('stability') or {}).get('totalDays30')):
            eligible.append(row)
    eligible.sort(key=lambda r: -r['economics']['periods'][h]['returnOnImPct'])
    for rank, row in enumerate(eligible, 1):
        row['economics']['efficiencyRank'] = rank

    compare_rotations(report, rows, positions_data, rules or {})


def venue_stress(held, rows, stability, cutoff):
    """Gross daily cash flow change if one venue stops paying/charging funding."""
    cutoff = settlement_boundary(cutoff)
    impact = defaultdict(Decimal)
    covered = 0
    for pair in held:
        row = rows.get(pair_key(pair))
        stats = stability.get(row['id'], {}) if row else {}
        short, long = stats.get('shortDailyRate7d'), stats.get('longDailyRate7d')
        size = dec(pair['notionalUsd'])
        if not size or None in (short, long, cutoff) or stats.get('stressCutoffMs') != cutoff:
            continue
        covered += 1
        impact[pair['shortVenue']] -= size * dec(short)
        impact[pair['longVenue']] += size * dec(long)
    return {'cutoffMs': cutoff, 'covered': covered, 'total': len(held),
            'dailyDeltaUsd': {v: delta for v, delta in sorted(impact.items())}}
