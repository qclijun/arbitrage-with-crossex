#!/usr/bin/env python3
"""One-shot, read-only CLI screener for Funding Spreads arbitrage opportunities."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.parse

SKILL_DIR = Path(__file__).resolve().parent
SKILLS_ROOT = SKILL_DIR.parent
for _p in (str(SKILL_DIR), str(SKILLS_ROOT / 'review-two-leg-carry'), str(SKILLS_ROOT / 'review-open')):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from funding_sources import FUNDING_DB, Gap, ROOT, api  # noqa: E402
from market_sources import PRIMARY_QUOTE  # noqa: E402
from screen_report import format_report, format_summary  # noqa: E402
from screen_cash import HORIZONS, dec  # noqa: E402
from screen_snapshot import evaluate, model_inputs, replay, save_snapshot  # noqa: E402
from screen_tiers import fetch_tiers  # noqa: E402
from screen_economics import venue_stress  # noqa: E402
from screen_sources import (  # noqa: E402
    analyze_book_liquidity,
    analyze_funding_stability,
    build_fee_lookup,
    compute_execution_times,
    find_rotation_sources,
    pair_key,
    pick_maker_role,
    summarize_account_context,
)

BOOK_DB = ROOT / 'data/book-samples.sqlite'
RISK_SCRIPT = ROOT / 'scripts/risk_report.py'
TAIPEI_TZ = timezone(timedelta(hours=8))
SAMPLED_BOOK_VENUES = frozenset(('OKX', 'HYPERLIQUID', 'BINANCE', 'BYBIT', 'GATE', 'KRAKEN', 'LIGHTER', 'DERIBIT'))


def _pos_int(v):
    if v is None:
        return None
    val = int(v)
    return val if val > 0 else None


def _quote_of(leg):
    if leg.get('quote'):
        return str(leg['quote']).upper()
    sym = str(leg.get('symbol') or '')
    parts = sym.split('_')
    if len(parts) >= 4:
        return parts[3].upper()
    return PRIMARY_QUOTE.get(str(leg.get('venue') or '').upper(), 'USDT')


def _win_apr(win):
    if not win or win.get('netAnnualized') is None:
        return None
    return float(dec(win['netAnnualized']) * 100)


def _row_to_base(row):
    wins = {w['days']: w for w in row.get('windows') or []}
    rec = row.get('recent') or {}
    cur = row.get('current') or {}
    s_leg, l_leg = row['short'], row['long']
    return {
        'id': row['id'],
        'coin': str(row['underlying']).upper(),
        'shortVenue': str(s_leg['venue']).upper(),
        'shortContractId': s_leg['contractId'],
        'shortSymbol': s_leg.get('symbol'),
        'shortQuote': _quote_of(s_leg),
        'longVenue': str(l_leg['venue']).upper(),
        'longContractId': l_leg['contractId'],
        'longSymbol': l_leg.get('symbol'),
        'longQuote': _quote_of(l_leg),
        'apr90d': _win_apr(wins.get(90)),
        'apr30d': _win_apr(wins.get(30)),
        'apr7d': _win_apr(wins.get(7)),
        'apr24h': _win_apr(rec),
        'aprNow': _win_apr(cur),
        'currentReversed': bool(cur.get('reversed')),
        'executionBlockers': list(row.get('executionBlockers') or []),
        'rateEstimate': bool(row.get('rateEstimate')),
    }


def _check_board_health(b30, gaps):
    hist = b30.get('history') or {}
    if hist.get('state') != 'ready':
        gaps.append(f"history state={hist.get('state')}")
    if hist.get('restored'):
        gaps.append('history restored (pending re-verification)')
    if hist.get('cutoffBehind'):
        gaps.append('history cutoff behind current UTC hour')
    for f in b30.get('feeds') or []:
        if not f.get('ok') or f.get('stale'):
            gaps.append(f"feed {f.get('venue')}: {f.get('error') or 'stale'}")


RISK_TIMEOUT_SEC = 40


def _risk_summary_from_report(rj):
    if not isinstance(rj, dict) or not isinstance(rj.get('checks'), list) or not rj['checks']:
        raise ValueError('risk report missing checks')
    # Recompute counts from the checks themselves (as sanitize does); never
    # trust the payload's own counts field.
    counts = {s: 0 for s in ('CRITICAL', 'WARNING', 'UNKNOWN', 'OK', 'PAUSED')}
    for chk in rj['checks']:
        if isinstance(chk, dict) and chk.get('status') in counts:
            counts[chk['status']] += 1
    status = rj.get('status')
    if status is None:
        # The terminal endpoint carries complete/errors, no status;
        # derive it exactly as scripts/risk_report.sanitize does.
        status = next((s for s in ('CRITICAL', 'WARNING', 'UNKNOWN') if counts.get(s)), 'OK')
        if status == 'OK' and (rj.get('complete') is False or rj.get('errors')):
            status = 'UNKNOWN'

    flat = {}
    non_ok = []
    for chk in rj.get('checks') or []:
        if chk.get('status') not in ('OK', 'ok'):
            non_ok.append({'id': chk.get('id'), 'status': chk.get('status'), 'label': chk.get('label')})
        for mk, mv in (chk.get('metrics') or {}).items():
            if isinstance(mv, dict):
                flat[mk] = mv.get('value')

    im_cov = flat.get('gate.im_coverage')
    eq = flat.get('gate.equity_usd')
    cur_im = (eq / im_cov) if (eq and im_cov) else None
    summary = {
        'status': status,
        'counts': counts,
        'imCoverage': round(im_cov, 3) if im_cov is not None else None,
        'mmHealthRatio': round(flat['gate.mm_health_ratio'], 3) if flat.get('gate.mm_health_ratio') is not None else None,
        'liquidationDistancePct': round(flat['gate.liquidation_distance_pct'] * 100, 4) if flat.get('gate.liquidation_distance_pct') is not None else None,
        'equityUsd': round(eq, 2) if eq is not None else None,
        'bufferToWarn115Usd': round(eq - 1.15 * cur_im, 2) if (eq and cur_im) else None,
        'nonOkChecks': non_ok,
    }
    unk = int((summary['counts'] or {}).get('UNKNOWN') or 0)
    if unk > 0:
        return summary, f'risk_report has {unk} UNKNOWN checks'
    if status == 'UNKNOWN':
        return summary, 'risk_report status UNKNOWN (incomplete)'
    return summary, None


def _default_risk_reader():
    # Prefer the terminal's cached composition endpoint (no fresh=1): its
    # sub-reads serve cached values, vs scripts/risk_report.py which forces
    # fresh reads through risk_monitor and took ~30s. Fall back to the
    # subprocess (also 40s) only when the endpoint itself fails.
    try:
        return _risk_summary_from_report(api('/api/risk/report', timeout=RISK_TIMEOUT_SEC))
    except (Gap, OSError, ValueError):
        pass
    try:
        proc = subprocess.run(
            [sys.executable, str(RISK_SCRIPT), '--json'],
            capture_output=True, text=True, timeout=RISK_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f'risk_report failed: {exc}'
    if proc.returncode not in (0, 2) or not proc.stdout.strip():
        return None, f'risk_report exit={proc.returncode}'
    try:
        return _risk_summary_from_report(json.loads(proc.stdout))
    except ValueError as exc:
        return None, f'risk_report invalid json: {exc}'


def _build_candidate_union(b30_rows, b7_rows, b90_rows, coins_filter):
    def keep(r):
        return not coins_filter or str(r.get('underlying', '')).upper() in coins_filter

    f30 = [r for r in b30_rows if keep(r)]
    f7 = [r for r in b7_rows if keep(r)]
    f90 = [r for r in b90_rows if keep(r)]

    picks = {}
    for r in f30[:30] + f7[:20] + f90[:10]:
        picks[r['id']] = r
    per_coin = {}
    for r in f30:
        u = str(r['underlying']).upper()
        if per_coin.get(u, 0) < 5:
            picks[r['id']] = r
            per_coin[u] = per_coin.get(u, 0) + 1

    r30 = {r['id']: r.get('rank') for r in b30_rows}
    r7 = {r['id']: r.get('rank') for r in b7_rows}
    r90 = {r['id']: r.get('rank') for r in b90_rows}
    return picks, r30, r7, r90


def collect_screen(
    coins=None, notional=2000.0, top=10, with_risk=True,
    api_fn=None, risk_fn=None,
    funding_db=FUNDING_DB, book_db=BOOK_DB, horizon=30, snapshot_out=None, tier_reader=None,
):
    """Collect read-only market, account, book, and risk data and classify spreads."""
    notional = dec(notional)
    if not notional.is_finite() or notional <= 0 or horizon not in HORIZONS:
        raise ValueError('Expected positive finite notional and horizon of 7, 14 or 30 days')
    if api_fn is not None and tier_reader is None:
        tier_reader = lambda names: []  # injected terminal must never imply live public IO
    api_fn = api_fn or api
    risk_fn = risk_fn or _default_risk_reader
    coins_filter = {c.upper() for c in (coins or []) if c}
    b30 = api_fn('/api/funding/opportunities?days=30&positive=1&limit=200')
    b7 = api_fn('/api/funding/opportunities?days=7&positive=1&limit=200')
    b90 = api_fn('/api/funding/opportunities?days=90&positive=1&limit=200')

    gaps = []
    _check_board_health(b30, gaps)

    b30_rows = b30.get('rows') or []
    b7_rows = b7.get('rows') or []
    b90_rows = b90.get('rows') or []

    board_by_key = {}
    for r in b90_rows + b7_rows + b30_rows:
        base = _row_to_base(r)
        board_by_key[pair_key(base)] = base

    picks, rank30, rank7, rank90 = _build_candidate_union(b30_rows, b7_rows, b90_rows, coins_filter)

    def safe_api(path, label):
        try:
            return api_fn(path)
        except (Gap, OSError, ValueError) as exc:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
            gaps.append(f'{label}: {exc}')
            return None

    fees_data = safe_api('/api/fees', 'fees')
    interest_data = safe_api('/api/account/interest', 'account/interest')
    positions_data = safe_api('/api/positions', 'positions')
    slices_data = safe_api('/api/slices', 'slices')
    orders_data = safe_api('/api/orders/history', 'orders/history')

    risk_summary = None
    if with_risk:
        risk_summary, risk_gap = risk_fn()
        if risk_gap:
            gaps.append(risk_gap)

    fee_lookup = build_fee_lookup(fees_data)
    exec_times = compute_execution_times(orders_data)

    acct_ctx = summarize_account_context(interest_data, positions_data, risk_summary, slices_data)
    if interest_data is not None and not acct_ctx['interestRatesAvailable']:
        gaps.append(f"account/interest rates: {acct_ctx['interestRatesError']}")
    for hp in acct_ctx['heldPairs']:
        key = pair_key(hp)
        if key in board_by_key:
            continue
        cid = hp.get('candidateId')
        resp = safe_api(
            '/api/funding/opportunities?days=30&limit=1&selected=' + urllib.parse.quote(cid),
            f"selected:{hp['coin']}:{hp['shortVenue']}/{hp['longVenue']}",
        ) if cid else None
        sel = (resp or {}).get('selected') or next((r for r in (resp or {}).get('rows') or [] if r.get('id') == cid), None)
        if sel and pair_key(_row_to_base(sel)) == key:
            board_by_key[key] = _row_to_base(sel)
        elif not cid or resp is not None:
            gaps.append(f"rotation-unpriced:{hp['coin']}:{hp['shortVenue']}/{hp['longVenue']}")

    rotations = find_rotation_sources(acct_ctx['heldPairs'], board_by_key, positions_data, acct_ctx)
    bases = {pid: _row_to_base(row) for pid, row in picks.items()}
    for source in rotations:
        row = board_by_key[pair_key(source)]
        bases.setdefault(row['id'], row)

    symbols = sorted({
        sym for r in bases.values() for sym in (r['shortSymbol'], r['longSymbol']) if sym
    })
    # Symbol rules only (leverage/lots): live order books are intentionally
    # not fetched; all basis pricing uses sampled-book 24h medians.
    symbol_rules = {}

    def fetch_sym_data(sym):
        return sym, safe_api(f'/api/symbols/{sym}', f'symbols:{sym}')

    if symbols:
        with ThreadPoolExecutor(max_workers=6) as pool:
            for sym, ru in pool.map(fetch_sym_data, symbols):
                if ru:
                    symbol_rules[sym] = ru

    tiers = fetch_tiers(symbols, tier_reader)
    tiers_read_at = int(time.time() * 1000)
    for symbol in symbols:
        if symbol in tiers:
            symbol_rules.setdefault(symbol, {})['riskTiers'] = tiers[symbol]
        else:
            gaps.append(f'risk-limits:{symbol}: unavailable')

    eval_ms = int(b30.get('evaluatedAt') or time.time() * 1000)
    cutoff_ms = (b30.get('history') or {}).get('cutoff')

    stab_specs, cand_bases = [], []
    for pid, base in bases.items():
        base['rank30d'] = rank30.get(pid)
        base['rank7d'] = rank7.get(pid)
        base['rank90d'] = rank90.get(pid)
        base['role'] = pick_maker_role(
            base['shortVenue'], base['longVenue'], base['shortSymbol'], base['longSymbol'],
            fee_lookup, exec_times,
        )
        s_rule = symbol_rules.get(base['shortSymbol']) or {}
        l_rule = symbol_rules.get(base['longSymbol']) or {}
        s_lev, l_lev = _pos_int(s_rule.get('leverageMax')), _pos_int(l_rule.get('leverageMax'))
        base['shortMaxLeverage'] = s_lev
        base['longMaxLeverage'] = l_lev
        base['pairMaxLeverage'] = min(s_lev, l_lev) if s_lev and l_lev else None
        if pid in picks:
            cand_bases.append(base)
        stab_specs.append((pid, base['shortVenue'], base['shortContractId'], base['longVenue'], base['longContractId']))

    held_rows = {pair_key(h): board_by_key.get(pair_key(h)) for h in acct_ctx['heldPairs']}
    for row in held_rows.values():
        if row and row['id'] not in bases:
            stab_specs.append((row['id'], row['shortVenue'], row['shortContractId'],
                               row['longVenue'], row['longContractId']))
    stab_map = analyze_funding_stability(funding_db, stab_specs, cutoff_ms)
    if stab_specs and all(v.get('status') == 'missing' and 'not found' in v.get('reason', '') for v in stab_map.values()):
        gaps.append('funding-history.sqlite not found')
    elif cand_bases:
        miss_stab = sum(stab_map[b['id']].get('status') == 'missing' for b in cand_bases)
        if miss_stab:
            gaps.append(f'funding-history missing for {miss_stab} candidate(s)')

    book_specs = [
        (b['id'], b['coin'], b['shortVenue'], b['shortQuote'], b['shortSymbol'],
         b['longVenue'], b['longQuote'], b['longSymbol'], b['role']['makerSide'])
        for b in bases.values()
    ]
    book_map = analyze_book_liquidity(book_db, book_specs, eval_ms, notional_usd=float(notional))
    if book_specs and all(v.get('bookStatus') == 'missing' and 'not found' in v.get('reason', '') for v in book_map.values()):
        gaps.append('book-samples.sqlite not found')
    elif book_specs:
        miss_book = sum(
            1 for b in cand_bases
            if b['shortVenue'] in SAMPLED_BOOK_VENUES and b['longVenue'] in SAMPLED_BOOK_VENUES
            and book_map[b['id']].get('bookStatus') != 'ok'
        )
        if miss_book:
            gaps.append(f'book-samples incomplete for {miss_book} sampled candidate(s)')

    for b in bases.values():
        b['stability'] = stab_map.get(b['id'])
        b['book'] = book_map.get(b['id'])

    dt_utc = datetime.fromtimestamp(eval_ms / 1000.0, tz=timezone.utc)
    dt_tpe = dt_utc.astimezone(TAIPEI_TZ)
    report = {
        'asOfUtc': dt_utc.strftime('%Y-%m-%d %H:%M:%S UTC'),
        'asOfTaipei': dt_tpe.strftime('%Y-%m-%d %H:%M:%S 台北'),
        'evaluatedAtMs': eval_ms,
        'riskLimitsReadAtMs': tiers_read_at,
        'notionalUsd': notional,
        'top': top,
        'boardMeta': {
            'snapshotId': (b30.get('history') or {}).get('snapshotId'),
            'matched30d': b30.get('matched'),
            'ranked30d': b30.get('rankedCount'),
            'candidateCount': b30.get('candidateCount'),
            'evaluatedCount': len(cand_bases),
            'admissionOpen': bool((b30.get('admission') or {}).get('open')),
        },
        'account': acct_ctx,
        'executionTimes': exec_times,
        'rotationSources': rotations,
        'venueStress': venue_stress(acct_ctx['heldPairs'], held_rows, stab_map, cutoff_ms),
        'gaps': gaps,
    }
    inputs = model_inputs(report, bases, picks, positions_data, symbol_rules, horizon)
    result = evaluate(inputs)
    if snapshot_out is not None:
        save_snapshot(snapshot_out, inputs)
    return result


def main(argv=None):
    ap = argparse.ArgumentParser(description='Read-only screener for Funding Spreads opportunities.')
    ap.add_argument('--coin', action='append', help='Filter by underlying coin (repeatable)')
    ap.add_argument('--notional', type=dec, help='Reference USD size per leg (default 2000)')
    ap.add_argument('--top', type=int, help='Max recommended rows to print (default 10)')
    ap.add_argument('--horizon', type=int, choices=HORIZONS, help='Days for efficiency and rotation ranking')
    output = ap.add_mutually_exclusive_group()
    output.add_argument('--summary', action='store_true', help='Bounded overview with up to three entries per list')
    output.add_argument('--json', action='store_true', help='Emit JSON report')
    ap.add_argument('--no-risk', action='store_true', help='Skip scripts/risk_report.py')
    snapshots = ap.add_mutually_exclusive_group()
    snapshots.add_argument('--snapshot-out', type=Path, help='Save private model inputs to a new local file')
    snapshots.add_argument('--snapshot-in', type=Path, help='Replay frozen model inputs without API or database access')
    args = ap.parse_args(argv)

    try:
        if args.snapshot_in is not None:
            if args.coin or args.notional is not None or args.no_risk:
                raise ValueError('replay fixes coins, batch size and risk at capture time')
            report = replay(args.snapshot_in, args.horizon, args.top)
        else:
            report = collect_screen(
                coins=args.coin, notional=2000 if args.notional is None else args.notional,
                top=10 if args.top is None else args.top, with_risk=not args.no_risk,
                horizon=args.horizon or 30, snapshot_out=args.snapshot_out,
            )
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(format_summary(report) if args.summary else format_report(report))
    return 2 if report['gaps'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
