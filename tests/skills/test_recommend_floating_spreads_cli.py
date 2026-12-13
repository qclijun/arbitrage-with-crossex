"""Offline CLI, route-contract mock, and regression tests for recommend-floating-spreads."""

import contextlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
REC_DIR = str(ROOT / '.agents/skills/recommend-floating-spreads')
if REC_DIR not in sys.path:
    sys.path.insert(0, REC_DIR)

import screen  # noqa: E402

HOUR_MS = 3_600_000
DAY_MS = 86_400_000
SECRET_USER_ID = '99887766'


def _diag(cutoff):
    return {'coveredThrough': cutoff, 'gaps': 0, 'retriedGaps': 0, 'conflicts': 0, 'reviewedAt': cutoff}


def _win(days, net_ann, cutoff):
    return {
        'observed': None, 'days': days, 'eligible': True, 'coverage': 'complete',
        'netTotal': net_ann, 'netAnnualized': net_ann, 'reasons': [],
        'start': cutoff - days * DAY_MS, 'cutoff': cutoff, 'legs': None,
    }


def _opp_row(cid, coin, sv, scid, ssym, lv, lcid, lsym, a90, a30, a7, a24, anow, cutoff, rank=1):
    return {
        'id': cid, 'underlying': coin, 'rank': rank,
        'short': {'venue': sv, 'contractId': scid, 'symbol': ssym, 'diagnostics': _diag(cutoff)},
        'long': {'venue': lv, 'contractId': lcid, 'symbol': lsym, 'diagnostics': _diag(cutoff)},
        'windows': [_win(90, a90, cutoff), _win(30, a30, cutoff), _win(7, a7, cutoff)],
        'recent': _win(1, a24, cutoff),
        'current': {'short': {'rate': anow, 'intervalHours': 1, 'at': cutoff}, 'long': {'rate': '0', 'intervalHours': 8, 'at': cutoff}, 'netAnnualized': anow, 'reversed': float(anow) <= 0.0},
        'executionBlockers': [],
    }


def _make_board(cutoff, eval_ms, rows, *, feeds_ok=True, admission_open=True, selected=None, include_selected_key=False):
    out = {
        'snapshotId': 'fh-1', 'days': 30, 'compareDays': 7, 'offset': 0, 'limit': 200,
        'evaluatedAt': eval_ms, 'matched': len(rows), 'rankedCount': len(rows), 'candidateCount': len(rows),
        'rankingId': 'rk-1', 'rankingChanged': False,
        'options': {'underlyings': ['BTC'], 'venues': ['LIGHTER', 'BINANCE']},
        'admission': {'open': admission_open, 'reason': 'open' if admission_open else 'closed'},
        'history': {'state': 'ready', 'snapshotId': 'fh-1', 'cutoff': cutoff, 'cutoffBehind': False, 'restored': None},
        'recordDiagnostics': {'legs': 2, 'gaps': 0, 'retriedGaps': 0, 'conflictingSettlements': 0},
        'contracts': {'state': 'ready', 'at': eval_ms, 'lastAttempt': {'at': eval_ms, 'ok': True}, 'count': 2, 'rejected': [], 'unpaired': []},
        'feeds': [{'venue': 'LIGHTER', 'ok': feeds_ok, 'stale': False, 'error': None if feeds_ok else 'timeout'}],
        'rows': rows,
    }
    if include_selected_key or selected is not None:
        out['selected'] = selected
    return out


def _seed_dbs(tmp, cutoff, now_ms, extra_legs=(), skip_book_venues=()):
    fh = Path(tmp) / 'fh.sqlite'
    con = sqlite3.connect(fh)
    con.executescript("""
        CREATE TABLE legs (id INTEGER PRIMARY KEY, venue TEXT, contract_id TEXT, cutoff INTEGER,
          body TEXT, head TEXT, review TEXT, background TEXT, UNIQUE (venue, contract_id));
        CREATE TABLE records (leg_id INTEGER, settled_at INTEGER, kind TEXT, variant INTEGER,
          rate TEXT, raw_time INTEGER, time_mapping_evidence TEXT, interval_hours INTEGER, status TEXT,
          evidence TEXT, first_seen_at INTEGER, confirmed_at INTEGER, confirmed_cutoff INTEGER,
          restored INTEGER, PRIMARY KEY (leg_id, settled_at, kind, variant)) WITHOUT ROWID;
    """)
    legs = [(1, 'LIGHTER', 'BTC'), (2, 'BINANCE', 'BTCUSDC')] + list(extra_legs)
    start = cutoff - 90 * DAY_MS
    recs = []
    for lid, v, cid in legs:
        con.execute("INSERT INTO legs VALUES (?,?,?,?,'',NULL,NULL,NULL)", (lid, v, cid, cutoff))
        step = 8 if v in ('BINANCE', 'ASTER') else 1
        rate = '0.000012' if v == 'LIGHTER' else '-0.00001'
        for h in range(1, 90 * 24 + 1):
            if h % step == 0:
                ts = start + h * HOUR_MS
                recs.append((lid, ts, 'regular', 0, rate, None, None, step, 'settled', '', ts, ts, cutoff, 0))
    con.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", recs)
    con.commit()
    con.close()

    bs = Path(tmp) / 'bs.sqlite'
    bcon = sqlite3.connect(bs)
    bcon.execute('CREATE TABLE samples (venue TEXT, base TEXT, quote TEXT, minute INTEGER, bids TEXT, asks TEXT, PRIMARY KEY (venue, base, quote, minute)) WITHOUT ROWID')
    now_min = now_ms // 60_000
    brows = []
    for m in range(now_min - 15, now_min + 1):
        for v, b, q, bid, ask in [('LIGHTER', 'BTC', 'USDC', '47700', '47710'), ('BINANCE', 'BTC', 'USDC', '47680', '47681'), ('BINANCE', 'ETH', 'USDC', '1460', '1461')]:
            if v not in skip_book_venues:
                brows.append((v, b, q, m, json.dumps([[bid, '1.0']]), json.dumps([[ask, '1.0']])))
    bcon.executemany('INSERT INTO samples VALUES (?,?,?,?,?,?)', brows)
    bcon.commit()
    bcon.close()
    return fh, bs


def _sym_info(sym, lev=20):
    p = sym.split('_')
    return {
        'symbol': sym, 'exchange': p[0], 'base': p[2], 'quote': p[3],
        'tickSize': '0.1', 'lotSize': '0.001', 'minSize': '0.001', 'minNotional': '10',
        'maxMarketSize': None, 'maxLimitSize': None, 'contractSize': None, 'state': 'live', 'tag': '',
        'leverageMax': lev, 'positionMaxUsd': 100000.0,
    }


def _slice_item(sid, cid, s_con, l_con, qty='2'):
    return {
        'id': sid, 'kind': 'funding-two-leg', 'source': {'candidateId': cid}, 'createdAt': 1796000000000,
        'legs': [{'leg': 'short', 'account': 'crossex', 'contract': s_con, 'side': 'short', 'unit': 'base', 'qty': qty},
                 {'leg': 'long', 'account': 'crossex', 'contract': l_con, 'side': 'long', 'unit': 'base', 'qty': qty}],
        'reducible': {'short': {'qty': qty, 'reserved': '0', 'reducible': qty}, 'long': {'qty': qty, 'reserved': '0', 'reducible': qty}},
        'attribution': {'funding': None, 'fees': None, 'pnl': None, 'equityReturn': None, 'reason': 'UNKNOWN'},
    }


def _base_api(cutoff, eval_ms, rows, *, feeds_ok=True, admission_open=True, stale_rates=False, lev_max=20, slices=None, selected_handler=None):
    def fake_api(path):
        if path.startswith('/api/funding/opportunities'):
            if 'selected=' in path and selected_handler:
                return selected_handler(path)
            return _make_board(cutoff, eval_ms, rows, feeds_ok=feeds_ok, admission_open=admission_open)
        if path == '/api/fees':
            return [{'exchangeType': 'BINANCE', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042', 'specialFeeList': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'makerFeeRate': '0', 'takerFeeRate': '0.000252'}]}, {'exchangeType': 'LIGHTER', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'}]
        if path == '/api/account/interest':
            acct = {'userId': SECRET_USER_ID, 'marginBalance': '14000', 'initialMargin': '9000', 'availableMargin': '5000', 'maintenanceMargin': '4000', 'initialMarginRate': '1.55', 'maintenanceMarginRate': '3.5', 'assets': [{'userId': SECRET_USER_ID, 'coin': 'USDC', 'exchangeType': 'BINANCE', 'balance': '100', 'upnl': '0', 'equity': '100', 'futuresInitialMargin': '50', 'futuresMaintenanceMargin': '10', 'borrowingInitialMargin': '0', 'borrowingMaintenanceMargin': '0', 'availableBalance': '100', 'liability': '0'}]}
            if stale_rates:
                return {'account': acct, 'buckets': None, 'ratesError': 'Rate list served stale'}
            return {'account': acct, 'buckets': [{'coin': 'USDC', 'venue': 'BINANCE', 'cash': 100.0, 'upnl': 0.0, 'equity': 100.0, 'borrow': 0.0, 'imHeldUsd': 0.0, 'mmHeldUsd': 0.0, 'interestPaidUsd': 0.0, 'interestPerDayUsd': 0.0, 'ratePerYear': 0.0352}]}
        if path == '/api/positions':
            return {'positions': [{'userId': SECRET_USER_ID, 'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'initialMargin': '100', 'maintenanceMargin': '50'}], 'exposure': [{'base': 'BTC', 'legs': [{'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'exchange': 'LIGHTER', 'quote': 'USDC', 'side': 'SHORT', 'qty': 0.1, 'value': 4770.0}], 'longValue': 0.0, 'shortValue': 4770.0, 'netValue': -4770.0, 'grossValue': 4770.0, 'neutral': False, 'singleLeg': False}], 'marginTiers': {}, 'quantitySteps': {}}
        if path == '/api/slices':
            return {'slices': slices or [], 'contracts': []}
        if path == '/api/orders/history':
            return {'orders': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.04', 'createTime': '1000', 'updateTime': '1016'}], 'page': 1, 'limit': 50, 'hasMore': False}
        if path.startswith('/api/books/'):
            sym = path.rsplit('/', 1)[-1]
            return {'symbol': sym, 'bestBid': 47700.0, 'bestAsk': 47702.0, 'mid': 47701.0}
        if path.startswith('/api/symbols/'):
            return _sym_info(path.rsplit('/', 1)[-1], lev=lev_max)
        raise AssertionError(f'unexpected path {path}')
    return fake_api


RISK_OK = lambda: ({'status': 'OK', 'counts': {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 0, 'OK': 23}, 'imCoverage': 1.55, 'mmHealthRatio': 3.5, 'equityUsd': 14000.0, 'bufferToWarn115Usd': 3200.0, 'nonOkChecks': []}, None)


class ScreenCliTest(unittest.TestCase):
    def test_happy_path_redaction_admission_off_and_leverage_zero(self):
        cutoff = 1_796_083_200_000
        eval_ms = cutoff + 120_000
        row = _opp_row('["BTC","LIGHTER","BTC","BINANCE","BTCUSDC"]', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC', '0.038', '0.065', '0.093', '0.118', '0.114', cutoff)
        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, eval_ms)
            rep = screen.collect_screen(api_fn=_base_api(cutoff, eval_ms, [row], admission_open=False, lev_max=0), risk_fn=RISK_OK, funding_db=fh, book_db=bs)
            self.assertEqual(rep['gaps'], [])
            self.assertFalse(rep['boardMeta']['admissionOpen'])
            self.assertIsNone(rep['recommended'][0]['pairMaxLeverage'])
            dump = json.dumps(rep, ensure_ascii=False)
            self.assertNotIn('userId', dump)
            self.assertNotIn(SECRET_USER_ID, dump)
            self.assertNotIn(SECRET_USER_ID, screen.format_report(rep))

    def test_rotation_backfill_selected_on_page_and_unpriced_gap(self):
        cutoff = 1_796_083_200_000
        eval_ms = cutoff + 120_000
        btc_row = _opp_row('["BTC","LIGHTER","BTC","BINANCE","BTCUSDC"]', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC', '0.038', '0.065', '0.093', '0.118', '0.114', cutoff)
        cid_sel = '["ETH","HYPERLIQUID","ETH","BINANCE","ETHUSDT"]'
        cid_page = '["ETH","LIGHTER","ETH","BYBIT","ETHUSDT"]'
        cid_miss = '["SOL","LIGHTER","SOL","OKX","SOL-USDT-SWAP"]'
        row_sel = _opp_row(cid_sel, 'ETH', 'HYPERLIQUID', 'ETH', 'HYPERLIQUID_FUTURE_ETH_USDC', 'BINANCE', 'ETHUSDT', 'BINANCE_FUTURE_ETH_USDT', '-0.01', '-0.02', '-0.04', '-0.05', '-0.08', cutoff, rank=None)
        row_page = _opp_row(cid_page, 'ETH', 'LIGHTER', 'ETH', 'LIGHTER_FUTURE_ETH_USDC', 'BYBIT', 'ETHUSDT', 'BYBIT_FUTURE_ETH_USDT', '0.01', '0.02', '0.01', '-0.01', '-0.03', cutoff, rank=1)

        def sel_handler(path):
            if 'ETHUSDT' in path and 'HYPERLIQUID' in path:
                return _make_board(cutoff, eval_ms, [btc_row], selected=row_sel, include_selected_key=True)
            if 'BYBIT' in path:
                # Pair landed on page 1 -> server omits `selected` and returns it in `rows[0]`
                return _make_board(cutoff, eval_ms, [row_page], selected=None)
            return _make_board(cutoff, eval_ms, [btc_row], selected=None, include_selected_key=True)

        slices = [
            _slice_item('fs-1', cid_sel, 'HYPERLIQUID_FUTURE_ETH_USDC', 'BINANCE_FUTURE_ETH_USDT'),
            _slice_item('fs-2', cid_page, 'LIGHTER_FUTURE_ETH_USDC', 'BYBIT_FUTURE_ETH_USDT'),
            _slice_item('fs-3', cid_miss, 'LIGHTER_FUTURE_SOL_USDC', 'OKX_FUTURE_SOL_USDT'),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, eval_ms)
            rep = screen.collect_screen(api_fn=_base_api(cutoff, eval_ms, [btc_row], slices=slices, selected_handler=sel_handler), risk_fn=RISK_OK, funding_db=fh, book_db=bs)
            rots = {(r['shortVenue'], r['longVenue']): r['aprNow'] for r in rep['rotationSources']}
            self.assertEqual(rots[('HYPERLIQUID', 'BINANCE')], -8.0)
            self.assertEqual(rots[('LIGHTER', 'BYBIT')], -3.0)
            self.assertIn('rotation-unpriced:SOL:LIGHTER/OKX', rep['gaps'])

    def test_stale_interest_rates_and_partial_sqlite_gaps(self):
        cutoff = 1_796_083_200_000
        eval_ms = cutoff + 120_000
        rows = [
            _opp_row('["BTC","LIGHTER","BTC","BINANCE","BTCUSDC"]', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC', '0.038', '0.065', '0.093', '0.118', '0.114', cutoff, rank=1),
            # Sampled venue (ETH BINANCE) missing from book-samples; funding leg missing from sqlite
            _opp_row('["ETH","LIGHTER","ETH","BINANCE","ETHUSDC"]', 'ETH', 'LIGHTER', 'ETH', 'LIGHTER_FUTURE_ETH_USDC', 'BINANCE', 'ETHUSDC', 'BINANCE_FUTURE_ETH_USDC', '0.03', '0.05', '0.06', '0.06', '0.04', cutoff, rank=2),
            # Unsampled venue (ASTER) must NOT count toward book-samples incomplete gap, but gets book-unverified
            _opp_row('["BTC","LIGHTER","BTC","ASTER","BTCUSDT"]', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC', 'ASTER', 'BTCUSDT', 'ASTER_FUTURE_BTC_USDT', '0.03', '0.06', '0.07', '0.07', '0.05', cutoff, rank=3),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, eval_ms, extra_legs=[(3, 'ASTER', 'BTCUSDT')], skip_book_venues=('BINANCE',))
            rep = screen.collect_screen(api_fn=_base_api(cutoff, eval_ms, rows, stale_rates=True), risk_fn=RISK_OK, funding_db=fh, book_db=bs)
            self.assertFalse(rep['account']['interestRatesAvailable'])
            self.assertIsNone(rep['account']['usdtLiabilityUsd'])
            self.assertIn('Borrow: UNKNOWN', screen.format_report(rep))
            self.assertTrue(any('account/interest rates' in g for g in rep['gaps']))
            self.assertIn('funding-history missing for 1 candidate(s)', rep['gaps'])
            self.assertIn('book-samples incomplete for 2 sampled candidate(s)', rep['gaps'])
            aster_item = next(r for r in rep['watchOrRotate'] if r['longVenue'] == 'ASTER')
            self.assertIn('book-unverified', aster_item['warnings'])

    def test_main_exit_codes_0_2_and_1(self):
        rep_ok = {'asOfUtc': 'u', 'asOfTaipei': 't', 'notionalUsd': 2000.0, 'top': 10, 'boardMeta': {'evaluatedCount': 0, 'ranked30d': 0, 'admissionOpen': True}, 'account': {'marginBalance': 1, 'initialMargin': 1, 'availableMargin': 1, 'imCoverage': 1.5, 'bufferToWarn115Usd': 1, 'mmHealthRatio': 3, 'interestRatesAvailable': True, 'usdtLiabilityUsd': 0, 'highBorrowThinBuckets': [], 'concentration': {'totalSingleSideNotional': 0, 'byCoin': [], 'byVenue': []}}, 'executionTimes': {}, 'rotationSources': [], 'recommended': [], 'watchOrRotate': [], 'avoidTraps': [], 'gaps': []}
        with mock.patch.object(screen, 'collect_screen', return_value=rep_ok):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(screen.main(['--json']), 0)
        with mock.patch.object(screen, 'collect_screen', return_value={**rep_ok, 'gaps': ['feed LIGHTER: timeout']}):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(screen.main([]), 2)
        with mock.patch.object(screen, 'api', side_effect=screen.Gap('connection refused')):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                self.assertEqual(screen.main(['--no-risk']), 1)
            self.assertIn('ERROR:', err.getvalue())
