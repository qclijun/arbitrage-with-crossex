"""Read-only margin estimates for a replacement, using tiered contract and wallet changes."""

from decimal import Decimal

from screen_cash import MM_WARN, SPOT_FLOOR, WARN, dec
from screen_tiers import contract_changes, fee_debt_margin


def position_map(positions):
    """A net exposure is usable only when a symbol resolves to one position."""
    result = {}
    for p in (positions or {}).get('positions') or []:
        symbol = p.get('symbol')
        result[symbol] = p if symbol not in result else None
    return result


def _guardrail_status(remaining, spot_before, spot_peak, spot_after, mm_metrics):
    if remaining is None or mm_metrics is None:
        return 'UNKNOWN'
    if remaining < 0:
        return 'BLOCKED'

    im_breach_before = spot_before <= 0
    im_breach_peak_or_after = spot_peak <= 0 or spot_after <= 0
    im_improves = spot_after > spot_before

    mm_before, peak_mm_h, after_mm_h, mm_delta = mm_metrics
    mm_breach_before = mm_before < MM_WARN
    mm_breach_peak_or_after = peak_mm_h < MM_WARN or after_mm_h < MM_WARN
    mm_improves = after_mm_h > mm_before
    mm_not_worsened = after_mm_h >= mm_before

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
    return 'IMPROVING' if mm_delta < 0 and mm_improves else 'PASS'


def assess_margin(account, positions, old, new, sides, qty, target_size, target_qty, reserve,
                  rules, credit, repayment=None):
    """Evaluate 1.12x IM Spot-loop guardrail and 2.0x MM liquidation health guardrail."""
    repayment = repayment or {}
    borrow_im_freed = repayment.get('borrowImFreedUsd', 0)
    borrow_mm_freed = repayment.get('borrowMmFreedUsd', 0)
    transfer_fee = repayment.get('transferFeeUsd', 0)
    required = required_mm = released = released_mm = None
    peak_i = peak_m = final_i = final_m = None
    gap = None
    tiers = {}
    try:
        required, required_mm, released, released_mm = contract_changes(
            positions, rules, new, sides, target_size, target_qty, old, qty, peak_tiers=tiers)
        peak_i, peak_m, final_i, final_m = fee_debt_margin(account, credit, repayment)
    except ValueError as exc:
        gap = str(exc)
        if released is None:
            # Keep evidence for closing the old pair even when the target lacks tiers.
            try:
                _, _, released, released_mm = contract_changes(
                    positions, rules, None, sides, 0, old=old, close_qty=qty)
            except ValueError:
                pass
    result = {
        'peakTargetTiers': tiers if required is not None else {},
        'minimumImDeltaUsd': required - released if required is not None else None,
        'releasedImUsd': released, 'requiredImUsd': required,
        'releasedMmUsd': released_mm, 'requiredMmUsd': required_mm,
        'borrowImFreedUsd': borrow_im_freed, 'borrowMmFreedUsd': borrow_mm_freed,
        'liquidationDistancePct': account.get('liquidationDistancePct'),
        'marginStatus': 'UNKNOWN', 'imBeforeUsd': account.get('initialMargin'),
        'bufferBeforeUsd': account.get('bufferToWarn115Usd'), 'entryReserveUsd': reserve,
        'mmBeforeUsd': account.get('maintenanceMargin'),
    }
    if gap:
        result['missing'] = gap
    result.update(borrowImAddedPeakUsd=peak_i, borrowMmAddedPeakUsd=peak_m,
                  borrowImAddedAfterUsd=final_i, borrowMmAddedAfterUsd=final_m)
    available = account.get('availableMargin')
    remaining = dec(available) - required - peak_i - reserve if available is not None and not gap else None
    result.update(availableBeforeUsd=available, availableAfterReserveUsd=remaining)
    if remaining is not None and remaining < 0:
        result['marginStatus'] = 'BLOCKED'
    if available is None:
        result.setdefault('missing', 'available margin')
    if None in (account.get('marginBalance'), account.get('initialMargin')):
        result.setdefault('missing', 'account IM')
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
    if gap:
        return result
    if im <= 0 or im + required < released + borrow_im_freed:
        result['missing'] = 'account IM'
        return result

    peak = im + required + peak_i
    after = max(Decimal(0), im + required + final_i - released - borrow_im_freed)
    eq_peak, eq_after = eq - reserve, eq - reserve - transfer_fee
    before_buffer = eq - WARN * im
    after_buffer = eq_after - WARN * after
    peak_buffer = eq_peak - WARN * peak
    spot_before = eq - SPOT_FLOOR * im
    spot_peak = eq_peak - SPOT_FLOOR * peak
    spot_after = eq_after - SPOT_FLOOR * after

    mm_metrics = None
    if mm_acct is not None and mm_acct > 0 and mm_acct + required_mm >= released_mm:
        peak_mm = mm_acct + required_mm + peak_m
        after_mm = max(Decimal(0), mm_acct + required_mm + final_m - released_mm - borrow_mm_freed)
        mm_delta = required_mm + final_m - released_mm - borrow_mm_freed
        peak_mm_h = eq_peak / peak_mm if peak_mm > 0 else None
        after_mm_h = eq_after / after_mm if after_mm > 0 else None
        result.update({
            'peakMmUsd': peak_mm, 'mmAfterUsd': after_mm, 'mmDeltaUsd': mm_delta,
            'mmHealthBefore': eq / mm_acct, 'peakMmHealth': peak_mm_h, 'mmHealthAfter': after_mm_h,
        })
        if peak_mm_h is not None and after_mm_h is not None:
            mm_metrics = (eq / mm_acct, peak_mm_h, after_mm_h, mm_delta)

    if mm_metrics is None:
        result['missing'] = 'account MM'
    status = _guardrail_status(remaining, spot_before, spot_peak, spot_after, mm_metrics)
    result.update({
        'marginStatus': status,
        'imDeltaUsd': required + final_i - released - borrow_im_freed,
        'imAfterUsd': after, 'peakImUsd': peak,
        'bufferBeforeUsd': before_buffer, 'bufferAfterUsd': after_buffer, 'peakBufferUsd': peak_buffer,
        'spotFloorBeforeUsd': spot_before, 'spotFloorPeakUsd': spot_peak, 'spotFloorAfterUsd': spot_after,
        'coverageBefore': eq / im,
        'coverageAfter': (eq_after / after) if after > 0 else None,
        'peakCoverage': (eq_peak / peak) if peak > 0 else None,
    })
    return result
