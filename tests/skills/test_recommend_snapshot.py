"""Offline public CLI contract, using synthetic terminal inputs only."""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_recommend_floating_spreads_cli import (
    RISK_OK, SECRET_USER_ID, _base_api, _opp_row, _seed_dbs, screen,
)


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'frozen.json'
        cutoff = 1_796_083_200_000
        now = cutoff + 120_000
        row = _opp_row('btc', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC',
                       'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC',
                       '0.038', '0.065', '0.093', '0.118', '0.114', cutoff)
        self.fh, self.bs = _seed_dbs(directory.name, cutoff, now)
        self.api = _base_api(cutoff, now, [row])

    def capture(self):
        def api(path):
            data = self.api(path)
            if path == '/api/account/interest':
                data['buckets'].append(dict(data['buckets'][0], venue='LIGHTER'))
            if path.startswith(('/api/books/', '/api/symbols/')):
                data['orderId'] = SECRET_USER_ID
            return data
        return screen.collect_screen(api_fn=api, risk_fn=RISK_OK, funding_db=self.fh,
                                     book_db=self.bs, horizon=14, snapshot_out=self.path)

    def replay(self, *options):
        out = io.StringIO()
        with patch.object(screen, 'api', side_effect=AssertionError), \
                patch.object(screen, '_default_risk_reader', side_effect=AssertionError), \
                patch('sqlite3.connect', side_effect=AssertionError), contextlib.redirect_stdout(out):
            code = screen.main(['--snapshot-in', str(self.path), '--json', *options])
        self.assertEqual(code, 0)
        return json.loads(out.getvalue())

    def test_replay_recomputes_without_api_risk_or_sqlite(self):
        live = self.capture()
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        raw = self.path.read_text()
        for forbidden in (SECRET_USER_ID, 'userId', 'orderId', 'positionId', 'efficiencyRank', 'comparisons'):
            self.assertNotIn(forbidden, raw)
        replay = self.replay()
        self.assertEqual(replay.pop('offlineReplay'), True)
        self.assertEqual(replay, live)
        self.assertEqual(replay['horizonDays'], 14)
        seven = self.replay('--horizon', '7')
        self.assertEqual(seven['horizonDays'], 7)
        self.assertNotEqual(seven['recommended'][0]['economics']['stressNetUsd'],
                            replay['recommended'][0]['economics']['stressNetUsd'])

    def test_private_file_no_overwrite_and_bad_replay_never_falls_back(self):
        self.capture()
        content = self.path.read_bytes()
        with self.assertRaises(FileExistsError):
            self.capture()
        self.assertEqual(self.path.read_bytes(), content)
        obj = json.loads(content)
        obj['inputs']['header']['notionalUsd'] = '12345'
        for bad in (json.dumps(obj), '{"version":2}', 'invalid'):
            self.path.write_text(bad)
            with patch.object(screen, 'api', side_effect=AssertionError), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(screen.main(['--snapshot-in', str(self.path)]), 1)

    def test_replay_cannot_resize_or_skip_risk_after_capture(self):
        self.capture()
        with patch.object(screen, 'api', side_effect=AssertionError), contextlib.redirect_stderr(io.StringIO()):
            for flag in (['--coin', 'ETH'], ['--notional', '100'], ['--no-risk']):
                self.assertEqual(screen.main(['--snapshot-in', str(self.path), *flag]), 1)

    def test_report_money_is_decimal_text_including_zero_and_depth(self):
        live = self.capture()
        row = live['recommended'][0]
        for value in (live['account']['risk']['equityUsd'], row['heldNotionalUsd'],
                      row['book']['minTop5DepthUsd24h'], live['account']['concentration']['totalIM']):
            self.assertIsInstance(value, str)

    def test_summary_bounded_and_visibly_historical(self):
        self.capture()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = screen.main(['--snapshot-in', str(self.path), '--summary', '--top', '1'])
        self.assertEqual(code, 0)
        text = out.getvalue()
        self.assertIn('OFFLINE REPLAY', text)
        self.assertIn('14d', text)
        self.assertIn('BTC', text)
        self.assertIn('GAPS', text)
        self.assertLessEqual(len(text.splitlines()), 8)

    def test_rejects_bool_version_and_preserves_bool_wire_fields(self):
        import screen_cash
        import screen_snapshot

        self.capture()
        obj = json.loads(self.path.read_text())
        obj['version'] = True
        obj['sha256'] = screen_snapshot._digest(obj['inputs'])
        self.path.write_text(json.dumps(obj))
        with patch.object(screen, 'api', side_effect=AssertionError), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(screen.main(['--snapshot-in', str(self.path)]), 1)
        self.assertIs(screen_cash.wire({'flagUsd': True})['flagUsd'], True)
