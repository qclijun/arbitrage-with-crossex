"""Read-only local analyzers for two-leg open reviews.

Reads engine observation logs, portfolio concentration, and trade/cost summaries,
and re-exports SQLite market analyzers from market_sources.py.
"""

import json
from bisect import bisect_left, bisect_right
from collections import defaultdict
from pathlib import Path

from market_sources import analyze_book_samples, analyze_funding_history  # noqa: F401

OBS_OPS = {
    'sdk-leverage-read', 'public-book', 'sdk-create', 'sdk-confirm',
    'sdk-order-read', 'sdk-cancel',
}


def parse_obs_deal(obs_dir, pair, orders, matched_trades=None):
    """Locate a deal's salted-hash trace in obs-*.jsonl by window, market and qty."""
    directory = Path(obs_dir)
    if not directory.is_dir():
        return {'status': 'missing', 'reason': 'observation directory missing'}
    created_at = int(pair['createdAt'])
    start_ms = created_at - 5_000
    end_ms = max([int(o.get('resolvedAt') or 0) for o in (orders or [])] + [created_at]) + 30_000
    min_mtime = created_at / 1000.0 - 3600.0
    candidates = sorted(
        (p for p in directory.glob('obs-*.jsonl') if p.stat().st_mtime >= min_mtime),
        key=lambda p: p.stat().st_mtime, reverse=True,
    )[:20]

    by_group = defaultdict(list)
    files_by_group = defaultdict(set)
    for path in candidates:
        try:
            with path.open('r', errors='ignore') as fh:
                for line in fh:
                    if '"utcMs"' not in line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    utc_ms = rec.get('utcMs')
                    if utc_ms is None or not (start_ms <= int(utc_ms) <= end_ms):
                        continue
                    key = (rec.get('run'), rec.get('deal'))
                    by_group[key].append(rec)
                    files_by_group[key].add(path.name)
        except OSError:
            continue

    contract_a = pair['a']['contract']
    target_qty = str(pair['targetQty'])
    order_a = next((o for o in (orders or []) if o.get('leg') == 'A'), None)
    order_a_ts = int(order_a['createdAt']) if order_a and order_a.get('createdAt') else None

    matched_key = None
    for key, recs in by_group.items():
        if any(
            r.get('stage') == 'registered' and r.get('leg') == 'A'
            and r.get('market') == contract_a and str(r.get('quantity')) == target_qty
            and (order_a_ts is None or abs(int(r['utcMs']) - order_a_ts) <= 10_000)
            for r in recs
        ):
            matched_key = key
            break
    if matched_key is None:
        for key, recs in by_group.items():
            starts = [int(r['utcMs']) for r in recs if r.get('stage') == 'tick-start']
            if starts and 0 <= min(starts) - created_at <= 10_000 and any(
                r.get('market') == contract_a for r in recs
            ):
                matched_key = key
                break
    if matched_key is None:
        return {'status': 'missing', 'reason': 'no matching observation deal found in window'}

    recs = sorted(by_group[matched_key], key=lambda r: (int(r.get('utcMs', 0)), int(r.get('seq', 0))))
    evidence = 'UNKNOWN' if any(r.get('evidence') != 'COMPLETE' for r in recs) else 'COMPLETE'
    ticks_map = defaultdict(list)
    for r in recs:
        ticks_map[r.get('tick')].append(r)

    ticks = []
    for tick_id in sorted(ticks_map, key=lambda x: (x is None, x or 0)):
        trecs = ticks_map[tick_id]
        ops = []
        for r in trecs:
            if r.get('stage') == 'receipt' and r.get('operation') in OBS_OPS:
                dur = None
                if r.get('monoMs') is not None and r.get('startedMonoMs') is not None:
                    dur = round(float(r['monoMs']) - float(r['startedMonoMs']), 1)
                op = {'op': r['operation'], 'venue': r.get('venue'), 'durMs': dur, 'outcome': r.get('outcome')}
                if r.get('httpStatus') is not None:
                    op['httpStatus'] = r['httpStatus']
                ops.append(op)
        decs = [r for r in trecs if r.get('stage') == 'decision']
        last_dec = decs[-1] if decs else {}
        prices = [r['price'] for r in trecs if r.get('stage') in ('intent', 'intent-changed') and r.get('price')]
        ticks.append({
            'tick': tick_id,
            'tStartSec': round((int(trecs[0]['utcMs']) - created_at) / 1000.0, 3),
            'tEndSec': round((int(trecs[-1]['utcMs']) - created_at) / 1000.0, 3),
            'price': prices[-1] if prices else None,
            'action': last_dec.get('action'),
            'reasonCode': None if last_dec.get('reasonCode') == 'UNKNOWN' else last_dec.get('reasonCode'),
            'entryQuoteB': last_dec.get('entryQuoteB'),
            'entrySpreadBp': last_dec.get('entrySpreadBp'),
            'restingSpreadBp': last_dec.get('restingSpreadBp'),
            'ops': ops,
        })

    lev_ticks = {r.get('tick') for r in recs if r.get('operation') == 'sdk-leverage-read'}
    conf_a_recs = [r for r in recs if r.get('stage') == 'fill-confirmed' and r.get('leg') == 'A']
    trades = matched_trades or []
    contract_b = (pair.get('b') or {}).get('contract')
    maker_trades = [t for t in trades if t.get('symbol') == contract_a and t.get('createTime') is not None]
    hedge_trades = [t for t in trades if contract_b and t.get('symbol') == contract_b and t.get('createTime') is not None]
    maker_ts = [int(t['createTime']) for t in maker_trades]
    hedge_ts = [int(t['createTime']) for t in hedge_trades]
    maker_last = max(maker_ts) if maker_ts else None
    hedge_last = max(hedge_ts) if hedge_ts else None

    def _sum_qty(trade_list):
        if not trade_list:
            return None
        total = 0.0
        for t in trade_list:
            q = t.get('qty')
            if q is None or q == '':
                return None
            total += float(q)
        return round(total, 8)

    fill_waves = []
    if conf_a_recs:
        conf_a_ms = [int(r['utcMs']) for r in conf_a_recs]
        wave_makers = [[] for _ in conf_a_recs]
        wave_hedges = [[] for _ in conf_a_recs]
        for t in maker_trades:
            idx = min(bisect_left(conf_a_ms, int(t['createTime'])), len(conf_a_recs) - 1)
            wave_makers[idx].append(t)
        for t in hedge_trades:
            idx = max(0, bisect_right(conf_a_ms, int(t['createTime'])) - 1)
            wave_hedges[idx].append(t)
        for i, rec in enumerate(conf_a_recs):
            m_list, h_list = wave_makers[i], wave_hedges[i]
            m_first = min(int(t['createTime']) for t in m_list) if m_list else None
            m_last = max(int(t['createTime']) for t in m_list) if m_list else None
            h_last = max(int(t['createTime']) for t in h_list) if h_list else None
            conf_ms = conf_a_ms[i]
            m_qty = _sum_qty(m_list)
            if m_qty is None and rec.get('quantity') is not None:
                m_qty = float(rec['quantity'])
            fill_waves.append({
                'makerFirstFillMs': m_first,
                'makerLastFillMs': m_last,
                'fillConfirmedMs': conf_ms,
                'hedgeLastFillMs': h_last,
                'makerQty': m_qty,
                'hedgeQty': _sum_qty(h_list),
                'fillDiscoverySec': round((conf_ms - m_first) / 1000.0, 3) if m_first is not None else None,
                'oneLegExposureSec': round((h_last - m_first) / 1000.0, 3) if (h_last is not None and m_first is not None) else None,
            })

    disc_vals = [w['fillDiscoverySec'] for w in fill_waves if w['fillDiscoverySec'] is not None]
    expo_vals = [w['oneLegExposureSec'] for w in fill_waves if w['oneLegExposureSec'] is not None]
    agg_discovery = max(disc_vals) if disc_vals else None
    if expo_vals:
        agg_exposure = max(expo_vals)
    elif hedge_last and maker_last and hedge_last >= maker_last:
        agg_exposure = round((hedge_last - maker_last) / 1000.0, 3)
    else:
        agg_exposure = None

    resting_decs = [r for r in recs if r.get('stage') == 'decision' and r.get('reasonCode') == 'maker-resting' and r.get('restingSpreadBp') is not None]
    cancel_decs = [r for r in recs if r.get('stage') == 'decision' and r.get('action') == 'cancel' and r.get('restingSpreadBp') is not None]

    return {
        'status': 'ok',
        'files': sorted(files_by_group[matched_key]),
        'evidence': evidence,
        'ticks': ticks,
        'timings': {
            'totalSec': round((max(int(r['utcMs']) for r in recs) - created_at) / 1000.0, 3),
            'setupSec': round(max((t['tEndSec'] for t in ticks if t['tick'] in lev_ticks), default=0.0), 3),
            'cancel422Count': sum(
                1 for r in recs if r.get('stage') == 'receipt'
                and r.get('operation') == 'sdk-cancel' and r.get('httpStatus') == 422
            ),
            'entryQuoteCacheHits': sum(
                1 for r in recs if r.get('stage') == 'decision' and r.get('entryQuoteAgeMs') is not None
            ),
            'makerFirstFillMs': min(maker_ts) if maker_ts else None,
            'makerLastFillMs': maker_last,
            'hedgeLastFillMs': hedge_last,
            'fillDiscoverySec': agg_discovery,
            'oneLegExposureSec': agg_exposure,
            'fillWaves': fill_waves,
            'lastPreFillSpreadBp': float(resting_decs[-1]['restingSpreadBp']) if resting_decs else None,
            'cancelTriggerSpreadBp': float(cancel_decs[-1]['restingSpreadBp']) if cancel_decs else None,
        },
    }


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
