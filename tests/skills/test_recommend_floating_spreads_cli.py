"""Offline CLI and redaction tests for recommend-floating-spreads."""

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


def _make_board(cutoff, eval_ms, feeds_ok=True):
    return {
        'evaluatedAt': eval_ms,
        'matched': 1,
        'rankedCount': 1,
        'candidateCount': 1,
        'admission': {'open': True, 'reason': 'open'},
        'history': {'state': 'ready', 'snapshotId': 'fh-1', 'cutoff': cutoff, 'cutoffBehind': False, 'restored': None},
        'feeds': [{'venue': 'LIGHTER', 'ok': feeds_ok, 'stale': False, 'error': None if feeds_ok else 'timeout'}],
        'rows': [{
            'id': '["BTC","LIGHTER","BTC","BINANCE","BTCUSDC"]',
            'underlying': 'BTC',
            'rank': 1,
            'short': {'venue': 'LIGHTER', 'contractId': 'BTC', 'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'quote': None},
            'long': {'venue': 'BINANCE', 'contractId': 'BTCUSDC', 'symbol': 'BINANCE_FUTURE_BTC_USDC', 'quote': None},
            'windows': [
                {'days': 90, 'netAnnualized': '0.038'},
                {'days': 30, 'netAnnualized': '0.065'},
                {'days': 7, 'netAnnualized': '0.093'},
            ],
            'recent': {'days': 1, 'netAnnualized': '0.118'},
            'current': {'netAnnualized': '0.114', 'reversed': False},
            'executionBlockers': [],
        }],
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


class ScreenCliTest(unittest.TestCase):
    def test_collect_screen_exit_codes_and_redacts_user_id(self):
        cutoff = 1_796_083_200_000
        eval_ms = cutoff + 120_000
        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, eval_ms)

            def fake_api_factory(feeds_ok=True):
                board = _make_board(cutoff, eval_ms, feeds_ok=feeds_ok)
                def fake_api(path):
                    if path.startswith('/api/funding/opportunities'):
                        return board
                    if path == '/api/fees':
                        return [{'exchangeType': 'BINANCE', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042', 'specialFeeList': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'makerFeeRate': '0', 'takerFeeRate': '0.000252'}]}, {'exchangeType': 'LIGHTER', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'}]
                    if path == '/api/account/interest':
                        return {'account': {'userId': SECRET_USER_ID, 'marginBalance': '14000', 'initialMargin': '9000', 'availableMargin': '5000', 'maintenanceMargin': '4000', 'initialMarginRate': '1.55', 'maintenanceMarginRate': '3.5'}, 'buckets': [{'venue': 'BINANCE', 'coin': 'USDC', 'equity': 100.0, 'borrow': 0.0, 'ratePerYear': 0.0352, 'interestPerDayUsd': 0.0}]}
                    if path == '/api/positions':
                        return {'positions': [{'userId': SECRET_USER_ID, 'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'initialMargin': '100', 'maintenanceMargin': '50'}], 'exposure': [{'base': 'BTC', 'legs': [{'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'exchange': 'LIGHTER', 'quote': 'USDC', 'side': 'SHORT', 'qty': 0.1, 'value': 4770.0}]}]}
                    if path == '/api/slices':
                        return {'slices': [], 'contracts': []}
                    if path == '/api/orders/history':
                        return {'orders': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.04', 'createTime': '1000', 'updateTime': '1016'}]}
                    if path == '/api/books/LIGHTER_FUTURE_BTC_USDC':
                        return {'bestBid': 47700.0, 'bestAsk': 47710.0, 'mid': 47705.0}
                    if path == '/api/books/BINANCE_FUTURE_BTC_USDC':
                        return {'bestBid': 47680.0, 'bestAsk': 47681.0, 'mid': 47680.5}
                    if path.startswith('/api/symbols/'):
                        return {'leverageMax': 20}
                    raise AssertionError(f'unexpected path {path}')
                return fake_api

            risk_ok = lambda: ({'status': 'OK', 'counts': {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 0, 'OK': 23}, 'imCoverage': 1.55, 'mmHealthRatio': 3.5, 'equityUsd': 14000.0, 'bufferToWarn120Usd': 3200.0, 'nonOkChecks': []}, None)

            rep = screen.collect_screen(api_fn=fake_api_factory(True), risk_fn=risk_ok, funding_db=fh, book_db=bs)
            self.assertEqual(rep['gaps'], [])
            self.assertEqual(len(rep['recommended']), 1)
            self.assertEqual(rep['recommended'][0]['pairMaxLeverage'], 20)
            dump = json.dumps(rep, ensure_ascii=False)
            self.assertNotIn('userId', dump)
            self.assertNotIn(SECRET_USER_ID, dump)
            txt = screen.format_report(rep)
            self.assertNotIn(SECRET_USER_ID, txt)
            self.assertIn('Recommended (1)', txt)

            # EXIT=0 via main
            with mock.patch.object(screen, 'collect_screen', return_value=rep):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    rc = screen.main(['--json'])
                self.assertEqual(rc, 0)
                self.assertNotIn(SECRET_USER_ID, out.getvalue())

            # EXIT=2 on stale/down feed + missing book DB
            rep_gap = screen.collect_screen(api_fn=fake_api_factory(False), risk_fn=risk_ok, funding_db=fh, book_db=Path(tmp) / 'missing.sqlite')
            self.assertTrue(any('feed LIGHTER' in g for g in rep_gap['gaps']))
            self.assertIn('book-samples.sqlite not found', rep_gap['gaps'])
            with mock.patch.object(screen, 'collect_screen', return_value=rep_gap):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(screen.main([]), 2)

            # EXIT=1 on unreachable /api/funding/opportunities
            def fail_api(_path):
                raise screen.Gap('connection refused')

            with mock.patch.object(screen, 'api', side_effect=fail_api):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    rc1 = screen.main(['--no-risk'])
                self.assertEqual(rc1, 1)
                self.assertIn('ERROR:', err.getvalue())
