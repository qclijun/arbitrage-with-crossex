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
from screen_sources import (  # noqa: E402
    analyze_book_liquidity,
    analyze_funding_stability,
    build_fee_lookup,
    compute_execution_times,
    find_rotation_sources,
    pick_maker_role,
    score_and_classify,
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
    return round(float(win['netAnnualized']) * 100.0, 2)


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


def _default_risk_reader():
    try:
        proc = subprocess.run(
            [sys.executable, str(RISK_SCRIPT), '--json'],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f'risk_report failed: {exc}'
    if proc.returncode not in (0, 2) or not proc.stdout.strip():
        return None, f'risk_report exit={proc.returncode}'
    try:
        rj = json.loads(proc.stdout)
    except ValueError as exc:
        return None, f'risk_report invalid json: {exc}'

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
        'status': rj.get('status'),
        'counts': rj.get('counts') or {},
        'imCoverage': round(im_cov, 3) if im_cov is not None else None,
        'mmHealthRatio': round(flat['gate.mm_health_ratio'], 3) if flat.get('gate.mm_health_ratio') is not None else None,
        'equityUsd': round(eq, 2) if eq is not None else None,
        'bufferToWarn120Usd': round(eq - 1.20 * cur_im, 2) if (eq and cur_im) else None,
        'nonOkChecks': non_ok,
    }
    unk = int((summary['counts'] or {}).get('UNKNOWN') or 0)
    return summary, (f'risk_report has {unk} UNKNOWN checks' if unk > 0 else None)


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
    funding_db=FUNDING_DB, book_db=BOOK_DB,
):
    """Collect read-only market, account, book, and risk data and classify spreads."""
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
        board_by_key[(base['coin'], base['shortVenue'], base['shortQuote'], base['longVenue'], base['longQuote'])] = base

    picks, rank30, rank7, rank90 = _build_candidate_union(b30_rows, b7_rows, b90_rows, coins_filter)

    def safe_api(path, label):
        try:
            return api_fn(path)
        except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
            gaps.append(f'{label}: {exc}')
            return None

    fees_data = safe_api('/api/fees', 'fees')
    interest_data = safe_api('/api/account/interest', 'account/interest')
    if interest_data is not None and (interest_data.get('buckets') is None or interest_data.get('ratesError')):
        gaps.append(f"account/interest rates: {interest_data.get('ratesError') or 'buckets null'}")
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

    symbols = sorted({
        sym for r in picks.values()
        for sym in (r['short'].get('symbol'), r['long'].get('symbol')) if sym
    })
    live_books, symbol_rules = {}, {}

    def fetch_sym_data(sym):
        bk = safe_api(f'/api/books/{sym}', f'books:{sym}')
        ru = safe_api(f'/api/symbols/{sym}', f'symbols:{sym}')
        return sym, bk, ru

    if symbols:
        with ThreadPoolExecutor(max_workers=6) as pool:
            for sym, bk, ru in pool.map(fetch_sym_data, symbols):
                if bk:
                    live_books[sym] = bk
                if ru:
                    symbol_rules[sym] = ru

    eval_ms = int(b30.get('evaluatedAt') or time.time() * 1000)
    cutoff_ms = (b30.get('history') or {}).get('cutoff')

    stab_specs, cand_bases = [], []
    for pid, row in picks.items():
        base = _row_to_base(row)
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
        base['pairMaxLeverage'] = min(x for x in (s_lev, l_lev) if x is not None) if (s_lev is not None or l_lev is not None) else None
        cand_bases.append(base)
        stab_specs.append((pid, base['shortVenue'], base['shortContractId'], base['longVenue'], base['longContractId']))

    stab_map = analyze_funding_stability(funding_db, stab_specs, cutoff_ms)
    if stab_specs and all(v.get('status') == 'missing' and 'not found' in v.get('reason', '') for v in stab_map.values()):
        gaps.append('funding-history.sqlite not found')
    elif stab_specs:
        miss_stab = sum(1 for v in stab_map.values() if v.get('status') == 'missing')
        if miss_stab:
            gaps.append(f'funding-history missing for {miss_stab} candidate(s)')

    book_specs = [
        (b['id'], b['coin'], b['shortVenue'], b['shortQuote'], b['shortSymbol'],
         b['longVenue'], b['longQuote'], b['longSymbol'], b['role']['makerSide'])
        for b in cand_bases
    ]
    book_map = analyze_book_liquidity(book_db, book_specs, eval_ms, live_books, notional_usd=notional)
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

    for b in cand_bases:
        b['stability'] = stab_map.get(b['id'])
        b['book'] = book_map.get(b['id'])

    acct_ctx = summarize_account_context(interest_data, positions_data, risk_summary, slices_data)
    for hp in acct_ctx['heldPairs']:
        key = (hp['coin'], hp['shortVenue'], hp['shortQuote'], hp['longVenue'], hp['longQuote'])
        if key in board_by_key:
            continue
        cid = hp.get('candidateId')
        if cid:
            resp = safe_api(
                '/api/funding/opportunities?days=30&limit=1&selected=' + urllib.parse.quote(cid),
                f"selected:{hp['coin']}:{hp['shortVenue']}/{hp['longVenue']}",
            )
            sel = (resp or {}).get('selected')
            if sel:
                board_by_key[key] = _row_to_base(sel)
            elif resp is not None:
                gaps.append(f"rotation-unpriced:{hp['coin']}:{hp['shortVenue']}/{hp['longVenue']}")
        else:
            gaps.append(f"rotation-unpriced:{hp['coin']}:{hp['shortVenue']}/{hp['longVenue']}")

    classified = score_and_classify(cand_bases, acct_ctx, notional_usd=notional)
    rotations = find_rotation_sources(acct_ctx['heldPairs'], board_by_key)

    dt_utc = datetime.fromtimestamp(eval_ms / 1000.0, tz=timezone.utc)
    dt_tpe = dt_utc.astimezone(TAIPEI_TZ)
    return {
        'asOfUtc': dt_utc.strftime('%Y-%m-%d %H:%M:%S UTC'),
        'asOfTaipei': dt_tpe.strftime('%Y-%m-%d %H:%M:%S 台北'),
        'evaluatedAtMs': eval_ms,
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
        'recommended': classified['recommended'],
        'watchOrRotate': classified['watch_or_rotate'],
        'avoidTraps': classified['avoid_traps'],
        'gaps': gaps,
    }


def _fmt_pct(v, w=6):
    return f'{v:+{w}.2f}%' if v is not None else f"{'N/A':>{w + 1}}"


def _fmt_bp(v, w=5):
    return f'{v:+{w}.1f}' if v is not None else f"{'N/A':>{w}}"


def _fmt_row_table(rows, limit, include_disq=False):
    lines = []
    hdr = (
        f"{'PAIR':32} | {'rk30/7':>6} | {'90d':>7} {'30d':>7} {'7d':>7} {'24h':>7} {'now':>7} "
        f"| {'+d/30':>5} {'minD':>6} | {'MKR(ms)':>10} {'RTmk/tt':>10} | {'Lv/24h(bp)':>11} {'Dep5($)':>7} "
        f"| {'PB30/7':>8} {'Lv':>3} | TAGS"
    )
    lines.append(hdr)
    for r in rows[:limit]:
        pair = f"{r['coin']:4} {r['shortVenue'][:5]}({r['shortQuote'][:4]})->{r['longVenue'][:5]}({r['longQuote'][:4]})"
        rk = f"{r.get('rank30d') or '-'}/{r.get('rank7d') or '-'}"
        st = r.get('stability') or {}
        pos_s = f"{st['posDays30']}/{st['totalDays30']}" if st.get('totalDays30') else '-/-'
        min_d = f"{st['minDaily30']:+5.1f}%" if st.get('minDaily30') is not None else '  N/A'
        role, c, bk = r['role'], r['costs'], r.get('book') or {}
        mkr = f"{role['makerSide'][0].upper()}:{role['makerVenue'][:4]}({int(role['hedgeLatencyMs']) if role['hedgeLatencyMs'] is not None else '-'})"
        mk_s = f"{c['effectiveMakerExitBp']:.1f}" if c.get('effectiveMakerExitBp') is not None else 'N/A'
        tt_s = f"{c['effectiveBothTakerBp']:.1f}" if c.get('effectiveBothTakerBp') is not None else 'N/A'
        rt_s = f'{mk_s}/{tt_s}'
        sp_s = f"{_fmt_bp(bk.get('liveEntrySpreadBp'))}/{_fmt_bp(bk.get('entrySpread24hMedBp'))}"
        dep = f"{bk['minTop5DepthUsd24h']/1000:5.1f}k" if bk.get('minTop5DepthUsd24h') is not None else '   N/A'
        pb = f"{c['paybackMakerExit30d'] or '-'}/{c['paybackMakerExit7d'] or '-'}"
        lev = str(r.get('pairMaxLeverage') or '-')
        tags = (r['disqualifiers'] if include_disq else []) + r['warnings'] + r['advantages']
        lines.append(
            f"{pair:32} | {rk:>6} | {_fmt_pct(r.get('apr90d'))} {_fmt_pct(r.get('apr30d'))} {_fmt_pct(r.get('apr7d'))} "
            f"{_fmt_pct(r.get('apr24h'))} {_fmt_pct(r.get('aprNow'))} | {pos_s:>5} {min_d:>6} | {mkr:>10} {rt_s:>10} "
            f"| {sp_s:>11} {dep:>7} | {pb:>8} {lev:>3} | {','.join(tags)}"
        )
    return lines


def format_report(data):
    """Render concise human-readable screening summary."""
    bm, ac = data['boardMeta'], data['account']
    lines = [
        f"as-of {data['asOfTaipei']} ({data['asOfUtc']}) | ref=${data['notionalUsd']:.0f} | "
        f"evaluated={bm['evaluatedCount']}/{bm['ranked30d']} | admission={'OPEN' if bm['admissionOpen'] else 'OFF'}",
    ]
    rk = ac.get('risk') or {}
    rk_s = f"risk={rk['status']}({rk.get('counts')})" if rk else 'risk=SKIPPED'
    lines.append(
        f"Account: eq=${ac['marginBalance']} im=${ac['initialMargin']} avail=${ac['availableMargin']} "
        f"IMcov={ac['imCoverage']}x (buf1.20=${ac['bufferToWarn120Usd']}) MM={ac['mmHealthRatio']}x | {rk_s}"
    )
    if ac.get('interestRatesAvailable') is False:
        lines.append(f"Borrow: UNKNOWN ({ac.get('interestRatesError')})")
    elif (ac.get('usdtLiabilityUsd') or 0.0) > 0 or ac['highBorrowThinBuckets']:
        hb = ', '.join(f"{b['venue']}/{b['coin']} eq=${b['equity']}@{b['rateAprPct']}%" for b in ac['highBorrowThinBuckets'])
        lines.append(
            f"Borrow: USDT liab=${ac['usdtLiabilityUsd']}@{ac['usdtBorrowAprPct']}% (${ac['usdtDailyInterestUsd']}/d)"
            + (f" | HighBorrowThin: {hb}" if hb else '')
        )
    conc = ac['concentration']
    c_top = ', '.join(f"{c['coin']}:{c['notionalPct']:.0f}%(IM{c['imPct']:.0f}%)" for c in conc['byCoin'][:4])
    v_top = ', '.join(f"{v['venue']}:S{v['shortPct']:.0f}%/IM{v['imPct']:.0f}%" for v in conc['byVenue'][:4])
    lines.append(f"Concentration (1-side=${conc['totalSingleSideNotional']:.0f}): coins=[{c_top}] | venues=[{v_top}]")

    if data['executionTimes']:
        lat = ', '.join(f"{ex}:{d['medianMs']:.0f}ms(n={d['samples']})" for ex, d in data['executionTimes'].items())
        lines.append(f"TakerLatency(IOC): {lat}")

    if data['rotationSources']:
        rot = '; '.join(
            f"{r['coin']} {r['shortVenue']}/{r['longVenue']}(${r['notionalUsd']:.0f}: now={r['aprNow']}%, 30d={r['apr30d']}%)"
            for r in data['rotationSources']
        )
        lines.append(f"RotationSources (release IM): {rot}")

    lines.append(f"\n--- Recommended ({len(data['recommended'])}) ---")
    lines.extend(_fmt_row_table(data['recommended'], data['top']))
    if data['watchOrRotate']:
        lines.append(f"\n--- Watch / Rotate ({len(data['watchOrRotate'])}) ---")
        lines.extend(_fmt_row_table(data['watchOrRotate'], 6))
    if data['avoidTraps']:
        lines.append(f"\n--- Avoid / Traps ({len(data['avoidTraps'])}) ---")
        lines.extend(_fmt_row_table(data['avoidTraps'], 8, include_disq=True))
    if data['gaps']:
        lines.append(f"\nGAPS: {'; '.join(data['gaps'])}")
    return '\n'.join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Read-only screener for Funding Spreads opportunities.')
    ap.add_argument('--coin', action='append', help='Filter by underlying coin (repeatable)')
    ap.add_argument('--notional', type=float, default=2000.0, help='Reference USD size per leg (default 2000)')
    ap.add_argument('--top', type=int, default=10, help='Max recommended rows to print (default 10)')
    ap.add_argument('--json', action='store_true', help='Emit JSON report')
    ap.add_argument('--no-risk', action='store_true', help='Skip scripts/risk_report.py')
    args = ap.parse_args(argv)

    try:
        report = collect_screen(coins=args.coin, notional=args.notional, top=args.top, with_risk=not args.no_risk)
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(format_report(report))
    return 2 if report['gaps'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
