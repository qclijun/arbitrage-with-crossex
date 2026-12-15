"""Read-only winning-leg realization and cross-wallet debt repayment estimates."""

from collections import defaultdict
from decimal import Decimal

from screen_cash import HORIZONS, SIDES, borrow, bucket_key, dec

CONVERT_RATE = Decimal('0.002')
HYPERLIQUID_FREE_BORROW_USDC = Decimal('10000')
MIN_DUST_USD = Decimal('0.01')

# Gate CrossEx transfer wallets (BINANCE/USDC has no CrossEx transfer account).
TRANSFER_RULES = {
    ('CROSSEX', 'USDT'): {'outFee': Decimal('0'), 'inFee': Decimal('0'), 'min': Decimal('0.01')},
    ('GATE', 'USDC'): {'outFee': Decimal('0'), 'inFee': Decimal('0'), 'min': Decimal('0.01')},
    ('HYPERLIQUID', 'USDC'): {'outFee': Decimal('1'), 'inFee': Decimal('0.05'), 'min': Decimal('11')},
    ('LIGHTER', 'USDC'): {'outFee': Decimal('0'), 'inFee': Decimal('1.03'), 'min': Decimal('11')},
    ('DERIBIT', 'USDC'): {'outFee': Decimal('1'), 'inFee': Decimal('1'), 'min': Decimal('11')},
}


def charged_borrow(venue, coin, borrow_usd):
    """Interest-bearing borrow balance for a wallet."""
    amt = max(Decimal(0), dec(borrow_usd))
    if (venue, coin) == ('HYPERLIQUID', 'USDC'):
        return max(Decimal(0), amt - HYPERLIQUID_FREE_BORROW_USDC)
    return amt


def _buckets_map(account):
    if not account or not account.get('interestRatesAvailable'):
        return None
    return {(b['venue'], b['coin']): b for b in account.get('interestBuckets') or []}


def has_transferable_charged_debt(account, exclude_wallet=None):
    """True when another transferable wallet carries positive interest-bearing debt."""
    buckets = _buckets_map(account)
    if not buckets:
        return False
    for key, b in buckets.items():
        if key not in TRANSFER_RULES or key == exclude_wallet:
            continue
        if dec(b['rateAprPct']) > 0 and charged_borrow(key[0], key[1], b['borrow']) > 0:
            return True
    return False


def position_upnl(positions, row, side):
    """Return (abs_qty, abs_value, signed_upnl) for one held perp leg, or None."""
    p = (positions or {}).get(row.get(side + 'Symbol')) or {}
    qty = dec(p.get('positionQty') or 0)
    if p.get('positionSide') in ('SHORT', 'LONG'):
        qty = abs(qty) * (-1 if p['positionSide'] == 'SHORT' else 1)
    if not qty or (qty < 0) != (side == 'short'):
        return None
    raw_upnl = p.get('upnl')
    if raw_upnl in (None, ''):
        return None
    val = abs(dec(p.get('positionValue') or 0))
    if val <= 0:
        return None
    return abs(qty), val, dec(raw_upnl)


def _is_transferable_winner(buckets, account, positions, row, side):
    wk = bucket_key(row, side, buckets)
    if wk not in TRANSFER_RULES or not has_transferable_charged_debt(account, exclude_wallet=wk):
        return None
    if dec(buckets[wk]['equity']) <= 0:
        return None
    info = position_upnl(positions, row, side)
    if not info or info[2] <= 0:
        return None
    return wk, info


def winning_leg_upnl_pct(hp, positions, account):
    """Return (best_upnl_pct_of_value, side) across symmetric short/long winning legs."""
    buckets = _buckets_map(account)
    if not buckets or not positions:
        return None, None
    best_pct = best_side = None
    for side in SIDES:
        hit = _is_transferable_winner(buckets, account, positions, hp, side)
        if not hit:
            continue
        pct = hit[1][2] / hit[1][1]
        if best_pct is None or pct > best_pct:
            best_pct, best_side = pct, side
    return best_pct, best_side


def can_realize_shared_leg(account, positions, old, shared_side):
    """True when closing the shared leg (long or short) can unlock cash for cross-wallet debt."""
    buckets = _buckets_map(account)
    if not buckets or not positions:
        return False
    hit = _is_transferable_winner(buckets, account, positions, old, shared_side)
    return bool(hit and buckets[hit[0]].get('cash') is not None)


def _empty_repay(status, spot_loop_ok, realized_total=Decimal(0)):
    return {
        'status': status,
        'realizedUpnlUsd': realized_total,
        'unlockedCashUsd': Decimal(0),
        'repaidUsd': Decimal(0),
        'transferFeeUsd': Decimal(0),
        'annualInterestSavedUsd': Decimal(0),
        'borrowImFreedUsd': Decimal(0),
        'borrowMmFreedUsd': Decimal(0),
        'spotLoopAvailable': bool(spot_loop_ok),
        'transfers': [],
    }


def _allocate_transfers(buckets, unlocked, remaining_charged, horizon_days, spot_loop_ok):
    transfers = []
    repaid_by_dst = defaultdict(Decimal)
    total_fee = annual_saved = Decimal(0)

    src_order = sorted(unlocked, key=lambda k: (TRANSFER_RULES[k]['outFee'], k))
    for src in src_order:
        src_rule = TRANSFER_RULES[src]
        avail = unlocked[src]
        if avail < src_rule['min'] or avail <= src_rule['outFee']:
            continue
        rem_at_spot = avail - src_rule['outFee']
        proposed = []
        dst_order = sorted(
            (k for k in remaining_charged if k != src and remaining_charged[k] > 0),
            key=lambda k: (-dec(buckets[k]['rateAprPct']), TRANSFER_RULES[k]['inFee'], k),
        )
        for dst in dst_order:
            dst_rule = TRANSFER_RULES[dst]
            conv_rate = CONVERT_RATE if (src[1] != dst[1] and not spot_loop_ok) else Decimal(0)
            max_gross_dst = rem_at_spot * (Decimal(1) - conv_rate)
            if max_gross_dst < dst_rule['min'] or max_gross_dst <= dst_rule['inFee']:
                continue
            need_transfer = remaining_charged[dst] + dst_rule['inFee']
            transfer_amt = min(max_gross_dst, max(need_transfer, dst_rule['min']))
            repaid = min(remaining_charged[dst], transfer_amt - dst_rule['inFee'])
            if repaid <= 0:
                continue
            spot_used = transfer_amt / (Decimal(1) - conv_rate)
            dst_fee = dst_rule['inFee'] + (spot_used - transfer_amt)
            saved_annual = repaid * dec(buckets[dst]['rateAprPct']) / 100
            if saved_annual * horizon_days / 365 <= dst_fee:
                continue
            proposed.append((dst, repaid, spot_used, dst_fee, saved_annual))
            rem_at_spot -= spot_used

        if not proposed:
            continue
        total_spot_used = sum(p[2] for p in proposed)
        total_dst_fee = sum(p[3] for p in proposed)
        total_saved_annual = sum(p[4] for p in proposed)
        batch_fee = src_rule['outFee'] + total_dst_fee
        if total_spot_used + src_rule['outFee'] < src_rule['min']:
            continue
        if total_saved_annual * horizon_days / 365 <= batch_fee:
            continue

        total_fee += batch_fee
        annual_saved += total_saved_annual
        for idx, (dst, repaid, spot_used, dst_fee, saved_annual) in enumerate(proposed):
            remaining_charged[dst] -= repaid
            repaid_by_dst[dst] += repaid
            row_fee = dst_fee + (src_rule['outFee'] if idx == 0 else Decimal(0))
            transfers.append({
                'fromVenue': src[0], 'fromCoin': src[1],
                'toVenue': dst[0], 'toCoin': dst[1],
                'repaidUsd': repaid, 'transferFeeUsd': row_fee,
                'annualSavedUsd': saved_annual,
                'via': 'convert' if (src[1] != dst[1] and not spot_loop_ok) else 'spot_loop',
            })
    return transfers, repaid_by_dst, total_fee, annual_saved


def plan_debt_repayment(account, positions, old, sides, qty, trades, horizon_days, spot_loop_ok):
    """Estimate unlocked cash from closing `sides` and greedy debt repayment across wallets."""
    buckets = _buckets_map(account)
    if not buckets:
        return _empty_repay('UNVERIFIED', spot_loop_ok)

    changes = defaultdict(Decimal)
    for row, side, fee, pnl in trades:
        key = bucket_key(row, side, buckets)
        if key is None:
            return _empty_repay('UNVERIFIED', spot_loop_ok)
        changes[key] += pnl - fee

    trade_debt_delta = {}
    remaining_charged = {}
    for key, b in buckets.items():
        eq_b, orig_b = dec(b['equity']), dec(b['borrow'])
        chg = changes.get(key, Decimal(0))
        delta = max(-orig_b, max(Decimal(0), -eq_b - chg) - max(Decimal(0), -eq_b))
        trade_debt_delta[key] = delta
        if key in TRANSFER_RULES and dec(b['rateAprPct']) > 0:
            cb = charged_borrow(key[0], key[1], orig_b + delta)
            if cb > 0:
                remaining_charged[key] = cb

    realized_total = Decimal(0)
    realized_by_wallet = defaultdict(Decimal)
    unverified = False
    for side in sides:
        info = position_upnl(positions, old, side)
        if not info or qty is None or qty > info[0]:
            unverified = True
            continue
        leg_pnl = info[2] * qty / info[0]
        realized_total += leg_pnl
        wk = bucket_key(old, side, buckets)
        if wk in TRANSFER_RULES:
            if buckets[wk].get('cash') is None:
                unverified = True
                continue
            realized_by_wallet[wk] += leg_pnl

    if not remaining_charged:
        return _empty_repay('NO_DEBT', spot_loop_ok, realized_total)

    unlocked = {}
    for wk, realized_w in realized_by_wallet.items():
        b = buckets[wk]
        cash_before, eq_before = dec(b['cash']), dec(b['equity'])
        fee_w = -changes.get(wk, Decimal(0))
        t_before = max(Decimal(0), min(cash_before, eq_before))
        t_after = max(Decimal(0), min(cash_before + realized_w - fee_w, eq_before - fee_w))
        u = max(Decimal(0), t_after - t_before)
        if u > 0:
            unlocked[wk] = u

    if not unlocked:
        status = 'UNVERIFIED' if unverified else 'NONE'
        return _empty_repay(status, spot_loop_ok, realized_total)

    transfers, repaid_by_dst, total_fee, annual_saved = _allocate_transfers(
        buckets, unlocked, remaining_charged, horizon_days, spot_loop_ok,
    )
    borrow_im_freed = borrow_mm_freed = Decimal(0)
    for dst, repaid_dst in repaid_by_dst.items():
        b = buckets[dst]
        orig_borrow = dec(b['borrow'])
        if orig_borrow <= 0:
            continue
        net_repaid = min(orig_borrow, max(Decimal(0), repaid_dst - trade_debt_delta.get(dst, Decimal(0))))
        if b.get('imHeldUsd') is not None:
            borrow_im_freed += net_repaid * dec(b['imHeldUsd']) / orig_borrow
        if b.get('mmHeldUsd') is not None:
            borrow_mm_freed += net_repaid * dec(b['mmHeldUsd']) / orig_borrow

    repaid_total = sum(repaid_by_dst.values(), Decimal(0))
    return {
        'status': 'REPAID' if repaid_total > 0 else 'NONE',
        'realizedUpnlUsd': realized_total,
        'unlockedCashUsd': sum(unlocked.values(), Decimal(0)),
        'repaidUsd': repaid_total,
        'transferFeeUsd': total_fee,
        'annualInterestSavedUsd': annual_saved,
        'borrowImFreedUsd': borrow_im_freed,
        'borrowMmFreedUsd': borrow_mm_freed,
        'spotLoopAvailable': bool(spot_loop_ok),
        'transfers': transfers,
    }


def standalone_realize_only(account, positions, old, sides, qty, size, horizon_days, spot_loop_ok):
    """Baseline opportunity cost: keep `old` and only close/reopen winning leg(s) in `sides`."""
    buckets = _buckets_map(account)
    any_debt = has_transferable_charged_debt(account)
    if not any_debt:
        return {
            'status': 'NO_DEBT', 'worthIt': False, 'sides': [],
            'repaidUsd': Decimal(0), 'tradeCostUsd': Decimal(0),
            'transferFeeUsd': Decimal(0), 'annualInterestSavedUsd': Decimal(0),
            'netBenefitByHorizon': {str(h): Decimal(0) for h in HORIZONS},
        }
    if not buckets or not positions:
        return {
            'status': 'UNVERIFIED', 'worthIt': None, 'sides': [],
            'repaidUsd': None, 'tradeCostUsd': None,
            'transferFeeUsd': None, 'annualInterestSavedUsd': None,
            'netBenefitByHorizon': {},
        }

    winning_sides = []
    any_missing = False
    for s in sides:
        wk = bucket_key(old, s, buckets)
        if wk not in TRANSFER_RULES or not has_transferable_charged_debt(account, exclude_wallet=wk):
            continue
        if dec(buckets[wk]['equity']) <= 0:
            continue
        info = position_upnl(positions, old, s)
        if buckets[wk].get('cash') is None or info is None or qty is None or qty > info[0]:
            any_missing = True
            continue
        if info[2] > 0:
            winning_sides.append(s)

    if any_missing:
        return {
            'status': 'UNVERIFIED', 'worthIt': None, 'sides': [],
            'repaidUsd': None, 'tradeCostUsd': None,
            'transferFeeUsd': None, 'annualInterestSavedUsd': None,
            'netBenefitByHorizon': {},
        }
    if not winning_sides:
        return {
            'status': 'NO_WINNING_LEG', 'worthIt': False, 'sides': [],
            'repaidUsd': Decimal(0), 'tradeCostUsd': Decimal(0),
            'transferFeeUsd': Decimal(0), 'annualInterestSavedUsd': Decimal(0),
            'netBenefitByHorizon': {str(h): Decimal(0) for h in HORIZONS},
        }

    role, book = old.get('role') or {}, old.get('book') or {}
    realize_trades = []
    trade_cost = Decimal(0)
    for s in winning_sides:
        bid_ask_bp = book.get(s + 'BidAskBp')
        if not role.get('feesVerified') or bid_ask_bp is None:
            return {
                'status': 'UNVERIFIED', 'worthIt': None, 'sides': winning_sides,
                'repaidUsd': None, 'tradeCostUsd': None,
                'transferFeeUsd': None, 'annualInterestSavedUsd': None,
                'netBenefitByHorizon': {},
            }
        fee_s = 2 * size * dec(role[s + 'TakerFeeBp']) / 10000
        spread_s = size * dec(bid_ask_bp) / 10000
        trade_cost += fee_s + spread_s
        realize_trades.append((old, s, fee_s, 0))

    repay = plan_debt_repayment(account, positions, old, winning_sides, qty, realize_trades, horizon_days, spot_loop_ok)
    direct = borrow(account, realize_trades)
    if direct is None or repay['status'] == 'UNVERIFIED':
        return {
            'status': 'UNVERIFIED', 'worthIt': None, 'sides': winning_sides,
            'repaidUsd': None, 'tradeCostUsd': None,
            'transferFeeUsd': None, 'annualInterestSavedUsd': None,
            'netBenefitByHorizon': {},
        }

    net_by_h = {
        str(h): (repay['annualInterestSavedUsd'] - direct['annualInterestDeltaUsd']) * h / 365
        - trade_cost - repay['transferFeeUsd']
        for h in HORIZONS
    }
    return {
        'status': 'OK',
        'worthIt': net_by_h[str(horizon_days)] > 0,
        'sides': winning_sides,
        'repaidUsd': repay['repaidUsd'],
        'tradeCostUsd': trade_cost,
        'transferFeeUsd': repay['transferFeeUsd'],
        'annualInterestSavedUsd': repay['annualInterestSavedUsd'],
        'netBenefitByHorizon': net_by_h,
    }
