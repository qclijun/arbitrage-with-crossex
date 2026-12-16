"""Public CrossEx futures tiers and maximum-leverage contract margin (USD)."""

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal
from http.client import HTTPException

from screen_cash import dec

CLOSE_RESERVE = Decimal('0.00075')
URL = 'https://api.gateio.ws/api/v4/crossex/rule/risk_limits'
FIELDS = ('min_risk_limit_value', 'max_risk_limit_value', 'leverage_max',
          'maintenance_rate', 'quick_cal_amount')


def _read(symbols):
    query = urllib.parse.urlencode({'symbols': ','.join(symbols)}, safe=',')
    with urllib.request.urlopen(f'{URL}?{query}', timeout=10) as response:
        return json.load(response, parse_float=Decimal)


def normalize(raw):
    """Reject incomplete tables, including gaps and overlapping or duplicate ranges."""
    try:
        rows = sorted(tuple(dec(t[k]) for k in FIELDS) for t in raw)
        end = Decimal(0)
        result = []
        for start, stop, leverage, rate, deduction in rows:
            values = start, stop, leverage, rate, deduction
            if (not all(x.is_finite() for x in values) or start != end or stop <= start
                    or leverage < 1 or not 0 < rate <= 1 or not 0 <= deduction <= rate * start):
                return []
            if result and (leverage > prev_lev or rate < prev_rate
                           or deduction - prev_deduction != start * (rate - prev_rate)):
                return []
            prev_lev, prev_rate, prev_deduction = leverage, rate, deduction
            result.append(dict(zip(FIELDS, map(str, values))))
            end = stop
        return result
    except (ArithmeticError, KeyError, TypeError, ValueError):
        return []


def fetch_tiers(symbols, read=None):
    """Send only contract names to Gate, never terminal headers or account data."""
    read = read or _read
    names = sorted({s for s in symbols if re.fullmatch(r'[A-Z0-9]+_FUTURE_[A-Za-z0-9._-]+', s)})
    tables = {}
    for i in range(0, len(names), 20):
        batch = names[i:i + 20]
        try:
            payload = read(batch)
        except urllib.error.HTTPError as exc:
            exc.close()
            if exc.code == 429:
                break
            continue
        except (OSError, ValueError, HTTPException):
            continue
        if not isinstance(payload, list):
            continue
        for item in payload:
            name = item.get('symbol') if isinstance(item, dict) else None
            if name in batch:
                tables[name] = normalize(item.get('tiers')) if name not in tables else []
    return {k: v for k, v in tables.items() if v}


def _tier_at(tiers, value):
    # At a shared boundary use the higher tier.
    for t in reversed(tiers):
        if dec(t['min_risk_limit_value']) <= value <= dec(t['max_risk_limit_value']):
            return t
    raise ValueError('outside risk limits')


def contract_margin(tiers, value):
    """Apply one tier to the whole marked notional, including the closing fee reserve."""
    if value == 0:
        return Decimal(0), Decimal(0)
    tier = _tier_at(tiers, value)
    fee = value * CLOSE_RESERVE
    return (value / dec(tier['leverage_max']) + fee,
            value * dec(tier['maintenance_rate']) - dec(tier['quick_cal_amount']) + fee)


def _holding(positions, symbol, side):
    if symbol not in positions:
        return Decimal(0), Decimal(0)
    p = positions[symbol]
    if not p or p.get('positionQty') is None or p.get('positionValue') is None:
        raise ValueError(f'position:{symbol}')
    qty, value = dec(p['positionQty']), abs(dec(p['positionValue']))
    if not qty.is_finite() or not value.is_finite():
        raise ValueError(f'position:{symbol}')
    if p.get('positionSide') in ('SHORT', 'LONG'):
        qty = abs(qty) * (-1 if p['positionSide'] == 'SHORT' else 1)
    if not qty and not value:
        return Decimal(0), Decimal(0)
    if not qty or not value or (qty < 0) != (side == 'short'):
        raise ValueError(f'position direction or value:{symbol}')
    return abs(qty), value


def contract_changes(positions, rules, new, sides, size, qty=None, old=None, close_qty=None,
                     peak_tiers=None):
    """Open before release. Reprice the entire position at each stage, even on a shared symbol."""
    added, removed, values = {}, {}, {}
    if old:
        for side in ('short', 'long'):
            symbol = old.get(side + 'Symbol')
            units, value = _holding(positions, symbol, side)
            if not units or not 0 < close_qty <= units:
                raise ValueError(f'old position:{symbol}')
            if side in sides:
                values[symbol] = value
                removed[symbol] = value if close_qty == units else value * close_qty / units
    for side in (sides if new else ()):
        symbol = new.get(side + 'Symbol')
        if not symbol or symbol in added:
            raise ValueError(f'target symbol:{side}')
        units, value = _holding(positions, symbol, side)
        values[symbol] = value
        amount = size
        if qty is not None:
            mark = value / units if units else dec((new.get('book') or {}).get(side + 'MedMidUsd') or 0)
            if not mark.is_finite() or mark <= 0:
                raise ValueError(f'price:{symbol}')
            amount = max(size, qty * mark)
        added[symbol] = amount

    im = mm = release_im = release_mm = Decimal(0)
    for symbol, before in values.items():
        tiers = rules.get(symbol, {}).get('riskTiers')
        if not tiers:
            raise ValueError(f'risk-limits:{symbol}')
        peak = before + added.get(symbol, 0)
        after = peak - removed.get(symbol, 0)
        try:
            i0, m0 = contract_margin(tiers, before)
            ip, mp = contract_margin(tiers, peak)
            i1, m1 = contract_margin(tiers, after)
            if peak_tiers is not None and symbol in added:
                peak_tiers[symbol] = _tier_at(tiers, peak)
        except ValueError as exc:
            raise ValueError(f'risk-limits:{symbol} out of range') from exc
        im += ip - i0
        mm += mp - m0
        release_im += ip - i1
        release_mm += mp - m1
    return im, mm, release_im, release_mm


def fee_debt_margin(account, credit, repayment=None):
    """Peak fee debt and its outstanding part. Debt repayment releases pre-existing debt separately."""
    buckets = {(b['venue'], b['coin']): b for b in account['interestBuckets']}
    paid = {}
    for t in (repayment or {}).get('transfers', []):
        key = t['toVenue'], t['toCoin']
        paid[key] = paid.get(key, 0) + t['repaidUsd']
    im = mm = final_im = final_mm = Decimal(0)
    for key in paid:
        bucket = buckets[key]
        if dec(bucket['borrow']) > 0 and any(dec(bucket.get(k) or 0) <= 0 for k in ('imHeldUsd', 'mmHeldUsd')):
            raise ValueError(f'borrow margin:{key[0]}/{key[1]}')
    for detail in credit['buckets']:
        delta = detail['debtDeltaUsd']
        if delta <= 0:
            continue
        key = detail['venue'], detail['coin']
        bucket = buckets[key]
        debt = dec(bucket['borrow'])
        held_i = dec(bucket.get('imHeldUsd') or 0)
        held_m = dec(bucket.get('mmHeldUsd') or 0)
        if min(debt, held_i, held_m) <= 0:
            raise ValueError(f'borrow margin:{key[0]}/{key[1]}')
        left = max(0, delta - paid.get(key, 0))
        im += delta * held_i / debt
        mm += delta * held_m / debt
        final_im += left * held_i / debt
        final_mm += left * held_m / debt
    return im, mm, final_im, final_mm
