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


def _opp_row(cid, coin, sv, scid, ssym, lv, lcid, lsym, a90, a30, a7, a24, anow, rank=1):
    return {
        'id': cid,
        'underlying': coin,
        'rank': rank,
        'short': {'venue': sv, 'contractId': scid, 'symbol': ssym, 'quote': None},
        'long': {'venue': lv, 'contractId': lcid, 'symbol': lsym, 'quote': None},
        'windows': [
            {'days': 90, 'netAnnualized': a90},
            {'days': 30, 'netAnnualized': a30},
            {'days': 7, 'netAnnualized': a7},
        ],
        'recent': {'days': 1, 'netAnnualized': a24},
        'current': {'netAnnualized': anow, 'reversed': float(anow) <= 0.0},
        'executionBlockers': [],
    }


def _make_board(cutoff, eval_ms, feeds_ok=True, admission_open=True, selected=None):
    return {
        'snapshotId': 'fh-1',
        'days': 30,
        'compareDays': 7,
        'offset': 0,
        'limit': 200,
        'evaluatedAt': eval_ms,
        'matched': 1,
        'rankedCount': 1,
        'candidateCount': 1,
        'rankingId': 'rk-1',
        'rankingChanged': False,
        'options': {'underlyings': ['BTC'], 'venues': ['LIGHTER', 'BINANCE']},
        'admission': {'open': admission_open, 'reason': 'open' if admission_open else 'closed'},
        'history': {'state': 'ready', 'snapshotId': 'fh-1', 'cutoff': cutoff, 'cutoffBehind': False, 'restored': None},
        'recordDiagnostics': {'gaps': 0, 'conflicts': 0},
        'contracts': {'state': 'ready', 'count': 2, 'rejected': [], 'unpaired': []},
        'feeds': [{'venue': 'LIGHTER', 'ok': feeds_ok, 'stale': False, 'error': None if feeds_ok else 'timeout'}],
        'rows': [_opp_row('["BTC","LIGHTER","BTC","BINANCE","BTCUSDC"]', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC', '0.038', '0.065', '0.093', '0.118', '0.114')],
        **({'selected': selected} if selected is not None else {}),
    }


def _seed_dbs(tmp, cutoff, now_ms):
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
    con.execute("INSERT INTO legs VALUES (1,'LIGHTER','BTC',?,'',NULL,NULL,NULL)", (cutoff,))
    con.execute("INSERT INTO legs VALUES (2,'BINANCE','BTCUSDC',?,'',NULL,NULL,NULL)", (cutoff,))
    start = cutoff - 90 * DAY_MS
    recs = []
    for h in range(1, 90 * 24 + 1):
        ts = start + h * HOUR_MS
        recs.append((1, ts, 'regular', 0, '0.000012', None, None, 1, 'settled', '', ts, ts, cutoff, 0))
        if h % 8 == 0:
            recs.append((2, ts, 'regular', 0, '-0.00001', None, None, 8, 'settled', '', ts, ts, cutoff, 0))
    con.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", recs)
    con.commit()
    con.close()

    bs = Path(tmp) / 'bs.sqlite'
    bcon = sqlite3.connect(bs)
    bcon.execute('CREATE TABLE samples (venue TEXT, base TEXT, quote TEXT, minute INTEGER, bids TEXT, asks TEXT, PRIMARY KEY (venue, base, quote, minute)) WITHOUT ROWID')
    now_min = now_ms // 60_000
    rows = []
    for m in range(now_min - 15, now_min + 1):
        rows.append(('LIGHTER', 'BTC', 'USDC', m, json.dumps([['47700', '0.5']]), json.dumps([['47710', '0.5']])))
        rows.append(('BINANCE', 'BTC', 'USDC', m, json.dumps([['47680', '0.5']]), json.dumps([['47681', '0.5']])))
    bcon.executemany('INSERT INTO samples VALUES (?,?,?,?,?,?)', rows)
    bcon.commit()
    bcon.close()
    return fh, bs


def _sym_info(sym, lev=20, max_usd=100000.0):
    parts = sym.split('_')
    return {
        'symbol': sym, 'exchange': parts[0], 'base': parts[2], 'quote': parts[3],
        'tickSize': '0.1', 'lotSize': '0.001', 'minSize': '0.001', 'minNotional': '10',
        'state': 'live', 'leverageMax': lev, 'positionMaxUsd': max_usd,
    }


class ScreenCliTest(unittest.TestCase):
    def _make_api(self, cutoff, eval_ms, *, feeds_ok=True, admission_open=True, stale_rates=False, lev_max=20, neg_slice=False):
        neg_cid = '["ETH","HYPERLIQUID","ETH","BINANCE","ETHUSDT"]'
        neg_row = _opp_row(neg_cid, 'ETH', 'HYPERLIQUID', 'ETH', 'HYPERLIQUID_FUTURE_ETH_USDC', 'BINANCE', 'ETHUSDT', 'BINANCE_FUTURE_ETH_USDT', '-0.01', '-0.02', '-0.04', '-0.05', '-0.08', rank=None)

        def fake_api(path):
            if path.startswith('/api/funding/opportunities'):
                if 'selected=' in path:
                    return _make_board(cutoff, eval_ms, feeds_ok=feeds_ok, admission_open=admission_open, selected=neg_row)
                return _make_board(cutoff, eval_ms, feeds_ok=feeds_ok, admission_open=admission_open)
            if path == '/api/fees':
                return [{'exchangeType': 'BINANCE', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042', 'specialFeeList': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'makerFeeRate': '0', 'takerFeeRate': '0.000252'}]}, {'exchangeType': 'LIGHTER', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'}]
            if path == '/api/account/interest':
                acct = {'userId': SECRET_USER_ID, 'marginBalance': '14000', 'initialMargin': '9000', 'availableMargin': '5000', 'maintenanceMargin': '4000', 'initialMarginRate': '1.55', 'maintenanceMarginRate': '3.5', 'assets': [{'coin': 'USDC', 'exchangeType': 'BINANCE', 'balance': '100', 'equity': '100'}]}
                if stale_rates:
                    return {'account': acct, 'buckets': None, 'ratesError': 'Rate list served stale'}
                return {'account': acct, 'buckets': [{'venue': 'BINANCE', 'coin': 'USDC', 'equity': 100.0, 'borrow': 0.0, 'ratePerYear': 0.0352, 'interestPerDayUsd': 0.0}]}
            if path == '/api/positions':
                return {'positions': [{'userId': SECRET_USER_ID, 'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'initialMargin': '100', 'maintenanceMargin': '50'}], 'exposure': [{'base': 'BTC', 'legs': [{'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'exchange': 'LIGHTER', 'quote': 'USDC', 'side': 'SHORT', 'qty': 0.1, 'value': 4770.0}]}, {'base': 'ETH', 'legs': [{'symbol': 'BINANCE_FUTURE_ETH_USDT', 'exchange': 'BINANCE', 'quote': 'USDT', 'side': 'LONG', 'qty': 2.0, 'value': 3000.0}]}], 'marginTiers': {}, 'quantitySteps': {}}
            if path == '/api/slices':
                slices = [] if not neg_slice else [{'id': 'fs-1', 'kind': 'funding-two-leg', 'source': {'candidateId': neg_cid}, 'legs': [{'leg': 'short', 'side': 'short', 'contract': 'HYPERLIQUID_FUTURE_ETH_USDC', 'qty': '2'}, {'leg': 'long', 'side': 'long', 'contract': 'BINANCE_FUTURE_ETH_USDT', 'qty': '2'}]}]
                return {'slices': slices, 'contracts': []}
            if path == '/api/orders/history':
                return {'orders': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.04', 'createTime': '1000', 'updateTime': '1016'}], 'page': 1, 'limit': 50, 'hasMore': False}
            if path == '/api/books/LIGHTER_FUTURE_BTC_USDC':
                return {'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'bestBid': 47700.0, 'bestAsk': 47710.0, 'mid': 47705.0}
            if path == '/api/books/BINANCE_FUTURE_BTC_USDC':
                return {'symbol': 'BINANCE_FUTURE_BTC_USDC', 'bestBid': 47680.0, 'bestAsk': 47681.0, 'mid': 47680.5}
            if path.startswith('/api/symbols/'):
                return _sym_info(path.rsplit('/', 1)[-1], lev=lev_max)
            raise AssertionError(f'unexpected path {path}')

        return fake_api

    def test_exit_codes_redaction_and_regressions(self):
        cutoff = 1_796_083_200_000
        eval_ms = cutoff + 120_000
        risk_ok = lambda: ({'status': 'OK', 'counts': {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 0, 'OK': 23}, 'imCoverage': 1.55, 'mmHealthRatio': 3.5, 'equityUsd': 14000.0, 'bufferToWarn120Usd': 3200.0, 'nonOkChecks': []}, None)

        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, eval_ms)

            # Admission closed is operational status (EXIT=0), leverageMax=0 -> None, negative held slice backfilled via selected=
            rep = screen.collect_screen(
                api_fn=self._make_api(cutoff, eval_ms, admission_open=False, lev_max=0, neg_slice=True),
                risk_fn=risk_ok, funding_db=fh, book_db=bs,
            )
            self.assertEqual(rep['gaps'], [])
            self.assertFalse(rep['boardMeta']['admissionOpen'])
            self.assertIsNone(rep['recommended'][0]['pairMaxLeverage'])
            self.assertEqual(len(rep['rotationSources']), 1)
            self.assertEqual(rep['rotationSources'][0]['aprNow'], -8.0)
            dump = json.dumps(rep, ensure_ascii=False)
            self.assertNotIn('userId', dump)
            self.assertNotIn(SECRET_USER_ID, dump)
            self.assertNotIn(SECRET_USER_ID, screen.format_report(rep))

            with mock.patch.object(screen, 'collect_screen', return_value=rep):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(screen.main(['--json']), 0)
                self.assertNotIn(SECRET_USER_ID, out.getvalue())

            # Stale interest rates (buckets=None) triggers gap + UNKNOWN borrow, EXIT=2
            rep_stale = screen.collect_screen(
                api_fn=self._make_api(cutoff, eval_ms, stale_rates=True),
                risk_fn=risk_ok, funding_db=fh, book_db=bs,
            )
            self.assertFalse(rep_stale['account']['interestRatesAvailable'])
            self.assertIsNone(rep_stale['account']['usdtLiabilityUsd'])
            self.assertTrue(any('account/interest rates' in g for g in rep_stale['gaps']))
            self.assertIn('Borrow: UNKNOWN', screen.format_report(rep_stale))
            with mock.patch.object(screen, 'collect_screen', return_value=rep_stale):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(screen.main([]), 2)

            # Feed down + missing book DB -> EXIT=2
            rep_gap = screen.collect_screen(
                api_fn=self._make_api(cutoff, eval_ms, feeds_ok=False),
                risk_fn=risk_ok, funding_db=fh, book_db=Path(tmp) / 'missing.sqlite',
            )
            self.assertTrue(any('feed LIGHTER' in g for g in rep_gap['gaps']))
            self.assertIn('book-samples.sqlite not found', rep_gap['gaps'])

            # Unreachable terminal -> EXIT=1
            with mock.patch.object(screen, 'api', side_effect=screen.Gap('connection refused')):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    self.assertEqual(screen.main(['--no-risk']), 1)
                self.assertIn('ERROR:', err.getvalue())
