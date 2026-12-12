"""Read-only local analyzers for two-leg open reviews.

Re-exports SQLite market analyzers from market_sources.py and observation
parsing from obs_parser.py alongside portfolio and cost/payback helpers.
"""

import json
from collections import defaultdict

from market_sources import analyze_book_samples, analyze_funding_history  # noqa: F401
from obs_parser import OBS_OPS, parse_obs_deal  # noqa: F401


def summarize_portfolio_concentration(positions_data):
    """Aggregate /api/positions exposure + initial/maintenance margin by coin and venue."""
    exp_map = {}
    for entry in (positions_data or {}).get('exposure') or []:
        for leg in entry.get('legs') or []:
            exp_map[leg['symbol']] = (entry['base'], leg['exchange'], leg['side'], float(leg['value']))

    by_coin = defaultdict(lambda: {'notional': 0.0, 'im': 0.0, 'mm': 0.0})
    by_venue = defaultdict(lambda: {'longNotional': 0.0, 'shortNotional': 0.0, 'im': 0.0, 'mm': 0.0})
    tot_im = tot_mm = tot_notional = tot_short = 0.0
    for pos in (positions_data or {}).get('positions') or []:
        sym = pos['symbol']
        if sym not in exp_map:
            continue
        base, ex, side, val = exp_map[sym]
        im = float(pos.get('initialMargin') or 0.0)
        mm = float(pos.get('maintenanceMargin') or 0.0)
        tot_im += im
        tot_mm += mm
        by_coin[base]['im'] += im
        by_coin[base]['mm'] += mm
        by_venue[ex]['im'] += im
        by_venue[ex]['mm'] += mm
        if side == 'LONG':
            by_coin[base]['notional'] += val
            by_venue[ex]['longNotional'] += val
            tot_notional += val
        else:
            by_venue[ex]['shortNotional'] += val
            tot_short += val

    coins = [
        {'coin': k, **v,
         'notionalPct': v['notional'] / tot_notional * 100.0 if tot_notional else 0.0,
         'imPct': v['im'] / tot_im * 100.0 if tot_im else 0.0,
         'mmPct': v['mm'] / tot_mm * 100.0 if tot_mm else 0.0}
        for k, v in sorted(by_coin.items(), key=lambda item: -item[1]['im'])
    ]
    venues = [
        {'venue': k, **v,
         'shortPct': v['shortNotional'] / tot_short * 100.0 if tot_short else 0.0,
         'imPct': v['im'] / tot_im * 100.0 if tot_im else 0.0,
         'mmPct': v['mm'] / tot_mm * 100.0 if tot_mm else 0.0}
        for k, v in sorted(by_venue.items(), key=lambda item: -item[1]['im'])
    ]
    return {
        'totalSingleSideNotional': tot_notional,
        'totalIM': tot_im,
        'totalMM': tot_mm,
        'byCoin': coins,
        'byVenue': venues,
    }


def compute_cost_and_payback(pair, orders, intent_content, matched_trades, book_stats, funding_stats):
    """Compare preview fees/spread against actual fills and estimate exit cost & payback."""
    report = json.loads(pair.get('reportJson') or '{}')
    filled_qty = float(report.get('aFilled') or 0.0)
    target_qty = float(pair.get('targetQty') or 0.0)
    qty = filled_qty if filled_qty > 0 else target_qty
    a_fill = float(report['aAvgFill']) if report.get('aAvgFill') else None
    b_fill = float(report['bAvgFill']) if report.get('bAvgFill') else None
    notional = qty * ((a_fill + b_fill) / 2.0) if (a_fill and b_fill) else qty * float(pair.get('limitPrice') or 0.0)

    order_a_ids = {str(o.get('venueOrderId')) for o in orders if o.get('leg') == 'A' and o.get('venueOrderId')}
    order_b_ids = {str(o.get('venueOrderId')) for o in orders if o.get('leg') == 'B' and o.get('venueOrderId')}
    order_a_cids = {str(o.get('clientId')) for o in orders if o.get('leg') == 'A' and o.get('clientId')}
    order_b_cids = {str(o.get('clientId')) for o in orders if o.get('leg') == 'B' and o.get('clientId')}
    trades_a = [t for t in matched_trades if str(t.get('orderId')) in order_a_ids or str(t.get('text')) in order_a_cids]
    trades_b = [t for t in matched_trades if str(t.get('orderId')) in order_b_ids or str(t.get('text')) in order_b_cids]

    fees_cfg = (intent_content or {}).get('fees') or {}
    short_fees, long_fees = fees_cfg.get('short') or {}, fees_cfg.get('long') or {}
    a_role = next((o.get('kind') for o in orders if o.get('leg') == 'A' and o.get('kind')), 'maker')
    a_fee_rate = float((long_fees if pair['a']['side'] == 'BUY' else short_fees).get(a_role) or 0.0)
    b_fee_rate = float((short_fees if pair['a']['side'] == 'BUY' else long_fees).get('taker') or 0.0)

    if trades_a and trades_b:
        fee_a = sum(float(t.get('fee') or 0.0) for t in trades_a)
        fee_b = sum(float(t.get('fee') or 0.0) for t in trades_b)
        fee_source = 'trades'
    elif filled_qty > 0:
        fee_a = notional * a_fee_rate
        fee_b = notional * b_fee_rate
        fee_source = 'intent-estimated'
    else:
        fee_a = fee_b = 0.0
        fee_source = 'none-unfilled'

    preview_sp_bp = float(intent_content['entrySpreadBp']) if intent_content and intent_content.get('entrySpreadBp') is not None else None
    actual_sp_bp = float(report['actualEntrySpreadBp']) if report.get('actualEntrySpreadBp') is not None else None
    preview_sp_usd = preview_sp_bp / 1e4 * notional if preview_sp_bp is not None else None
    actual_sp_usd = actual_sp_bp / 1e4 * notional if actual_sp_bp is not None else None

    close_tt_fee_rate = float(short_fees.get('taker') or 0.0) + float(long_fees.get('taker') or 0.0)
    close_mt_fee_rate = min(
        float(short_fees.get('maker') or 0.0) + float(long_fees.get('taker') or 0.0),
        float(long_fees.get('maker') or 0.0) + float(short_fees.get('taker') or 0.0),
    )
    close_tt_fee = notional * close_tt_fee_rate
    close_mt_fee = notional * close_mt_fee_rate

    open_fee = fee_a + fee_b
    entry_cost_actual = (open_fee - (actual_sp_usd or 0.0)) if filled_qty > 0 else 0.0
    fee_and_entry = (entry_cost_actual + close_tt_fee) if filled_qty > 0 else None

    cs = (book_stats or {}).get('closeSpreadBp') or {}
    tt_bp = (cs.get('bothTaker') or {}).get('med')
    lm_bp = (cs.get('longMaker') or {}).get('med')
    sm_bp = (cs.get('shortMaker') or {}).get('med')
    best_maker_bp = max([x for x in (lm_bp, sm_bp) if x is not None], default=None)

    rt_both_taker = (fee_and_entry - tt_bp / 1e4 * notional) if (fee_and_entry is not None and tt_bp is not None) else None
    rt_best_maker = (entry_cost_actual + close_mt_fee - best_maker_bp / 1e4 * notional) if (filled_qty > 0 and best_maker_bp is not None) else None

    hold_days = float((intent_content or {}).get('holdDays') or 30.0)
    preview_daily = float(((intent_content or {}).get('amounts') or {}).get('daily')) if ((intent_content or {}).get('amounts') or {}).get('daily') else None

    scenarios = []
    win = (funding_stats or {}).get('windows') or {}
    stab = (funding_stats or {}).get('stability90d') or {}
    for label, apr_pct, fixed_daily in [
        ('previewDaily', None, preview_daily),
        ('24h', win.get('1d'), None),
        ('7d', win.get('7d'), None),
        ('30d', win.get('30d'), None),
        ('90d', win.get('90d'), None),
        ('90dDailyMed', stab.get('medianDailyApr'), None),
    ]:
        daily_u = fixed_daily if fixed_daily is not None else (notional * (apr_pct / 100.0) / 365.0 if apr_pct is not None else None)
        if daily_u is None:
            continue
        scenarios.append({
            'label': label,
            'aprPct': apr_pct if apr_pct is not None else (daily_u * 365.0 / notional * 100.0 if notional else None),
            'dailyUsd': daily_u,
            'paybackBothTakerDays': rt_both_taker / daily_u if (rt_both_taker is not None and daily_u > 0) else None,
            'netHoldBothTakerUsd': daily_u * hold_days - rt_both_taker if rt_both_taker is not None else None,
            'paybackMakerExitDays': rt_best_maker / daily_u if (rt_best_maker is not None and daily_u > 0) else None,
            'netHoldMakerExitUsd': daily_u * hold_days - rt_best_maker if rt_best_maker is not None else None,
        })

    return {
        'notional': notional,
        'filledQty': filled_qty,
        'feeSource': fee_source,
        'openFeeA': fee_a,
        'openFeeB': fee_b,
        'openFeeTotal': open_fee,
        'previewSpreadBp': preview_sp_bp,
        'previewSpreadUsd': preview_sp_usd,
        'actualSpreadBp': actual_sp_bp,
        'actualSpreadUsd': actual_sp_usd,
        'entryFloorBp': float(pair['entryFloorBp']) if pair.get('entryFloorBp') is not None else None,
        'openCostActualUsd': entry_cost_actual,
        'closeTakerFeeEst': close_tt_fee,
        'closeMakerTakerFeeEst': close_mt_fee,
        'previewNormalOneTime': float(((intent_content or {}).get('amounts') or {}).get('normalOneTime')) if ((intent_content or {}).get('amounts') or {}).get('normalOneTime') else None,
        'roundTripFeeAndEntryUsd': fee_and_entry,
        'roundTripBothTakerUsd': rt_both_taker,
        'roundTripMakerExitUsd': rt_best_maker,
        'closeSpreadMedBp': {'bothTaker': tt_bp, 'longMaker': lm_bp, 'shortMaker': sm_bp},
        'scenarios': scenarios,
    }
