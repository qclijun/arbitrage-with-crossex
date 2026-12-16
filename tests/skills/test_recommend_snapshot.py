"""Offline public CLI contract, using synthetic terminal inputs only."""
import contextlib
import io
import json
import tempfile
import unittest
from recommend_tier_fixtures import public_rows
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

    def capture(self, risk_fn=RISK_OK):
        def api(path):
            data = self.api(path)
            if path == '/api/account/interest':
                b0 = dict(data['buckets'][0], venue='LIGHTER', imHeldUsd=0.0, mmHeldUsd=0.0)
                data['buckets'][0].update(imHeldUsd=0.0, mmHeldUsd=0.0)
                data['buckets'].append(b0)
            if path == '/api/positions':
                data['positions'][0]['upnl'] = '120.5'
            if path.startswith(('/api/books/', '/api/symbols/')):
                data['orderId'] = SECRET_USER_ID
            return data
        return screen.collect_screen(tier_reader=public_rows, api_fn=api, risk_fn=risk_fn, funding_db=self.fh,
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
        snap = json.loads(raw)['inputs']
        self.assertEqual(snap['positions'][0]['maintenanceMargin'], '50')
        self.assertEqual(snap['positions'][0]['upnl'], '120.5')
        self.assertEqual(snap['header']['account']['interestBuckets'][0]['cash'], '100.0')
        seven = self.replay('--horizon', '7')
        self.assertEqual(seven['horizonDays'], 7)
        self.assertNotEqual(seven['recommended'][0]['economics']['stressNetUsd'],
                            replay['recommended'][0]['economics']['stressNetUsd'])

    def test_liquidation_distance_is_percent_in_json_and_summary(self):
        def risk():
            summary, gap = RISK_OK()
            return {**summary, 'liquidationDistancePct': 246.81}, gap

        live = self.capture(risk)
        self.assertEqual(live['account']['liquidationDistancePct'], 246.81)
        self.assertEqual(live['account']['risk']['liquidationDistancePct'], 246.81)
        replay = self.replay()
        self.assertEqual(replay['account']['liquidationDistancePct'], 246.81)
        from screen_report import format_report

        self.assertIn('liq=246.8%', format_report(replay))

    def test_v4_ratio_snapshot_migrates_to_percent(self):
        import screen_snapshot

        self.capture()
        envelope = json.loads(self.path.read_text())
        account = envelope['inputs']['header']['account']
        account['liquidationDistancePct'] = 2.4681
        account['risk']['liquidationDistancePct'] = 2.4681
        envelope['version'] = 4
        envelope['sha256'] = screen_snapshot._digest(envelope['inputs'])
        self.path.write_text(json.dumps(envelope))
        replay = self.replay()
        self.assertEqual(replay['account']['liquidationDistancePct'], 246.81)
        self.assertEqual(replay['account']['risk']['liquidationDistancePct'], 246.81)

    def test_frozen_public_tiers_and_legacy_unknown_do_not_read_network(self):
        import screen_snapshot

        live = self.capture()
        envelope = json.loads(self.path.read_text())
        self.assertEqual(envelope['version'], 5)
        inputs = envelope['inputs']
        self.assertTrue(inputs['positionsAvailable'])
        self.assertTrue(inputs['header']['riskLimitsReadAtMs'])
        self.assertTrue(all(r['riskTiers'] for r in inputs['rules'].values()))
        with patch('screen_tiers._read', side_effect=AssertionError):
            now = self.replay()['recommended'][0]['economics']
            self.assertEqual(now, live['recommended'][0]['economics'])
            self.assertEqual(now['entryTiers']['short']['leverage_max'], '20')
            envelope['version'] = 3
            inputs.pop('positionsAvailable')
            inputs['header'].pop('riskLimitsReadAtMs')
            for rule in inputs['rules'].values():
                rule.pop('riskTiers')
            envelope['sha256'] = screen_snapshot._digest(inputs)
            self.path.write_text(json.dumps(envelope))
            old = screen_snapshot.replay(self.path)
            self.assertIn('risk-limits:legacy: unavailable', old['gaps'])
            e = old['recommended'][0]['economics']
            self.assertEqual(e['netPaybackDays'], now['netPaybackDays'])
            self.assertIsNone(e['minimumImUsd'])
            self.assertIsNone(e['efficiencyRank'])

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

    def test_v1_and_v2_snapshots_rejected_after_upgrade(self):
        import screen_snapshot

        self.capture()
        base = json.loads(self.path.read_text())
        for old_ver in (1, 2):
            obj = dict(base, version=old_ver)
            obj['sha256'] = screen_snapshot._digest(obj['inputs'])
            self.path.write_text(json.dumps(obj))
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                code = screen.main(['--snapshot-in', str(self.path), '--json'])
            self.assertEqual(code, 1)


def _risk_endpoint_report(**over):
    report = {
        'version': 2, 'complete': True, 'errors': {},
        'counts': {'CRITICAL': 0, 'WARNING': 1, 'UNKNOWN': 0, 'OK': 22, 'PAUSED': 0},
        'checks': [{'id': 'gate', 'status': 'WARNING', 'label': 'Gate', 'metrics': {
            'gate.im_coverage': {'value': 1.31}, 'gate.equity_usd': {'value': 14000.0},
            'gate.mm_health_ratio': {'value': 2.8},
            'gate.liquidation_distance_pct': {'value': 2.4681}}}],
    }
    report.update(over)
    return report


class RiskReaderTest(unittest.TestCase):
    def test_prefers_cached_endpoint_without_fresh(self):
        with patch.object(screen, 'api', return_value=_risk_endpoint_report()) as mock_api, \
                patch.object(screen.subprocess, 'run', side_effect=AssertionError):
            summary, gap = screen._default_risk_reader()
        mock_api.assert_called_once_with('/api/risk/report', timeout=screen.RISK_TIMEOUT_SEC)
        self.assertEqual(screen.RISK_TIMEOUT_SEC, 40)
        self.assertEqual(summary['status'], 'WARNING')
        self.assertEqual(summary['imCoverage'], 1.31)
        self.assertEqual(summary['equityUsd'], 14000.0)
        self.assertEqual(summary['liquidationDistancePct'], 246.81)
        self.assertIsNone(gap)

    def test_endpoint_incomplete_ok_derives_unknown_gap(self):
        report = _risk_endpoint_report(complete=False)
        report['counts'] = {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 0, 'OK': 23, 'PAUSED': 0}
        report['checks'][0]['status'] = 'OK'
        with patch.object(screen, 'api', return_value=report):
            summary, gap = screen._default_risk_reader()
        self.assertEqual(summary['status'], 'UNKNOWN')
        self.assertIn('status UNKNOWN', gap)

    def test_endpoint_failure_falls_back_to_subprocess_40s(self):
        proc = type('P', (), {'returncode': 2, 'stdout': json.dumps(_risk_endpoint_report(status='WARNING'))})()
        with patch.object(screen, 'api', side_effect=screen.Gap('endpoint down')), \
                patch.object(screen.subprocess, 'run', return_value=proc) as mock_run:
            summary, gap = screen._default_risk_reader()
        self.assertEqual(mock_run.call_args.kwargs['timeout'], 40)
        self.assertEqual(summary['status'], 'WARNING')
        self.assertIsNone(gap)

    def test_counts_recomputed_from_checks_not_payload(self):
        report = _risk_endpoint_report()
        report['counts'] = {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 7, 'OK': 0, 'PAUSED': 0}
        with patch.object(screen, 'api', return_value=report):
            summary, gap = screen._default_risk_reader()
        self.assertEqual(summary['counts'], {'CRITICAL': 0, 'WARNING': 1, 'UNKNOWN': 0, 'OK': 0, 'PAUSED': 0})
        self.assertIsNone(gap)

    def test_unknown_check_in_checks_yields_gap_despite_payload_counts(self):
        report = _risk_endpoint_report()
        report['counts'] = {'CRITICAL': 0, 'WARNING': 0, 'UNKNOWN': 0, 'OK': 23, 'PAUSED': 0}
        report['checks'][0]['status'] = 'UNKNOWN'
        with patch.object(screen, 'api', return_value=report):
            summary, gap = screen._default_risk_reader()
        self.assertEqual(summary['status'], 'UNKNOWN')
        self.assertEqual(gap, 'risk_report has 1 UNKNOWN checks')


class GapCodeTest(unittest.TestCase):
    def test_codes_keep_scope_and_kind_without_free_text(self):
        import screen_snapshot
        cases = {
            'books:LIGHTER_FUTURE_BTC_USDC: HTTP Error 502: Bad Gateway':
                'books:LIGHTER_FUTURE_BTC_USDC: http-502',
            'symbols:HYPERLIQUID_FUTURE_BTC_USDC: HTTP Error 503':
                'symbols:HYPERLIQUID_FUTURE_BTC_USDC: http-503',
            "risk_report failed: Command '['/usr/bin/python3', 'x.py'] timed out after 30 seconds":
                'risk_report: timeout',
            'risk_report exit=1': 'risk_report: exit-1',
            'risk_report invalid json: Expecting value': 'risk_report: invalid-json',
            'risk_report has 3 UNKNOWN checks': 'risk_report: unknown-checks-3',
            'risk_report status UNKNOWN (incomplete)': 'risk_report: unknown-status',
            'feed LIGHTER: timeout': 'feed:LIGHTER: timeout',
            'history state=degraded': 'history: state-degraded',
            'history cutoff behind current UTC hour': 'history: cutoff-behind',
            'history restored (pending re-verification)': 'history: restored',
            'funding-history missing for 3 candidate(s)': 'funding-history: missing-3',
            'funding-history.sqlite not found': 'funding-history: not-found',
            'book-samples incomplete for 2 sampled candidate(s)': 'book-samples: incomplete-2',
            'book-samples.sqlite not found': 'book-samples: not-found',
            'selected:BTC:LIGHTER/BINANCE: HTTP Error 502: Bad Gateway': 'selected:BTC:LIGHTER/BINANCE: http-502',
            'rotation-unpriced:BTC:LIGHTER/BINANCE': 'rotation-unpriced:BTC:LIGHTER/BINANCE: unavailable',
            'account/interest rates: Rate list served stale': 'account/interest rates: stale',
        }
        for raw, expected in cases.items():
            self.assertEqual(screen_snapshot._gap_code(raw), expected, raw)
        leaked = screen_snapshot._gap_code(f"books:X: HTTP Error 502 {SECRET_USER_ID} /home/jerel/api-token")
        self.assertNotIn(SECRET_USER_ID, leaked)
        self.assertNotIn('/home/', leaked)
        self.assertTrue(leaked.startswith('books:'))
