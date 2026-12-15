"""Read-only margin estimates for a replacement, conditional on existing position leverage."""

from decimal import Decimal

from screen_cash import MM_WARN, SIDES, SPOT_FLOOR, WARN, dec, minimum_im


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
    mm_raw = p.get('maintenanceMargin')
    mm = dec(mm_raw) if mm_raw not in (None, '') else None
    if mm is not None and mm <= 0:
        mm = None
    if min(im, value) > 0:
        return abs(qty), value, im, mm, p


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
        units, value, im, _, p = held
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


def _release_mm(positions, old, sides, qty):
    released = Decimal(0)
    for side in SIDES:
        held = _position(positions, old, side)
        if not held or held[3] is None or qty is None or qty > held[0]:
            return None
        if side in sides:
            released += held[3] * qty / held[0]
    return released


def _required_mm(positions, new, sides, size, qty):
    required = Decimal(0)
    for side in sides:
        held = _position(positions, new, side)
        if not held or held[3] is None:
            return None
        units, value, _, mm, _ = held
        amount = max(size, qty * value / units) if qty is not None else size
        required += amount * (mm / value)
    return required


def _guardrail_status(remaining, spot_before, spot_peak, spot_after, mm_metrics):
    if remaining is None:
        return 'UNKNOWN'
    if remaining < 0:
        return 'BLOCKED'

    im_breach_before = spot_before <= 0
    im_breach_peak_or_after = spot_peak <= 0 or spot_after <= 0
    im_improves = spot_after > spot_before

    if mm_metrics is not None:
        mm_before, peak_mm_h, after_mm_h, mm_delta = mm_metrics
        mm_breach_before = mm_before < MM_WARN
        mm_breach_peak_or_after = peak_mm_h < MM_WARN or after_mm_h < MM_WARN
        mm_improves = after_mm_h > mm_before
        mm_not_worsened = after_mm_h >= mm_before
    else:
        mm_breach_before = mm_breach_peak_or_after = False
        mm_improves = None
        mm_not_worsened = True

    if im_breach_before or mm_breach_before:
        im_ok = (not im_breach_before) or im_improves
        mm_ok = (not mm_breach_before) or bool(mm_improves)
        other_ok = (
            (im_breach_before or (not im_breach_peak_or_after and spot_after >= spot_before))
            and (mm_breach_before or (not mm_breach_peak_or_after and mm_not_worsened))
        )
        return 'RISK_REDUCTION_ONLY' if (im_ok and mm_ok and other_ok) else 'BLOCKED'
    if im_breach_peak_or_after or mm_breach_peak_or_after:
        return 'BLOCKED'
    if mm_improves is not None:
        return 'IMPROVING' if (mm_delta < 0 and mm_improves) else 'PASS'
    return 'IMPROVING' if im_improves else 'PASS'


def assess_margin(account, positions, old, new, sides, size, qty, target_size, target_qty, reserve,
                  borrow_im_freed=Decimal(0), borrow_mm_freed=Decimal(0), transfer_fee=Decimal(0)):
    """Evaluate 1.12x IM Spot-loop guardrail and 2.0x MM liquidation health guardrail."""
    old_min = minimum_im(old, size, sides)
    new_min = minimum_im(new, target_size, sides)
    released = _release(positions, old, sides, qty)
    required = _required(positions, new, sides, target_size, target_qty)
    released_mm = _release_mm(positions, old, sides, qty)
    required_mm = _required_mm(positions, new, sides, target_size, target_qty)
    result = {
        'minimumImDeltaUsd': new_min - old_min if old_min and new_min else None,
        'releasedImUsd': released, 'requiredImUsd': required,
        'releasedMmUsd': released_mm, 'requiredMmUsd': required_mm,
        'borrowImFreedUsd': borrow_im_freed, 'borrowMmFreedUsd': borrow_mm_freed,
        'liquidationDistancePct': account.get('liquidationDistancePct'),
        'marginStatus': 'UNKNOWN', 'imBeforeUsd': account.get('initialMargin'),
        'bufferBeforeUsd': account.get('bufferToWarn115Usd'), 'entryReserveUsd': reserve,
        'mmBeforeUsd': account.get('maintenanceMargin'),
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
        result.update(
            coverageBefore=eq / im,
            bufferBeforeUsd=eq - WARN * im,
            spotFloorBeforeUsd=eq - SPOT_FLOOR * im,
        )
    mm_raw = account.get('maintenanceMargin')
    mm_acct = dec(mm_raw) if mm_raw not in (None, '') else None
    if mm_acct is not None and mm_acct > 0:
        result['mmHealthBefore'] = eq / mm_acct
    if None in (released, required) or im <= 0 or im < released:
        return result

    peak = im + required
    after = max(Decimal(0), peak - released - borrow_im_freed)
    eq_peak, eq_after = eq - reserve, eq - reserve - transfer_fee
    before_buffer = eq - WARN * im
    after_buffer = eq_after - WARN * after
    peak_buffer = eq_peak - WARN * peak
    spot_before = eq - SPOT_FLOOR * im
    spot_peak = eq_peak - SPOT_FLOOR * peak
    spot_after = eq_after - SPOT_FLOOR * after

    mm_metrics = None
    if mm_acct is not None and mm_acct > 0 and released_mm is not None and required_mm is not None and mm_acct >= released_mm:
        peak_mm = mm_acct + required_mm
        after_mm = max(Decimal(0), peak_mm - released_mm - borrow_mm_freed)
        mm_delta = required_mm - released_mm - borrow_mm_freed
        peak_mm_h = eq_peak / peak_mm if peak_mm > 0 else None
        after_mm_h = eq_after / after_mm if after_mm > 0 else None
        result.update({
            'peakMmUsd': peak_mm, 'mmAfterUsd': after_mm, 'mmDeltaUsd': mm_delta,
            'mmHealthBefore': eq / mm_acct, 'peakMmHealth': peak_mm_h, 'mmHealthAfter': after_mm_h,
        })
        if peak_mm_h is not None and after_mm_h is not None:
            mm_metrics = (eq / mm_acct, peak_mm_h, after_mm_h, mm_delta)

    status = _guardrail_status(remaining, spot_before, spot_peak, spot_after, mm_metrics)
    result.update({
        'marginStatus': status,
        'imDeltaUsd': required - released - borrow_im_freed,
        'imAfterUsd': after, 'peakImUsd': peak,
        'bufferBeforeUsd': before_buffer, 'bufferAfterUsd': after_buffer, 'peakBufferUsd': peak_buffer,
        'spotFloorBeforeUsd': spot_before, 'spotFloorPeakUsd': spot_peak, 'spotFloorAfterUsd': spot_after,
        'coverageBefore': eq / im,
        'coverageAfter': (eq_after / after) if after > 0 else None,
        'peakCoverage': (eq_peak / peak) if peak > 0 else None,
    })
    return result
