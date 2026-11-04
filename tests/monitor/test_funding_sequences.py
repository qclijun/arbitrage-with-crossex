"""Shared report/monitor/CLI sequences; network and delivery are offline fakes."""
import contextlib
import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_funding_applicability import collection, LONG, SHORT
from test_shared_report import ADDRESS, NOW, response
from risk_monitor import main
from risk_report import main as read_report

KEY = 'rollover.uncovered_funding_seconds'


class FundingSequenceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp.name)
        token = self.folder / 'api-token'; token.write_text('synthetic-token')
        self.config = {'root': ADDRESS, 'token_file': str(token), 'state_dir': str(self.folder)}
        self.config_path = self.folder / 'config.json'; self.config_path.write_text(json.dumps(self.config))
        self.sent, self.fail_delivery = [], False

    def tearDown(self):
        self.temp.cleanup()

    def cycle(self, at, status, floating, unknown=False):
        envelope = response(self.config)
        report = envelope['data']
        report.update({'version': 2, 'observedAt': at, 'complete': not unknown,
                       'state': {KEY: {'status': status, 'criticalMetrics': [KEY] if status == 'CRITICAL' else []}}})
        report['collection'].update(collection(floating))
        if unknown:
            report['collection']['fundingApplicability'] = None
        report['checks'] = [{'id': KEY, 'label': 'Funding', 'status': status,
                             'reason': 'previous critical cannot be verified' if unknown else 'verified shared funding result',
                             'metrics': {}, 'recommendedAction': 'verify evidence'}]

        def deliver(env, method, payload):
            queued = json.loads((self.folder / 'state.json').read_text())['pending']
            self.assertIn(KEY, queued)  # durable before even the fake sender
            if self.fail_delivery:
                raise RuntimeError('synthetic delivery failure')
            self.sent.append(payload['text'])
            return {'message_id': len(self.sent)}

        with patch('risk_monitor.request_json', return_value=copy.deepcopy(envelope)), \
                patch('risk_monitor.time.time', return_value=at), patch('risk_monitor.telegram', side_effect=deliver), \
                patch('sys.argv', ['risk_monitor.py', '--config', str(self.config_path), '--json', '--notify']), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            main()
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}
        output = io.StringIO()
        with patch('risk_monitor.request_json', return_value=copy.deepcopy(envelope)), \
                patch('risk_monitor.time.time', return_value=at), \
                patch('risk_monitor.telegram', side_effect=AssertionError('readonly notification')), \
                contextlib.redirect_stdout(output):
            read_report(['--config', str(self.config_path), '--json'])
        self.assertEqual(json.loads(output.getvalue())['checks'][0]['status'], status)
        self.assertEqual({p.name: p.read_bytes() for p in self.folder.iterdir()}, before)
        latest = json.loads((self.folder / 'latest.json').read_text())
        self.assertNotIn('collection', latest)
        self.assertEqual(latest['checks'][0]['status'], status)
        return json.loads((self.folder / 'state.json').read_text())

    def test_true_gap_unknown_same_gap_then_proved_recovery_uses_durable_debounce(self):
        self.fail_delivery = True
        first = self.cycle(NOW, 'CRITICAL', [])
        self.assertIn(KEY, first['pending'])
        self.fail_delivery = False
        before = self.cycle(NOW + 60, 'CRITICAL', [])['funding_gap']
        self.assertEqual(len(self.sent), 1)
        unknown = self.cycle(NOW + 300, 'CRITICAL', [], True)
        self.assertEqual(unknown['funding_gap'], before)
        self.assertEqual(unknown['notified_status'][KEY], 'CRITICAL')
        resumed = self.cycle(NOW + 600, 'CRITICAL', [])['funding_gap']
        self.assertEqual(resumed['confirmed_seconds'], 60)
        self.assertEqual(resumed['started_at'], NOW)
        floats = [(LONG, 'LONG', '3'), (SHORT, 'SHORT', '3')]
        self.cycle(NOW + 660, 'OK', floats)
        self.assertEqual(len(self.sent), 1)
        restored = self.cycle(NOW + 720, 'OK', floats)
        self.assertEqual(restored['funding_gap']['uncovered_eth'], 0)
        self.assertEqual(len(self.sent), 2)
        self.assertIn('[OK]', self.sent[-1])
        self.assertFalse(restored['pending'])
        self.cycle(NOW + 780, 'OK', floats)
        self.assertEqual(len(self.sent), 2)

    def test_valid_floating_unknown_valid_floating_keeps_unknown_distinct_from_a_gap(self):
        floats = [(LONG, 'LONG', '3'), (SHORT, 'SHORT', '3')]
        first = self.cycle(NOW, 'OK', floats)['funding_gap']
        unknown = self.cycle(NOW + 300, 'UNKNOWN', floats, True)
        self.assertEqual(unknown['funding_gap'], first)
        self.assertEqual(self.cycle(NOW + 600, 'OK', floats)['funding_gap']['uncovered_eth'], 0)
        self.cycle(NOW + 660, 'OK', floats)
        self.assertEqual(len(self.sent), 2)
        self.assertIn('[UNKNOWN]', self.sent[0])
        self.assertIn('[OK]', self.sent[1])
        self.assertFalse(any('[CRITICAL]' in message for message in self.sent))
