"""Read-only SQLite market analyzers (funding history and book samples) for open reviews."""

import json
import sqlite3
import statistics
import sys
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CARRY_DIR = str(ROOT / '.agents/skills/review-two-leg-carry')
if CARRY_DIR not in sys.path:
    sys.path.insert(0, CARRY_DIR)

from funding_sources import DAY_MS, EIGHT_HOUR_VENUES, HOUR_MS, local_contract_id  # noqa: E402

VALID_INTERVAL_HOURS = (1, 2, 3, 4, 6, 8, 12, 24)
REGIME_CONFIRMATIONS = 3


def _pct(sorted_vals, q):
    if not sorted_vals:
        return None
    return sorted_vals[min(len(sorted_vals) - 1, int(len(sorted_vals) * q))]


def _vwap(levels, qty):
    rem, cost = float(qty), 0.0
    if rem <= 0:
        return None
    for lvl in levels:
        p, q = float(lvl[0]), float(lvl[1])
        take = min(rem, q)
        cost += take * p
        rem -= take
        if rem <= 1e-12:
            return cost / float(qty)
    return None


def _load_leg_rows(cur, leg_id, cutoff_ms, days=90):
    return [
        (int(ts), float(rate), float(ih) if ih is not None and float(ih) > 0 else None)
        for ts, rate, ih in cur.execute(
            "SELECT settled_at, rate, interval_hours FROM records "
            "WHERE leg_id=? AND kind='regular' AND status='settled' AND restored=0 AND variant=0 "
            "AND settled_at <= ? AND settled_at > ? ORDER BY settled_at",
            (leg_id, cutoff_ms, cutoff_ms - days * DAY_MS),
        )
    ]


def _infer_row_intervals(rows, venue=''):
    """Infer per-row settlement interval (hours), honoring explicit interval_hours first."""
    if not rows:
        return []
    n = len(rows)
    explicit = [row[2] if len(row) > 2 and row[2] is not None and row[2] > 0 else None for row in rows]
    regimes = []
    i = 0
    while i + 1 < n:
        dt_h = round((rows[i + 1][0] - rows[i][0]) / HOUR_MS, 4)
        end = i + 1
        while end + 1 < n and abs((rows[end + 1][0] - rows[end][0]) / HOUR_MS - dt_h) < 1e-3:
            end += 1
        if dt_h in VALID_INTERVAL_HOURS and end - i >= REGIME_CONFIRMATIONS and (not regimes or regimes[-1][1] != dt_h):
            regimes.append((i, float(dt_h)))
        i = end

    if not regimes:
        valid = [
            round((rows[j + 1][0] - rows[j][0]) / HOUR_MS, 4)
            for j in range(n - 1)
            if round((rows[j + 1][0] - rows[j][0]) / HOUR_MS, 4) in VALID_INTERVAL_HOURS
        ]
        fallback = float(Counter(valid).most_common(1)[0][0]) if valid else (8.0 if venue.upper() in EIGHT_HOUR_VENUES else 1.0)
        return [eh if eh is not None else fallback for eh in explicit]

    out = []
    r_idx = 0
    for idx in range(n):
        while r_idx + 1 < len(regimes) and regimes[r_idx + 1][0] < idx:
            r_idx += 1
        eh = explicit[idx]
        out.append(eh if eh is not None else regimes[r_idx][1])
    return out


def _pair_metrics(short_rows, long_rows, short_venue, long_venue, cutoff_ms):
    if not short_rows or not long_rows:
        return None
    min_ts = max(short_rows[0][0], long_rows[0][0])
    s_intervals = _infer_row_intervals(short_rows, short_venue)
    l_intervals = _infer_row_intervals(long_rows, long_venue)

    def win(days):
        step = max(max(s_intervals), max(l_intervals)) * HOUR_MS
        if min_ts > cutoff_ms - days * DAY_MS + step:
            return None
        cut = cutoff_ms - days * DAY_MS
        s = sum(row[1] for row in short_rows if row[0] > cut)
        l = sum(row[1] for row in long_rows if row[0] > cut)
        return (s - l) * (365.0 / days) * 100.0

    ds, dl, hs, hl = defaultdict(float), defaultdict(float), defaultdict(float), defaultdict(float)
    for (ts, r, *_), ih in zip(short_rows, s_intervals):
        day = datetime.fromtimestamp((ts - 1) / 1000.0, timezone.utc).strftime('%Y-%m-%d')
        ds[day] += r
        hs[day] += ih
    for (ts, r, *_), ih in zip(long_rows, l_intervals):
        day = datetime.fromtimestamp((ts - 1) / 1000.0, timezone.utc).strftime('%Y-%m-%d')
        dl[day] += r
        hl[day] += ih
    full_days = sorted(d for d in set(ds) & set(dl) if hs[d] >= 24.0 - 1e-6 and hl[d] >= 24.0 - 1e-6)
    daily_vals = [(d, (ds[d] - dl[d]) * 36500.0, ds[d] * 36500.0, dl[d] * 36500.0) for d in full_days]
    spread_vals = [x[1] for x in daily_vals]
    cur_neg = max_neg = 0
    for v in spread_vals:
        cur_neg = cur_neg + 1 if v < 0 else 0
        max_neg = max(max_neg, cur_neg)
    sorted_sp = sorted(spread_vals)
    windows = {f'{d}d': win(d) for d in (1, 3, 7, 14, 30, 60, 90)}
    return {
        'windows': windows,
        'stability90d': {
            'medianDailyApr': statistics.median(spread_vals) if spread_vals else None,
            'p10DailyApr': _pct(sorted_sp, 0.1),
            'minDailyApr': min(spread_vals) if spread_vals else None,
            'positiveDays': sum(1 for v in spread_vals if v > 0),
            'totalDays': len(spread_vals),
            'maxNegStreak': max_neg,
        },
        'recentDaily': [
            {'day': d, 'spreadApr': round(sp, 2), 'shortApr': round(sa, 2), 'longApr': round(la, 2)}
            for d, sp, sa, la in daily_vals[-14:]
        ],
    }


def _leg_regime(rows, cutoff_ms, venue=''):
    intervals = _infer_row_intervals(rows, venue)
    aprs = [round(row[1] * (8760.0 / ih) * 100.0, 2) for row, ih in zip(rows, intervals)]
    cadence_hours = sorted({int(x) if float(x).is_integer() else x for x in intervals})
    out = {'median90dApr': round(statistics.median(aprs), 2) if aprs else None,
           'topModes': Counter(aprs).most_common(3),
           'cadenceHours': cadence_hours}
    for d in (30, 7):
        cut = cutoff_ms - d * DAY_MS
        sub = [row[1] for row in rows if row[0] > cut]
        out[f'{d}d'] = {
            'total': len(sub),
            'zero': sum(1 for r in sub if abs(r) < 1e-12),
            'neg': sum(1 for r in sub if r < -1e-12),
            'pos': sum(1 for r in sub if r > 1e-12),
        }
    return out


def analyze_funding_history(db_path, short_venue, short_cid, long_venue, long_cid, cutoff_ms, coin):
    """Analyze 1d-90d spreads, daily stability, hourly rate regimes and peer comparisons."""
    path = Path(db_path)
    if not path.exists():
        return {'status': 'missing', 'reason': 'funding-history.sqlite not found'}
    sv, lv = short_venue.upper(), long_venue.upper()
    with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True)) as con:
        cur = con.cursor()
        legs = cur.execute('SELECT id, venue, contract_id, cutoff FROM legs').fetchall()
        by_vc = {(v, c): (int(lid), int(cut)) for lid, v, c, cut in legs}
        if (sv, short_cid) not in by_vc or (lv, long_cid) not in by_vc:
            return {'status': 'missing', 'reason': f'missing leg in sqlite ({sv}:{short_cid} / {lv}:{long_cid})'}
        s_id, s_cut = by_vc[(sv, short_cid)]
        l_id, l_cut = by_vc[(lv, long_cid)]
        eff_cutoff = min([x for x in (cutoff_ms, s_cut, l_cut) if x is not None])
        s_rows = _load_leg_rows(cur, s_id, eff_cutoff)
        l_rows = _load_leg_rows(cur, l_id, eff_cutoff)
        metrics = _pair_metrics(s_rows, l_rows, sv, lv, eff_cutoff)
        if not metrics:
            return {'status': 'missing', 'reason': 'no settled history rows'}

        def leg_win(rows, d):
            return sum(row[1] for row in rows if row[0] > eff_cutoff - d * DAY_MS) * (365.0 / d) * 100.0

        peers = []
        for venue in ('DERIBIT', 'BYBIT', 'HYPERLIQUID', 'BINANCE', 'OKX', 'GATE', 'KRAKEN'):
            if venue in (lv, sv):
                continue
            pcid = local_contract_id(venue, coin)
            if not pcid or (venue, pcid) not in by_vc:
                continue
            plid, pcut = by_vc[(venue, pcid)]
            cut = min(eff_cutoff, pcut)
            pm = _pair_metrics(_load_leg_rows(cur, s_id, cut), _load_leg_rows(cur, plid, cut), sv, venue, cut)
            if pm:
                peers.append({'pair': f'{coin.upper()} S:{sv} L:{venue}', **pm['windows'], **pm['stability90d']})
        for other_coin in ('ETH', 'BTC'):
            if other_coin == coin.upper():
                continue
            sc, lc = local_contract_id(sv, other_coin), local_contract_id(lv, other_coin)
            if sc and lc and (sv, sc) in by_vc and (lv, lc) in by_vc:
                lid1, c1 = by_vc[(sv, sc)]
                lid2, c2 = by_vc[(lv, lc)]
                cut = min(eff_cutoff, c1, c2)
                pm = _pair_metrics(_load_leg_rows(cur, lid1, cut), _load_leg_rows(cur, lid2, cut), sv, lv, cut)
                if pm:
                    peers.append({'pair': f'{other_coin} S:{sv} L:{lv}', **pm['windows'], **pm['stability90d']})

    return {
        'status': 'ok',
        'cutoffMs': eff_cutoff,
        'windows': metrics['windows'],
        'shortLegWindows': {f'{d}d': leg_win(s_rows, d) for d in (1, 7, 30, 90)},
        'longLegWindows': {f'{d}d': leg_win(l_rows, d) for d in (1, 7, 30, 90)},
        'stability90d': metrics['stability90d'],
        'hourlyRegime': {'short': _leg_regime(s_rows, eff_cutoff, sv), 'long': _leg_regime(l_rows, eff_cutoff, lv)},
        'recentDaily': metrics['recentDaily'],
        'comparisons': peers,
    }


# Mirrors src/core/funding/primary-quote.ts: the quote a leg's contract is assumed at when none is named.
PRIMARY_QUOTE = {'BINANCE': 'USDT', 'ASTER': 'USDT', 'OKX': 'USDT', 'BYBIT': 'USDT', 'GATE': 'USDT',
                 'HYPERLIQUID': 'USDC', 'LIGHTER': 'USDC', 'KRAKEN': 'USD', 'DERIBIT': 'USDC'}


def _sample_rows(cur, venue, quote, base, start, end):
    """One contract's minutes; files from before the quote column hold only each venue's primary quote."""
    cols = {r[1] for r in cur.execute('PRAGMA table_info(samples)')}
    quote = (quote or PRIMARY_QUOTE.get(venue, 'USDT')).upper()
    if 'quote' in cols:
        return dict(cur.execute(
            'SELECT minute, bids || "|" || asks FROM samples WHERE venue=? AND base=? AND quote=? AND minute BETWEEN ? AND ?',
            (venue, base, quote, start, end)))
    if quote != PRIMARY_QUOTE.get(venue, 'USDT'):
        return {}
    return dict(cur.execute(
        'SELECT minute, bids || "|" || asks FROM samples WHERE venue=? AND base=? AND minute BETWEEN ? AND ?',
        (venue, base, start, end)))


def analyze_book_samples(db_path, short_venue, long_venue, coin, qty, t0_ms, lookback_days=7,
                         short_quote=None, long_quote=None):
    """Compute around-open book touch, 7d open/close spread quantiles, and cross-venue mid basis."""
    path = Path(db_path)
    if not path.exists():
        return {'status': 'missing', 'reason': 'book-samples.sqlite not found'}
    sv, lv, base = short_venue.upper(), long_venue.upper(), coin.upper()
    t0_min = int(t0_ms) // 60_000
    min_start = t0_min - lookback_days * 1440
    with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True)) as con:
        cur = con.cursor()
        s_rows = _sample_rows(cur, sv, short_quote, base, min_start, t0_min + 2)
        l_rows = _sample_rows(cur, lv, long_quote, base, min_start, t0_min + 2)
    common = sorted(m for m in (set(s_rows) & set(l_rows)) if m <= t0_min)
    if not common:
        return {'status': 'missing', 'reason': 'no matched book samples'}

    s_ba, l_ba, s_top_u, l_top_u = [], [], [], []
    open_lm, open_sm, basis_mid, close_tt, close_lm, close_sm = [], [], [], [], [], []
    around = []
    for m in sorted(set(s_rows) & set(l_rows)):
        sb_s, sa_s = s_rows[m].split('|')
        lb_s, la_s = l_rows[m].split('|')
        sb, sa, lb, la = json.loads(sb_s), json.loads(sa_s), json.loads(lb_s), json.loads(la_s)
        if not (sb and sa and lb and la):
            continue
        sb0, sa0 = float(sb[0][0]), float(sa[0][0])
        lb0, la0 = float(lb[0][0]), float(la[0][0])
        s_sell, l_buy = _vwap(sb, qty), _vwap(la, qty)
        l_sell, s_buy = _vwap(lb, qty), _vwap(sa, qty)
        if t0_min - 2 <= m <= t0_min + 2:
            around.append({
                'minuteUtc': datetime.fromtimestamp(m * 60, timezone.utc).strftime('%H:%M'),
                'shortBid': sb0, 'shortAsk': sa0, 'longBid': lb0, 'longAsk': la0,
                'longMakerOpenBp': (s_sell - lb0) / lb0 * 1e4 if s_sell else None,
                'shortMakerOpenBp': (sa0 - l_buy) / l_buy * 1e4 if l_buy else None,
            })
        if m > t0_min:
            continue
        s_ba.append((sa0 - sb0) / sb0 * 1e4)
        l_ba.append((la0 - lb0) / lb0 * 1e4)
        s_top_u.append(sa0 * float(sa[0][1]))
        l_top_u.append(lb0 * float(lb[0][1]))
        s_mid, l_mid = (sb0 + sa0) / 2.0, (lb0 + la0) / 2.0
        basis_mid.append((s_mid - l_mid) / l_mid * 1e4)
        if s_sell:
            open_lm.append((s_sell - lb0) / lb0 * 1e4)
        if l_buy:
            open_sm.append((sa0 - l_buy) / l_buy * 1e4)
        if l_sell and s_buy:
            close_tt.append((l_sell - s_buy) / s_buy * 1e4)
            close_lm.append((la0 - s_buy) / s_buy * 1e4)
            close_sm.append((l_sell - sb0) / sb0 * 1e4)

    def qstats(vals):
        s = sorted(vals)
        return {'med': statistics.median(s) if s else None, 'p25': _pct(s, 0.25), 'p75': _pct(s, 0.75)}

    s_ba_s, l_ba_s, bm_s = sorted(s_ba), sorted(l_ba), sorted(basis_mid)
    return {
        'status': 'ok',
        'matchedMinutes': len(common),
        'aroundOpen': around,
        'shortBidAskBp': {'med': statistics.median(s_ba_s) if s_ba_s else None, 'p90': _pct(s_ba_s, 0.9),
                          'topAskUsdMed': statistics.median(s_top_u) if s_top_u else None},
        'longBidAskBp': {'med': statistics.median(l_ba_s) if l_ba_s else None, 'p90': _pct(l_ba_s, 0.9),
                         'topBidUsdMed': statistics.median(l_top_u) if l_top_u else None},
        'openSpreadBp': {'longMaker': qstats(open_lm), 'shortMaker': qstats(open_sm)},
        'midBasisBp': {'med': statistics.median(bm_s) if bm_s else None, 'p10': _pct(bm_s, 0.1), 'p90': _pct(bm_s, 0.9)},
        'closeSpreadBp': {'bothTaker': qstats(close_tt), 'longMaker': qstats(close_lm), 'shortMaker': qstats(close_sm)},
    }
