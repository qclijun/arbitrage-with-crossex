"""Read-only SQLite market analyzers (funding history and book samples) for spread screening."""

from collections import defaultdict
from contextlib import closing
import json
from pathlib import Path
import sqlite3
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

from funding_sources import DAY_MS  # noqa: E402
from market_sources import (  # noqa: E402
    PRIMARY_QUOTE,
    _infer_row_intervals,
    _load_leg_rows,
    _pair_metrics,
    _pct,
    _sample_rows,
    _vwap,
)


def _daily_series_30d(s_rows, l_rows, sv, lv, cutoff_ms):
    """Build full-day 30d spread APR series and 4-week trend averages."""
    start_30 = cutoff_ms - 30 * DAY_MS
    s_ih = _infer_row_intervals(s_rows, sv)
    l_ih = _infer_row_intervals(l_rows, lv)
    ds, dl, hs, hl = defaultdict(float), defaultdict(float), defaultdict(float), defaultdict(float)
    for (ts, rate, *_), ih in zip(s_rows, s_ih):
        if start_30 < ts <= cutoff_ms:
            idx = int((ts - start_30 - 1) // DAY_MS)
            ds[idx] += rate
            hs[idx] += ih
    for (ts, rate, *_), ih in zip(l_rows, l_ih):
        if start_30 < ts <= cutoff_ms:
            idx = int((ts - start_30 - 1) // DAY_MS)
            dl[idx] += rate
            hl[idx] += ih

    valid_by_idx = {}
    for idx in range(30):
        if hs[idx] >= 24.0 - 1e-6 and hl[idx] >= 24.0 - 1e-6:
            valid_by_idx[idx] = (ds[idx] - dl[idx]) * 36500.0

    vals30 = [valid_by_idx[i] for i in sorted(valid_by_idx)]
    vals7 = [valid_by_idx[i] for i in range(23, 30) if i in valid_by_idx]

    def avg_slice(lo, hi):
        xs = [valid_by_idx[i] for i in range(lo, hi) if i in valid_by_idx]
        return round(statistics.mean(xs), 2) if xs else None

    sorted30 = sorted(vals30)
    return {
        'posDays30': sum(1 for v in vals30 if v > 0.0),
        'totalDays30': len(vals30),
        'posDays7': sum(1 for v in vals7 if v > 0.0),
        'totalDays7': len(vals7),
        'medianDaily30': round(statistics.median(vals30), 2) if vals30 else None,
        'minDaily30': round(min(vals30), 2) if vals30 else None,
        'p10Daily30': round(_pct(sorted30, 0.1), 2) if sorted30 else None,
        'weekly4': [avg_slice(0, 8), avg_slice(8, 15), avg_slice(15, 23), avg_slice(23, 30)],
    }


def settlement_boundary(cutoff):
    interval = DAY_MS // 3  # 00:00, 08:00 and 16:00 UTC
    return cutoff // interval * interval if cutoff else None


def _daily_rate(rows, venue, cutoff):
    """Seven consecutive days ending at a common UTC settlement boundary."""
    if not rows or cutoff is None:
        return None
    window = [(ts, rate, hours) for (ts, rate, *_), hours in zip(rows, _infer_row_intervals(rows, venue))
              if cutoff - 7 * DAY_MS < ts <= cutoff]
    previous = cutoff - 7 * DAY_MS
    for ts, _, hours in window:
        if ts - previous != hours * 3600000:
            return None
        previous = ts
    return sum(rate for _, rate, _ in window) / 7 if previous == cutoff else None


def analyze_funding_stability(db_path, pair_specs, cutoff_ms):
    """Batch-read funding-history.sqlite once and compute 90d/30d stability per pair."""
    path = Path(db_path)
    if not path.exists():
        return {pid: {'status': 'missing', 'reason': 'funding-history.sqlite not found'} for pid, *_ in pair_specs}

    out = {}
    leg_cache = {}
    common = settlement_boundary(cutoff_ms)
    with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True)) as con:
        cur = con.cursor()
        by_vc = {(v, c): (int(lid), int(cut)) for lid, v, c, cut in cur.execute('SELECT id, venue, contract_id, cutoff FROM legs')}

        for pid, sv, scid, lv, lcid in pair_specs:
            sv_u, lv_u = sv.upper(), lv.upper()
            if (sv_u, scid) not in by_vc or (lv_u, lcid) not in by_vc:
                out[pid] = {'status': 'missing', 'reason': f'missing leg in sqlite ({sv_u}:{scid} / {lv_u}:{lcid})'}
                continue
            s_id, s_cut = by_vc[(sv_u, scid)]
            l_id, l_cut = by_vc[(lv_u, lcid)]
            eff_cut = min(x for x in (cutoff_ms, s_cut, l_cut) if x is not None)

            if (s_id, eff_cut) not in leg_cache:
                leg_cache[(s_id, eff_cut)] = _load_leg_rows(cur, s_id, eff_cut, days=90)
            if (l_id, eff_cut) not in leg_cache:
                leg_cache[(l_id, eff_cut)] = _load_leg_rows(cur, l_id, eff_cut, days=90)
            s_rows = leg_cache[(s_id, eff_cut)]
            l_rows = leg_cache[(l_id, eff_cut)]

            metrics = _pair_metrics(s_rows, l_rows, sv_u, lv_u, eff_cut)
            if not metrics:
                out[pid] = {'status': 'missing', 'reason': 'no settled history rows'}
                continue
            stab90 = metrics['stability90d']
            d30 = _daily_series_30d(s_rows, l_rows, sv_u, lv_u, eff_cut)
            out[pid] = {
                'status': 'ok',
                'cutoffMs': eff_cut,
                'stressCutoffMs': common,
                'shortDailyRate7d': _daily_rate(s_rows, sv_u, common),
                'longDailyRate7d': _daily_rate(l_rows, lv_u, common),
                'posDays90': stab90['positiveDays'],
                'totalDays90': stab90['totalDays'],
                'medianDaily90': round(stab90['medianDailyApr'], 2) if stab90['medianDailyApr'] is not None else None,
                'p10Daily90': round(stab90['p10DailyApr'], 2) if stab90['p10DailyApr'] is not None else None,
                'minDaily90': round(stab90['minDailyApr'], 2) if stab90['minDailyApr'] is not None else None,
                'maxNegStreak90': stab90['maxNegStreak'],
                **d30,
            }
    return out


def _decode_book(raw):
    bs, as_ = raw.split('|')
    return json.loads(bs), json.loads(as_)


def _contract_book_stats(rows_24h, live_quote):
    depths, ba_vals = [], []
    for m in sorted(rows_24h):
        sb, sa = _decode_book(rows_24h[m])
        if not sb or not sa:
            continue
        b0, a0 = float(sb[0][0]), float(sa[0][0])
        mid = (b0 + a0) / 2.0
        ba_vals.append((a0 - b0) / mid * 1e4)
        db = sum(float(p) * float(q) for p, q in sb)
        da = sum(float(p) * float(q) for p, q in sa)
        depths.append(min(db, da))
    live_ba = None
    if live_quote and live_quote.get('bestBid') and live_quote.get('bestAsk'):
        bb, ba = float(live_quote['bestBid']), float(live_quote['bestAsk'])
        if (bb + ba) > 0:
            live_ba = (ba - bb) / ((bb + ba) / 2.0) * 1e4
    elif ba_vals:
        live_ba = ba_vals[-1]
    return {
        'liveBidAskBp': round(live_ba, 2) if live_ba is not None else None,
        'medTop5DepthUsd24h': round(statistics.median(depths), 2) if depths else None,
    }


def _pair_book_window(s_map, l_map, maker_side, notional_usd):
    open_vals, walk_slips, mid_basis, close_tt, close_mk = [], [], [], [], []
    matched = 0
    for m in sorted(set(s_map) & set(l_map)):
        sb, sa = _decode_book(s_map[m])
        lb, la = _decode_book(l_map[m])
        if not (sb and sa and lb and la):
            continue
        matched += 1
        sb0, sa0 = float(sb[0][0]), float(sa[0][0])
        lb0, la0 = float(lb[0][0]), float(la[0][0])
        s_mid, l_mid = (sb0 + sa0) / 2.0, (lb0 + la0) / 2.0
        mid = (s_mid + l_mid) / 2.0
        if mid <= 0:
            continue
        mid_basis.append((s_mid - l_mid) / l_mid * 1e4)
        qty = notional_usd / mid

        l_sell, s_buy = _vwap(lb, qty), _vwap(sa, qty)
        if l_sell and s_buy:
            close_tt.append((l_sell - s_buy) / s_buy * 1e4)

        if maker_side == 'short':
            l_buy = _vwap(la, qty)
            if l_buy:
                open_vals.append((sa0 - l_buy) / l_buy * 1e4)
                walk_slips.append(max(0.0, (l_buy - la0) / la0 * 1e4))
            if l_sell:
                close_mk.append((l_sell - sb0) / sb0 * 1e4)
        else:
            s_sell = _vwap(sb, qty)
            if s_sell:
                open_vals.append((s_sell - lb0) / s_sell * 1e4)
                walk_slips.append(max(0.0, (sb0 - s_sell) / sb0 * 1e4))
            if s_buy:
                close_mk.append((la0 - s_buy) / s_buy * 1e4)

    return matched, open_vals, walk_slips, mid_basis, close_tt, close_mk


def analyze_book_liquidity(db_path, pair_specs, now_ms, live_books, notional_usd=2000.0):
    """Compute live/24h/7d entry spreads, depth, and close basis per pair."""
    path = Path(db_path)
    if not path.exists():
        return {pid: {'bookStatus': 'missing', 'reason': 'book-samples.sqlite not found'} for pid, *_ in pair_specs}

    now_min = int(now_ms) // 60_000
    min_24h = now_min - 1440
    min_7d = now_min - 7 * 1440
    samples_cache, c_stats = {}, {}

    with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True)) as con:
        cur = con.cursor()
        for pid, base, sv, sq, s_sym, lv, lq, l_sym, _ in pair_specs:
            for v, q, sym in ((sv, sq, s_sym), (lv, lq, l_sym)):
                vu = v.upper()
                qu = (q or PRIMARY_QUOTE.get(vu, 'USDT')).upper()
                key = (vu, base.upper(), qu)
                if key not in samples_cache:
                    rows = _sample_rows(cur, vu, qu, base.upper(), min_7d, now_min)
                    samples_cache[key] = (
                        {m: raw for m, raw in rows.items() if m >= min_24h},
                        {m: raw for m, raw in rows.items() if m % 10 == 0},
                    )
                if (key, sym) not in c_stats:
                    c_stats[(key, sym)] = _contract_book_stats(samples_cache[key][0], (live_books or {}).get(sym))

    out = {}
    for pid, base, sv, sq, s_sym, lv, lq, l_sym, maker_side in pair_specs:
        su, lu = sv.upper(), lv.upper()
        squ = (sq or PRIMARY_QUOTE.get(su, 'USDT')).upper()
        lqu = (lq or PRIMARY_QUOTE.get(lu, 'USDT')).upper()
        s_key, l_key = (su, base.upper(), squ), (lu, base.upper(), lqu)
        s_24, s_7 = samples_cache[s_key]
        l_24, l_7 = samples_cache[l_key]
        sc, lc = c_stats[(s_key, s_sym)], c_stats[(l_key, l_sym)]

        m24, open24, slips24, _, _, _ = _pair_book_window(s_24, l_24, maker_side, notional_usd)
        _, open7, _, basis7, close_tt7, close_mk7 = _pair_book_window(s_7, l_7, maker_side, notional_usd)

        live_s, live_l = (live_books or {}).get(s_sym), (live_books or {}).get(l_sym)
        live_entry = live_close = None
        if live_s and live_l and live_s.get('bestAsk') and live_l.get('bestAsk') and live_s.get('bestBid') and live_l.get('bestBid'):
            live_close = (float(live_l['bestBid']) / float(live_s['bestAsk']) - 1) * 1e4
            if maker_side == 'short':
                sp, lp = float(live_s['bestAsk']), float(live_l['bestAsk'])
                live_entry = (sp - lp) / lp * 1e4
            else:
                sp, lp = float(live_s['bestBid']), float(live_l['bestBid'])
                live_entry = (sp - lp) / sp * 1e4

        s24_sorted = sorted(open24)
        can_walk_ratio = (len(open24) / m24) if m24 else 0.0
        med24 = round(statistics.median(s24_sorted), 2) if len(s24_sorted) >= 10 else None
        p10_24 = round(_pct(s24_sorted, 0.1), 2) if len(s24_sorted) >= 10 else None
        p90_24 = round(_pct(s24_sorted, 0.9), 2) if len(s24_sorted) >= 10 else None
        med7 = round(statistics.median(open7), 2) if len(open7) >= 10 else None
        walk_slip = round(statistics.median(slips24), 2) if (slips24 and can_walk_ratio >= 0.5) else None
        depths = [d for d in (sc['medTop5DepthUsd24h'], lc['medTop5DepthUsd24h']) if d is not None]
        out[pid] = {
            'bookStatus': 'ok' if m24 >= 10 else 'insufficient',
            'liveCloseBothTakerBp': round(live_close, 2) if live_close is not None else None,
            'liveEntrySpreadBp': round(live_entry, 2) if live_entry is not None else None,
            'entrySpread24hMedBp': med24,
            'entrySpread24hP10Bp': p10_24,
            'entrySpread24hP90Bp': p90_24,
            'entrySpread24hMinutes': m24,
            'canWalkRatio24h': round(can_walk_ratio, 3),
            'entrySpread7dMedBp': med7,
            'midBasis7dMedBp': round(statistics.median(basis7), 2) if basis7 else None,
            'basisEdgeVs24hBp': round(live_entry - med24, 2) if (live_entry is not None and med24 is not None) else None,
            'hedgeWalkSlipBp': walk_slip,
            'closeBothTaker7dMedBp': round(statistics.median(close_tt7), 2) if close_tt7 else None,
            'closeMakerExit7dMedBp': round(statistics.median(close_mk7), 2) if close_mk7 else None,
            'shortBidAskBp': sc['liveBidAskBp'],
            'longBidAskBp': lc['liveBidAskBp'],
            'shortMedTop5DepthUsd24h': sc['medTop5DepthUsd24h'],
            'longMedTop5DepthUsd24h': lc['medTop5DepthUsd24h'],
            'minTop5DepthUsd24h': min(depths) if len(depths) == 2 else None,
        }
    return out
