"""Read-only margin estimates for a replacement, conditional on existing position leverage."""

from decimal import Decimal

from screen_cash import SIDES, WARN, dec, minimum_im


def position_map(positions):
    """A net exposure is usable only when a symbol resolves to one position."""
    result = {}
    for p in (positions or {}).get('positions') or []:
        symbol = p.get('symbol')
        result[symbol] = p if symbol not in result else None
    return result


def _position(positions, row, side):
    p = positions.get(row.get(side + 'Symbol')) or {}
    qty = dec(p.get('positionQty') or 0)
    if p.get('positionSide') in ('SHORT', 'LONG'):
        qty = abs(qty) * (-1 if p['positionSide'] == 'SHORT' else 1)
    if not qty or (qty < 0) != (side == 'short'):
        return None
    im = dec(p.get('initialMargin') or 0)
    value = abs(dec(p.get('positionValue') or 0))
    if min(im, value) > 0:
        return abs(qty), value, im, p


def _release(positions, old, sides, qty):
    released = Decimal(0)
    for side in SIDES:
        held = _position(positions, old, side)
        if not held or qty is None or qty > held[0]:
            return None
        if side in sides:
            released += held[2] * qty / held[0]
    return released


def _required(positions, new, sides, size, qty):
    required = Decimal(0)
    for side in sides:
        held = _position(positions, new, side)
        if not held:
            return None
        units, value, im, p = held
        leverage = dec(p.get('leverage') or 0)
        limit = new.get(side + 'MaxLeverage')
        if not limit or leverage <= 0:
            return None
        leverage = min(leverage, dec(limit), dec(p.get('maxLeverage') or limit))
        if leverage <= 0:
            return None
        # Do not understate the new leg if its mark exceeds the reference price.
        amount = max(size, qty * value / units) if qty is not None else size
        required += amount * max(im / value, 1 / leverage)
    return required


def assess_margin(account, positions, old, new, sides, size, qty, target_size, target_qty, reserve):
    """Peak assumes new IM is reserved before the old position releases collateral."""
    old_min = minimum_im(old, size, sides)
    new_min = minimum_im(new, target_size, sides)
    released = _release(positions, old, sides, qty)
    required = _required(positions, new, sides, target_size, target_qty)
    result = {
        'minimumImDeltaUsd': new_min - old_min if old_min and new_min else None,
        'releasedImUsd': released, 'requiredImUsd': required,
        'marginStatus': 'UNKNOWN', 'imBeforeUsd': account.get('initialMargin'),
        'bufferBeforeUsd': account.get('bufferToWarn115Usd'), 'entryReserveUsd': reserve,
    }
    available = account.get('availableMargin')
    remaining = dec(available) - required - reserve if available is not None and required is not None else None
    result.update(availableBeforeUsd=available, availableAfterReserveUsd=remaining)
    if remaining is not None and remaining < 0:
        result['marginStatus'] = 'BLOCKED'
    if None in (account.get('marginBalance'), account.get('initialMargin')):
        return result
    im, eq = dec(account['initialMargin']), dec(account['marginBalance'])
    if im > 0:
        result.update(coverageBefore=eq / im, bufferBeforeUsd=eq - WARN * im)
    if None in (released, required) or im <= 0 or im < released:
        return result
    peak = im + required
    after = peak - released
    before_buffer = eq - WARN * im
    after_buffer = eq - reserve - WARN * after
    peak_buffer = eq - reserve - WARN * peak
    status = 'IMPROVING' if after_buffer > before_buffer else 'PASS'
    if remaining is None:
        status = 'UNKNOWN'
    elif remaining < 0:
        status = 'BLOCKED'
    elif before_buffer <= 0 and after_buffer > before_buffer:
        status = 'RISK_REDUCTION_ONLY'
    elif after_buffer <= 0 or peak_buffer <= 0:
        status = 'BLOCKED'
    result.update({
        'marginStatus': status, 'imDeltaUsd': required - released,
        'imAfterUsd': after, 'peakImUsd': peak, 'bufferBeforeUsd': before_buffer,
        'bufferAfterUsd': after_buffer, 'peakBufferUsd': peak_buffer,
        'coverageBefore': eq / im, 'coverageAfter': (eq - reserve) / after,
        'peakCoverage': (eq - reserve) / peak,
    })
    return result
