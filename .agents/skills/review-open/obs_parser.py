"""Read-only observation log parser for open reviews (sync vs async receipts)."""

import json
from bisect import bisect_left, bisect_right
from collections import defaultdict, namedtuple
from pathlib import Path

OBS_OPS = {
    'sdk-leverage-read', 'public-book', 'sdk-create', 'sdk-confirm',
    'sdk-order-read', 'sdk-cancel',
}
ASYNC_BOOK_OPS = {'public-book', 'bestQuote', 'takerQuote'}
_AsyncWindow = namedtuple('_AsyncWindow', ('tick', 'leg', 'start', 'end'))


def _infer_leg(rec, contract_a, contract_b):
    leg = rec.get('leg')
    if leg in ('A', 'B'):
        return leg
    market = rec.get('market')
    if market == contract_a:
        return 'A'
    if contract_b and market == contract_b:
        return 'B'
    return None


def _is_after_tick_end(rec, tick_end):
    if tick_end is None:
        return False
    if rec.get('seq') is not None and tick_end.get('seq') is not None:
        return int(rec['seq']) > int(tick_end['seq'])
    if rec.get('monoMs') is not None and tick_end.get('monoMs') is not None:
        return float(rec['monoMs']) > float(tick_end['monoMs'])
    return int(rec.get('utcMs', 0)) > int(tick_end.get('utcMs', 0))


def _format_op(rec):
    dur = None
    if rec.get('monoMs') is not None and rec.get('startedMonoMs') is not None:
        dur = round(float(rec['monoMs']) - float(rec['startedMonoMs']), 1)
    op = {'op': rec['operation'], 'venue': rec.get('venue'), 'durMs': dur, 'outcome': rec.get('outcome')}
    if rec.get('httpStatus') is not None:
        op['httpStatus'] = rec['httpStatus']
    return op


def _merge_concurrent_overlaps(async_windows):
    a_wins = [(w.start, w.end) for w in async_windows if w.leg == 'A' and w.start < w.end]
    b_wins = [(w.start, w.end) for w in async_windows if w.leg == 'B' and w.start < w.end]
    overlaps = sorted((max(a0, b0), min(a1, b1)) for a0, a1 in a_wins for b0, b1 in b_wins if max(a0, b0) < min(a1, b1))
    merged = []
    for s, e in overlaps:
        if merged and s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return len(merged)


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


def _iter_window_records(path, start_ms, end_ms):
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
                if utc_ms is not None and start_ms <= int(utc_ms) <= end_ms:
                    yield rec
    except OSError:
        return


def _load_obs_groups(directory, created_at, orders):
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
        for rec in _iter_window_records(path, start_ms, end_ms):
            key = (rec.get('run'), rec.get('deal'))
            by_group[key].append(rec)
            files_by_group[key].add(path.name)
    return by_group, files_by_group


def _match_deal_key(by_group, pair, orders, created_at):
    contract_a = pair['a']['contract']
    target_qty = str(pair['targetQty'])
    order_a = next((o for o in (orders or []) if o.get('leg') == 'A'), None)
    order_a_ts = int(order_a['createdAt']) if order_a and order_a.get('createdAt') else None
    for key, recs in by_group.items():
        if any(
            r.get('stage') == 'registered' and r.get('leg') == 'A'
            and r.get('market') == contract_a and str(r.get('quantity')) == target_qty
            and (order_a_ts is None or abs(int(r['utcMs']) - order_a_ts) <= 10_000)
            for r in recs
        ):
            return key
    for key, recs in by_group.items():
        starts = [int(r['utcMs']) for r in recs if r.get('stage') == 'tick-start']
        if starts and 0 <= min(starts) - created_at <= 10_000 and any(
            r.get('market') == contract_a for r in recs
        ):
            return key
    return None


def _tick_wall_ms(tick_start, tick_end):
    if tick_start is None or tick_end is None:
        return None
    if tick_start.get('monoMs') is not None and tick_end.get('monoMs') is not None:
        return round(float(tick_end['monoMs']) - float(tick_start['monoMs']), 1)
    return round(float(int(tick_end['utcMs']) - int(tick_start['utcMs'])), 1)


def _collect_pending_send_windows(tick_id, trecs, sync_recs, tick_start_t, trace_end_t, contract_a, contract_b, start_of):
    receipt_legs = {
        _infer_leg(r, contract_a, contract_b)
        for r in trecs if r.get('stage') == 'receipt' and r.get('operation') in ASYNC_BOOK_OPS
    }
    pending_sends = {}
    for r in sync_recs:
        if r.get('stage') != 'send-entry' or r.get('operation') not in ASYNC_BOOK_OPS:
            continue
        leg = _infer_leg(r, contract_a, contract_b)
        if leg not in ('A', 'B') or leg in receipt_legs:
            continue
        if leg not in pending_sends or r.get('operation') == 'public-book':
            pending_sends[leg] = r
    return [_AsyncWindow(tick_id, leg, start_of(r, tick_start_t), trace_end_t) for leg, r in pending_sends.items()]


def _parse_ticks_and_async(ticks_map, created_at, contract_a, contract_b, time_of, start_of, trace_end_t):
    ticks = []
    async_windows = []
    for tick_id in sorted(ticks_map, key=lambda x: (x is None, x or 0)):
        trecs = ticks_map[tick_id]
        tick_start = next((r for r in trecs if r.get('stage') == 'tick-start'), None)
        tick_ends = [r for r in trecs if r.get('stage') == 'tick-end']
        tick_end = tick_ends[-1] if tick_ends else None
        sync_recs = [r for r in trecs if not _is_after_tick_end(r, tick_end)]
        late_recs = [r for r in trecs if _is_after_tick_end(r, tick_end)]
        start_rec = tick_start or (sync_recs[0] if sync_recs else trecs[0])
        end_rec = tick_end or (sync_recs[-1] if sync_recs else trecs[-1])
        tick_start_t = time_of(start_rec)

        pb_legs = {
            _infer_leg(r, contract_a, contract_b)
            for r in trecs if r.get('stage') == 'receipt' and r.get('operation') == 'public-book'
        }
        chosen_late = [
            r for r in late_recs
            if r.get('stage') == 'receipt' and (
                r.get('operation') == 'public-book'
                or (r.get('operation') in ('bestQuote', 'takerQuote')
                    and _infer_leg(r, contract_a, contract_b) not in pb_legs)
            )
        ]
        async_ops = []
        for r in chosen_late:
            leg = _infer_leg(r, contract_a, contract_b)
            op = _format_op(r)
            op['leg'] = leg
            op['tReceiptSec'] = round((int(r['utcMs']) - created_at) / 1000.0, 3)
            async_ops.append(op)
            async_windows.append(_AsyncWindow(tick_id, leg, start_of(r, tick_start_t), time_of(r)))

        if tick_end is not None:
            async_windows.extend(_collect_pending_send_windows(
                tick_id, trecs, sync_recs, tick_start_t, trace_end_t, contract_a, contract_b, start_of,
            ))

        decs = [r for r in sync_recs if r.get('stage') == 'decision']
        last_dec = decs[-1] if decs else {}
        prices = [r['price'] for r in sync_recs if r.get('stage') in ('intent', 'intent-changed') and r.get('price')]
        ticks.append({
            'tick': tick_id,
            'tStartSec': round((int(start_rec['utcMs']) - created_at) / 1000.0, 3),
            'tEndSec': round((int(end_rec['utcMs']) - created_at) / 1000.0, 3),
            'wallMs': _tick_wall_ms(tick_start, tick_end),
            'price': prices[-1] if prices else None,
            'action': last_dec.get('action'),
            'reasonCode': None if last_dec.get('reasonCode') == 'UNKNOWN' else last_dec.get('reasonCode'),
            'entryQuoteB': last_dec.get('entryQuoteB'),
            'entrySpreadBp': last_dec.get('entrySpreadBp'),
            'restingSpreadBp': last_dec.get('restingSpreadBp'),
            'ops': [_format_op(r) for r in sync_recs if r.get('stage') == 'receipt' and r.get('operation') in OBS_OPS],
            'asyncOps': async_ops,
        })
    return ticks, async_windows


def _count_interleaved_polls(ticks_map, async_windows, contract_a, contract_b, time_of):
    interleaved = 0
    for tick_id, trecs in ticks_map.items():
        if tick_id is None:
            continue
        has_order_read = any(r.get('stage') == 'receipt' and r.get('operation') == 'order-read' for r in trecs)
        polls = [
            r for r in trecs if r.get('stage') == 'receipt' and (
                (r.get('operation') == 'order-read' and _infer_leg(r, contract_a, contract_b) == 'A')
                if has_order_read
                else (r.get('operation') == 'sdk-order-read' and _infer_leg(r, contract_a, contract_b) != 'B')
            )
        ]
        for r in polls:
            poll_t = time_of(r)
            if any(w.tick is not None and w.tick < tick_id and w.start <= poll_t <= w.end for w in async_windows):
                interleaved += 1
    return interleaved


def _build_fill_waves(conf_a_recs, maker_trades, hedge_trades):
    if not conf_a_recs:
        return []
    conf_a_ms = [int(r['utcMs']) for r in conf_a_recs]
    wave_makers = [[] for _ in conf_a_recs]
    wave_hedges = [[] for _ in conf_a_recs]
    for t in maker_trades:
        idx = min(bisect_left(conf_a_ms, int(t['createTime'])), len(conf_a_recs) - 1)
        wave_makers[idx].append(t)
    for t in hedge_trades:
        idx = max(0, bisect_right(conf_a_ms, int(t['createTime'])) - 1)
        wave_hedges[idx].append(t)
    fill_waves = []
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
    return fill_waves


def parse_obs_deal(obs_dir, pair, orders, matched_trades=None):
    """Locate a deal's salted-hash trace in obs-*.jsonl by window, market and qty."""
    directory = Path(obs_dir)
    if not directory.is_dir():
        return {'status': 'missing', 'reason': 'observation directory missing'}
    created_at = int(pair['createdAt'])
    by_group, files_by_group = _load_obs_groups(directory, created_at, orders)
    matched_key = _match_deal_key(by_group, pair, orders, created_at)
    if matched_key is None:
        return {'status': 'missing', 'reason': 'no matching observation deal found in window'}

    contract_a = pair['a']['contract']
    contract_b = (pair.get('b') or {}).get('contract')
    recs = sorted(by_group[matched_key], key=lambda r: (int(r.get('utcMs', 0)), int(r.get('seq', 0))))
    evidence = 'UNKNOWN' if any(r.get('evidence') != 'COMPLETE' for r in recs) else 'COMPLETE'
    ticks_map = defaultdict(list)
    for r in recs:
        ticks_map[r.get('tick')].append(r)

    use_mono = bool(recs) and all(r.get('monoMs') is not None for r in recs)
    time_of = (lambda r: float(r['monoMs'])) if use_mono else (lambda r: float(int(r['utcMs'])))
    start_of = (lambda r, fb: float(r['startedMonoMs']) if (use_mono and r.get('startedMonoMs') is not None) else fb)
    trace_end_t = max(time_of(r) for r in recs) if recs else 0.0

    ticks, async_windows = _parse_ticks_and_async(
        ticks_map, created_at, contract_a, contract_b, time_of, start_of, trace_end_t,
    )
    interleaved_polls = _count_interleaved_polls(ticks_map, async_windows, contract_a, contract_b, time_of)

    trades = matched_trades or []
    maker_trades = [t for t in trades if t.get('symbol') == contract_a and t.get('createTime') is not None]
    hedge_trades = [t for t in trades if contract_b and t.get('symbol') == contract_b and t.get('createTime') is not None]
    maker_ts = [int(t['createTime']) for t in maker_trades]
    hedge_ts = [int(t['createTime']) for t in hedge_trades]
    maker_last = max(maker_ts) if maker_ts else None
    hedge_last = max(hedge_ts) if hedge_ts else None
    fill_waves = _build_fill_waves(
        [r for r in recs if r.get('stage') == 'fill-confirmed' and r.get('leg') == 'A'],
        maker_trades, hedge_trades,
    )

    disc_vals = [w['fillDiscoverySec'] for w in fill_waves if w['fillDiscoverySec'] is not None]
    expo_vals = [w['oneLegExposureSec'] for w in fill_waves if w['oneLegExposureSec'] is not None]
    agg_exposure = max(expo_vals) if expo_vals else (
        round((hedge_last - maker_last) / 1000.0, 3) if (hedge_last and maker_last and hedge_last >= maker_last) else None
    )
    resting_decs = [r for r in recs if r.get('stage') == 'decision' and r.get('reasonCode') == 'maker-resting' and r.get('restingSpreadBp') is not None]
    cancel_decs = [r for r in recs if r.get('stage') == 'decision' and r.get('action') == 'cancel' and r.get('restingSpreadBp') is not None]
    all_async_ops = [op for t in ticks for op in t['asyncOps']]
    wall_vals = [t['wallMs'] for t in ticks if t['wallMs'] is not None]
    async_durs = [op['durMs'] for op in all_async_ops if op['durMs'] is not None]

    return {
        'status': 'ok',
        'files': sorted(files_by_group[matched_key]),
        'evidence': evidence,
        'ticks': ticks,
        'timings': {
            'totalSec': round((max(int(r['utcMs']) for r in recs) - created_at) / 1000.0, 3),
            'setupSec': round(max((t['tEndSec'] for t in ticks if t['tick'] in {r.get('tick') for r in recs if r.get('operation') == 'sdk-leverage-read'}), default=0.0), 3),
            'cancel422Count': sum(1 for r in recs if r.get('stage') == 'receipt' and r.get('operation') == 'sdk-cancel' and r.get('httpStatus') == 422),
            'entryQuoteCacheHits': sum(1 for r in recs if r.get('stage') == 'decision' and r.get('entryQuoteAgeMs') is not None),
            'makerFirstFillMs': min(maker_ts) if maker_ts else None,
            'makerLastFillMs': maker_last,
            'hedgeLastFillMs': hedge_last,
            'fillDiscoverySec': max(disc_vals) if disc_vals else None,
            'oneLegExposureSec': agg_exposure,
            'fillWaves': fill_waves,
            'lastPreFillSpreadBp': float(resting_decs[-1]['restingSpreadBp']) if resting_decs else None,
            'cancelTriggerSpreadBp': float(cancel_decs[-1]['restingSpreadBp']) if cancel_decs else None,
            'makerBookPendingCount': sum(1 for r in recs if r.get('stage') == 'decision' and r.get('reasonCode') == 'maker-book-pending'),
            'hedgeBookPendingCount': sum(1 for r in recs if r.get('stage') == 'decision' and r.get('reasonCode') == 'hedge-book-pending'),
            'asyncBookReceiptCount': len(all_async_ops),
            'asyncMakerBookReceiptCount': sum(1 for op in all_async_ops if op.get('leg') == 'A'),
            'asyncHedgeBookReceiptCount': sum(1 for op in all_async_ops if op.get('leg') == 'B'),
            'concurrentBookWindows': _merge_concurrent_overlaps(async_windows),
            'interleavedMakerOrderPolls': interleaved_polls,
            'maxSyncTickWallMs': max(wall_vals) if wall_vals else None,
            'maxAsyncBookDurMs': max(async_durs) if async_durs else None,
        },
    }
