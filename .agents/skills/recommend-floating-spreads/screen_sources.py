"""Fee, latency, role assignment, and account context helpers for spread screening."""

from collections import defaultdict
from decimal import Decimal
import json
from pathlib import Path
import statistics
import sys

SKILL_DIR = Path(__file__).resolve().parent
SKILLS_ROOT = SKILL_DIR.parent
for _p in (
    str(SKILLS_ROOT / 'review-two-leg-carry'),
    str(SKILLS_ROOT / 'review-open'),
):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from screen_cash import WARN, dec  # noqa: E402
from screen_debt import winning_leg_upnl_pct  # noqa: E402
from screen_margin import position_map  # noqa: E402
from funding_sources import local_contract_id  # noqa: E402
from market_sources import _pct  # noqa: E402
from open_sources import summarize_portfolio_concentration  # noqa: E402
from screen_market import analyze_book_liquidity, analyze_funding_stability  # noqa: F401, E402
from screen_scoring import pair_key, score_and_classify  # noqa: F401, E402

SLOW_HEDGE_MS = 300.0
DEFAULT_FEE_BP = (dec('1.8'), dec('4.2'))


def build_fee_lookup(fees_data):
    """Parse /api/fees rows into symbol-level and venue-level maker/taker bps."""
    by_symbol = {}
    by_venue = {}
    for row in fees_data or []:
        ex = str(row.get('exchangeType') or '').upper()
        if not ex:
            continue
        if row.get('futureMakerFee') is not None and row.get('futureTakerFee') is not None:
            by_venue[ex] = (
                dec(row['futureMakerFee']) * 10000, dec(row['futureTakerFee']) * 10000,
            )
        for sp in row.get('specialFeeList') or []:
            sym = str(sp.get('symbol') or '').upper()
            if sym and sp.get('makerFeeRate') is not None and sp.get('takerFeeRate') is not None:
                by_symbol[sym] = (
                    dec(sp['makerFeeRate']) * 10000,
                    dec(sp['takerFeeRate']) * 10000,
                )
    return {'bySymbol': by_symbol, 'byVenue': by_venue}


def leg_fee_bp(lookup, symbol, venue, default=DEFAULT_FEE_BP):
    """Return (maker_bp, taker_bp, is_special) for a perp leg."""
    sym, ex = str(symbol or '').upper(), str(venue or '').upper()
    by_sym = (lookup or {}).get('bySymbol') or {}
    if sym and sym in by_sym:
        m, t = by_sym[sym]
        return m, t, True
    by_ven = (lookup or {}).get('byVenue') or {}
    if ex and ex in by_ven:
        m, t = by_ven[ex]
        return m, t, False
    return default[0], default[1], False


def compute_execution_times(orders_data):
    """Aggregate filled MARKET IOC perp order latencies by exchange (ms)."""
    orders = (
        orders_data.get('orders') or orders_data.get('list') or []
        if isinstance(orders_data, dict)
        else (orders_data or [])
    )
    by_ex = defaultdict(list)
    for o in orders:
        parts = str(o.get('symbol') or '').upper().split('_')
        if len(parts) < 2 or parts[1] != 'FUTURE':
            continue
        if o.get('type') != 'MARKET' or o.get('timeInForce') != 'IOC':
            continue
        try:
            if float(o.get('executedQty') or 0.0) <= 0.0:
                continue
            dur = float(o['updateTime']) - float(o['createTime'])
        except (KeyError, TypeError, ValueError):
            continue
        if dur >= 0.0:
            by_ex[parts[0]].append(dur)

    out = {}
    for ex, vals in sorted(by_ex.items()):
        vals.sort()
        out[ex] = {
            'samples': len(vals),
            'medianMs': round(statistics.median(vals), 1),
            'p90Ms': round(_pct(vals, 0.9), 1),
            'maxMs': round(vals[-1], 1),
        }
    return out


def pick_maker_role(short_venue, long_venue, short_sym, long_sym, fee_lookup, exec_times):
    """Choose maker/hedge leg assignment from venue fill latency and fees."""
    sv, lv = short_venue.upper(), long_venue.upper()
    sm, st, s_spec = leg_fee_bp(fee_lookup, short_sym, sv)
    lm, lt, l_spec = leg_fee_bp(fee_lookup, long_sym, lv)
    s_lat = (exec_times or {}).get(sv, {}).get('medianMs')
    l_lat = (exec_times or {}).get(lv, {}).get('medianMs')

    entry_sm, entry_lm = sm + lt, lm + st
    if s_lat is not None and l_lat is not None and abs(s_lat - l_lat) >= SLOW_HEDGE_MS:
        maker_side, reason = ('short' if s_lat > l_lat else 'long'), 'avoid-slow-hedge'
    elif (s_lat is not None and s_lat >= SLOW_HEDGE_MS) ^ (l_lat is not None and l_lat >= SLOW_HEDGE_MS):
        maker_side, reason = ('short' if (s_lat is not None and s_lat >= SLOW_HEDGE_MS) else 'long'), 'known-slow-venue-maker'
    elif entry_sm != entry_lm:
        maker_side, reason = ('short' if entry_sm < entry_lm else 'long'), 'lower-fee'
    else:
        maker_side, reason = 'short', 'default-short'

    if maker_side == 'short':
        entry_fee, maker_v, hedge_v, maker_lat, hedge_lat = entry_sm, sv, lv, s_lat, l_lat
    else:
        entry_fee, maker_v, hedge_v, maker_lat, hedge_lat = entry_lm, lv, sv, l_lat, s_lat

    return {
        'makerSide': maker_side,
        'makerVenue': maker_v,
        'hedgeVenue': hedge_v,
        'makerReason': reason,
        'shortEntryFeeBp': sm if maker_side == 'short' else st,
        'longEntryFeeBp': lt if maker_side == 'short' else lm,
        'shortTakerFeeBp': st, 'longTakerFeeBp': lt,
        'feesVerified': all(
            sym in fee_lookup['bySymbol'] or ex in fee_lookup['byVenue']
            for sym, ex in ((short_sym, sv), (long_sym, lv))
        ),
        'entryFeeBp': entry_fee,
        'rtMakerExitFeeBp': 2 * entry_fee,
        'rtBothTakerFeeBp': entry_fee + st + lt,
        'hasSpecialFee': s_spec or l_spec,
        'makerLatencyMs': maker_lat,
        'hedgeLatencyMs': hedge_lat,
        'slowHedgeMs': hedge_lat if (hedge_lat is not None and hedge_lat >= SLOW_HEDGE_MS) else None,
    }


def _extract_held_pairs(slices_data, positions_data):
    """Aggregate open funding-two-leg slice holdings by 5-tuple (coin, shortVenue, shortQuote, longVenue, longQuote)."""
    slices = (slices_data or {}).get('slices') if isinstance(slices_data, dict) else (slices_data or [])
    price_by_sym = {}
    for p in (positions_data or {}).get('positions') or []:
        mark = dec(p.get('markPrice') or 0)
        if mark > 0:
            price_by_sym[p['symbol']] = mark
    for entry in (positions_data or {}).get('exposure') or []:
        for leg in entry.get('legs') or []:
            qty, val = dec(leg.get('qty') or 0), dec(leg.get('value') or 0)
            if qty > 0 and val > 0:
                price_by_sym.setdefault(leg['symbol'], val / qty)

    grouped = defaultdict(lambda: {
        'qty': Decimal(0), 'notionalUsd': Decimal(0), 'freeQty': Decimal(0),
        'sliceCount': 0, 'candidateId': None,
    })
    for s in slices or []:
        if s.get('kind') != 'funding-two-leg':
            continue
        legs = s.get('legs') or []
        short_l = next((l for l in legs if l.get('side') == 'short'), None)
        long_l = next((l for l in legs if l.get('side') == 'long'), None)
        if not short_l or not long_l:
            continue
        qty = min(dec(short_l.get('qty') or 0), dec(long_l.get('qty') or 0))
        if qty <= 0:
            continue
        sc, lc = str(short_l.get('contract') or ''), str(long_l.get('contract') or '')
        sp, lp = sc.split('_'), lc.split('_')
        if len(sp) < 4 or len(lp) < 4:
            continue
        coin, sv, sq, lv, lq = sp[2].upper(), sp[0].upper(), sp[3].upper(), lp[0].upper(), lp[3].upper()
        px = price_by_sym.get(sc) or price_by_sym.get(lc) or 0
        key = (coin, sv, sq, lv, lq, sc, lc)
        reducible = s.get('reducible') or {}
        free = [dec((reducible.get(side) or {}).get('reducible') or 0) for side in ('short', 'long')]
        grouped[key]['freeQty'] += max(0, min(qty, *free))
        grouped[key]['price'] = px
        grouped[key]['qty'] += qty
        grouped[key]['notionalUsd'] += qty * px
        grouped[key]['sliceCount'] += 1
        if not grouped[key]['candidateId']:
            cid = (s.get('source') or {}).get('candidateId')
            if not cid:
                scid = local_contract_id(sv, coin, sq)
                lcid = local_contract_id(lv, coin, lq)
                if scid and lcid:
                    cid = json.dumps([coin, sv, scid, lv, lcid], separators=(',', ':'))
            grouped[key]['candidateId'] = cid

    return [
        {
            'coin': k[0], 'shortVenue': k[1], 'shortQuote': k[2], 'longVenue': k[3], 'longQuote': k[4],
            'candidateId': v['candidateId'], 'reducibleUsd': v['freeQty'] * v['price'],
            'reducibleQty': v['freeQty'], 'referencePrice': v['price'],
            'shortSymbol': k[5], 'longSymbol': k[6],
            'qty': v['qty'], 'notionalUsd': v['notionalUsd'], 'sliceCount': v['sliceCount'],
        }
        for k, v in sorted(grouped.items(), key=lambda item: -item[1]['notionalUsd'])
    ]


def _opt_dec(value):
    return dec(value) if value not in (None, '') else None


def summarize_account_context(interest_data, positions_data, risk_summary, slices_data=None):
    """Build redacted account margins, borrow costs, concentration, and held pairs."""
    acct = (interest_data or {}).get('account') or {}
    raw_buckets = (interest_data or {}).get('buckets')
    rates_err = (interest_data or {}).get('ratesError')
    buckets_ok = isinstance(raw_buckets, list) and not rates_err

    buckets, high_borrow_thin = [], []
    usdt_liab = usdt_daily = Decimal(0)
    crossex_usdt_rate = None
    borrowed_usdt_rates = []

    if buckets_ok:
        for b in raw_buckets:
            venue, coin = str(b.get('venue') or '').upper(), str(b.get('coin') or '').upper()
            eq, borrow = dec(b.get('equity') or 0), dec(b.get('borrow') or 0)
            rate_apr = dec(b.get('ratePerYear') or 0) * 100
            daily_int = dec(b.get('interestPerDayUsd') or 0)
            if any(b.get(k) is None for k in ('equity', 'borrow', 'ratePerYear')):
                buckets_ok = False
                interest_err = f'incomplete bucket {venue}/{coin}'
                break
            item = {
                'venue': venue, 'coin': coin, 'equity': eq, 'borrow': borrow,
                'cash': _opt_dec(b.get('cash')),
                'upnl': _opt_dec(b.get('upnl')),
                'imHeldUsd': _opt_dec(b.get('imHeldUsd')),
                'mmHeldUsd': _opt_dec(b.get('mmHeldUsd')),
                'rateAprPct': rate_apr, 'interestPerDayUsd': daily_int,
            }
            buckets.append(item)
            if coin == 'USDT':
                usdt_liab += borrow
                usdt_daily += daily_int
                if venue == 'CROSSEX':
                    crossex_usdt_rate = rate_apr
                elif borrow > 0:
                    borrowed_usdt_rates.append(rate_apr)
            if rate_apr >= 10 and eq < 500:
                high_borrow_thin.append(item)
        usdt_rate = crossex_usdt_rate if crossex_usdt_rate is not None else (max(borrowed_usdt_rates) if borrowed_usdt_rates else None)
    else:
        usdt_rate = None
        interest_err = rates_err or ('account/interest unreadable' if interest_data is None else 'buckets null')

    mb = dec(acct['marginBalance']) if acct.get('marginBalance') is not None else (risk_summary or {}).get('equityUsd')
    im = dec(acct['initialMargin']) if acct.get('initialMargin') is not None else None
    avail = dec(acct['availableMargin']) if acct.get('availableMargin') is not None else None
    mm = dec(acct['maintenanceMargin']) if acct.get('maintenanceMargin') is not None else None
    im_cov = float(acct['initialMarginRate']) if acct.get('initialMarginRate') else (risk_summary or {}).get('imCoverage')
    mm_ratio = float(acct['maintenanceMarginRate']) if acct.get('maintenanceMarginRate') else (risk_summary or {}).get('mmHealthRatio')
    buf_115 = (dec(mb) - WARN * im) if (mb is not None and im is not None) else (risk_summary or {}).get('bufferToWarn115Usd')

    conc = summarize_portfolio_concentration(positions_data) if positions_data else {
        'totalSingleSideNotional': 0.0, 'totalIM': 0.0, 'totalMM': 0.0, 'byCoin': [], 'byVenue': [],
    }
    return {
        'marginBalance': mb,
        'initialMargin': im,
        'availableMargin': avail,
        'maintenanceMargin': mm,
        'imCoverage': round(im_cov, 3) if im_cov is not None else None,
        'mmHealthRatio': round(mm_ratio, 3) if mm_ratio is not None else None,
        'liquidationDistancePct': (risk_summary or {}).get('liquidationDistancePct'),
        'bufferToWarn115Usd': buf_115,
        'interestRatesAvailable': buckets_ok,
        'interestRatesError': None if buckets_ok else interest_err,
        'interestBuckets': buckets,
        'usdtLiabilityUsd': round(usdt_liab, 2) if buckets_ok else None,
        'usdtBorrowAprPct': float(usdt_rate) if usdt_rate is not None else None,
        'usdtDailyInterestUsd': round(usdt_daily, 4) if buckets_ok else None,
        'highBorrowThinBuckets': high_borrow_thin,
        'concentration': conc,
        'heldPairs': _extract_held_pairs(slices_data, positions_data),
        'risk': risk_summary,
    }


def find_rotation_sources(held_pairs, board_rows_by_key, positions_data=None, account=None):
    """Identify held floating pairs that are negative, degraded, or high-uPnL weak-carry."""
    pos_map = position_map(positions_data) if positions_data else {}
    out = []
    for hp in held_pairs or []:
        row = board_rows_by_key.get(pair_key(hp))
        if not row:
            continue
        apr_now, apr30, apr7, apr24 = row.get('aprNow'), row.get('apr30d'), row.get('apr7d'), row.get('apr24h')
        best_pct, best_side = winning_leg_upnl_pct(hp, pos_map, account)
        carries = [v for v in (apr30, apr7) if v is not None]
        min_carry = min(carries) if carries else None
        reasons = []
        if apr_now is not None and apr_now < 0.0:
            reasons.append('now-negative')
        if apr30 is not None and apr30 < 3.5:
            reasons.append('low-30d')
        if apr7 is not None and apr7 < 3.0:
            reasons.append('low-7d')
        if apr24 is not None and apr24 < -2.0:
            reasons.append('recent-24h-severe-neg')
        if best_pct is not None and best_pct >= Decimal('0.15') and min_carry is not None and min_carry < 5.0:
            reasons.append('high-upnl-weak-carry')
        if reasons:
            out.append({
                **hp, 'aprNow': apr_now, 'apr24h': apr24, 'apr7d': apr7, 'apr30d': apr30,
                'reasons': reasons,
                'winningLegUpnlPct': float(round(best_pct * 100, 2)) if best_pct is not None else None,
                'winningLegSide': best_side,
            })
    out.sort(key=lambda x: (x['aprNow'] if x['aprNow'] is not None else 999.0, x['apr30d'] if x['apr30d'] is not None else 999.0))
    return out
