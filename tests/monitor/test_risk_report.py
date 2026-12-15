import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from risk_monitor import producer_scope
from risk_report import carry_equity, main, sanitize


class ReadOnlyRiskReportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp.name)
        self.root = '0x' + 'a' * 40
        self.config = {'root': self.root, 'state_dir': str(self.folder),
                       'observations_file': str(self.folder / 'observations.json'),
                       'token_file': str(self.folder / 'token')}
        self.config_path = self.folder / 'config.json'
        self.config_path.write_text(json.dumps(self.config))
        (self.folder / 'token').write_text('private-api-token-fixture')
        self.prior = {'gate.mm_health_ratio': {'status': 'CRITICAL', 'criticalMetrics': ['gate.mm_health_ratio']}}
        (self.folder / 'state.json').write_text(json.dumps({'shared_risk_state': self.prior}))
        scope = producer_scope(self.config, {'account': {'userId': 'private-user'}})
        self.report = {'version': 1, 'observedAt': time.time(), 'complete': True, 'state': {}, 'errors': {},
            'scope': {'credentialId': 'private-install-id', 'address': self.root, 'accountId': 0, 'pool': 'ETH-cross'},
            'configuration': {'configId': scope['config_id'], 'stateDir': str(self.folder),
                              'observationsFile': str(self.folder / 'observations.json')},
            'collection': {'account': {'userId': 'private-user'}},
            'checks': [{'id': 'gate.mm_health_ratio', 'label': 'Gate 保证金', 'status': 'OK', 'reason': '',
                'recommendedAction': '检查缓冲', 'metrics': {'gate.mm_health_ratio': {'value': 4.4, 'unit': 'ratio',
                    'observedAt': time.time(), 'ttlSeconds': 3600, 'complete': True, 'source': 'fixture ' + self.root}}}]}

    def tearDown(self):
        self.temp.cleanup()

    def response(self):
        return {'ok': True, 'meta': {'credentialId': 'private-install-id'}, 'data': self.report}

    def invoke(self, json_output=False, extra_args=None):
        out = io.StringIO()
        with patch('risk_monitor.request_json', return_value=self.response()) as request, \
                patch('risk_monitor.save', side_effect=AssertionError('State write')), \
                patch('risk_monitor.telegram', side_effect=AssertionError('Notification')), \
                contextlib.redirect_stdout(out):
            code = main(['--config', str(self.config_path)] + (['--json'] if json_output else []) + (extra_args or []))
        return code, out.getvalue(), request

    def add_equity(self):
        self.report['checks'][0]['metrics'].update({
            'gate.equity_usd': {'value': 9644.9801234, 'unit': 'USD', 'complete': True},
            'boros.equity_usd': {'value': 456.7920001, 'unit': 'USD', 'complete': True},
        })

    def test_shared_evidence_diagnostics_remain_visible_read_only(self):
        self.report['version'] = 2
        evidence = {'known': False, 'evaluatedAt': self.report['observedAt'], 'maxAgeSeconds': 12,
                    'positions': {'observedAt': 1, 'ageSeconds': 20},
                    'slices': {'observedAt': 2, 'ageSeconds': 19}, 'reasons': ['positions: older than 12 seconds']}
        diagnostics = {'completedAt': self.report['observedAt'], 'sources': {'positions': [
            {'startedAt': 1, 'completedAt': 2, 'durationMs': 1000, 'result': 'error', 'observedAt': None, 'ageSeconds': None, 'stages': {'boros': 800}}]}}
        self.report['collection'].update({'fundingApplicability': None, 'fundingEvidence': evidence})
        self.report['diagnostics'] = diagnostics
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}
        _, output, _ = self.invoke(True)
        result = json.loads(output)
        self.assertEqual(result['fundingEvidence'], evidence)
        self.assertEqual(result['diagnostics'], diagnostics)
        self.assertEqual({p.name: p.read_bytes() for p in self.folder.iterdir()}, before)

    def test_expired_positions_are_visible_without_an_alert(self):
        self.report['checks'].append({'id': 'hedge.maturity_match', 'label': 'Boros到期持仓', 'status': 'OK',
            'reason': '', 'recommendedAction': '核对结算', 'metrics': {'hedge.maturity_match': {
                'value': True, 'unit': 'bool', 'observedAt': time.time(), 'ttlSeconds': 3600, 'complete': True,
                'source': 'fixture', 'details': [{'label': 'ETH OKX #198 LONG', 'value': '0.0008313',
                    'unit': 'ETH', 'reason': '到期 2026-10-30T00:00:00.000Z；名义价值 1.85 USD'}]}}})
        code, output, _ = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn('ETH OKX #198 LONG', output)
        self.assertIn('2026-10-30T00:00:00.000Z', output)
        self.assertIn('0.0008313 ETH', output)
        self.assertIn('1.85 USD', output)

    def test_wallet_borrowing_shows_estimated_daily_interest(self):
        self.report['checks'].append({'id': 'gate.liability_usdt', 'label': '2. 钱包借款', 'status': 'WARNING',
            'reason': 'gate.liability_usdt gt 0', 'recommendedAction': '检查Rebalance或补资金', 'metrics': {
                'gate.liability_usdt': {'value': 9427.31, 'unit': 'USDT', 'complete': True},
                'gate.liability_usdc': {'value': 1215.84, 'unit': 'USDC', 'complete': True},
                'gate.interest_daily_usd': {'value': 1.2345, 'unit': 'USD/day', 'complete': True}}})
        _, output, _ = self.invoke()
        self.assertIn('| 预估每日利息 | 1.2345 USD/day | WARNING |', output)
        # An unavailable estimate stays UNKNOWN, never a fabricated zero.
        self.report['checks'][-1]['metrics']['gate.interest_daily_usd'].update({'value': None, 'complete': False})
        _, output, _ = self.invoke()
        self.assertIn('| 预估每日利息 | UNKNOWN USD/day | WARNING |', output)

    def test_single_fresh_get_preserves_critical_history_and_all_files(self):
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}
        code, output, request = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn('风险总结：**OK**', output)
        self.assertIn('4.4 ratio', output)
        self.assertEqual(request.call_count, 1)
        url = urlsplit(request.call_args.args[0])
        self.assertEqual((url.hostname, url.path), ('localhost', '/api/risk/report'))
        query = parse_qs(url.query)
        self.assertEqual(query['fresh'], ['1'])
        self.assertEqual(json.loads(query['previous'][0])['state'], self.prior)
        self.assertEqual({p.name: p.read_bytes() for p in self.folder.iterdir()}, before)

    def test_current_terminal_report_version_is_read(self):
        self.report['version'] = 2
        self.report['collection']['fundingApplicability'] = []
        code, output, _ = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn('风险总结：**OK**', output)

    def test_json_excludes_account_wallet_install_identity_and_credentials(self):
        code, output, _ = self.invoke(True)
        self.assertEqual(code, 0)
        for secret in [self.root, 'private-user', 'private-install-id', 'private-api-token-fixture']:
            self.assertNotIn(secret, output)
        data = json.loads(output)
        self.assertNotIn('collection', data)
        self.assertNotIn('scope', data)
        self.assertEqual(data['counts']['OK'], 1)

    def test_unknown_and_partial_coverage_cannot_be_reported_as_safe(self):
        self.report['checks'][0]['status'] = 'UNKNOWN'
        self.report['checks'][0]['metrics']['gate.mm_health_ratio']['value'] = None
        code, output, _ = self.invoke(True)
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(output)['status'], 'UNKNOWN')
        self.report['checks'][0]['status'] = 'OK'
        self.report['complete'] = False
        self.assertEqual(sanitize(self.report)['status'], 'UNKNOWN')

    def test_account_scope_na_and_pool_details_are_read_only_and_sanitized(self):
        self.report['scope']['pool'] = 'account'
        self.report['checks'].append({'id': 'boros.settlement_net_24h_eth', 'label': '净流入', 'status': 'OK',
            'reason': '', 'metrics': {
                'boros.settlement_net_24h_usd': {'value': 3, 'unit': 'USD/24h', 'complete': True,
                    'details': [{'label': 'ETH cross ' + self.root, 'value': .001, 'unit': 'ETH/24h'}]},
                'boros.buffer_runway_days': {'value': None, 'unit': 'days', 'complete': True, 'applicability': 'NA',
                    'details': [{'label': 'ETH cross', 'value': 'NA', 'unit': 'days'}]}}})
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}
        code, output, _ = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn('NA days', output)
        self.assertIn('净流入', output)
        self.assertNotIn(self.root, output)
        self.assertEqual({p.name: p.read_bytes() for p in self.folder.iterdir()}, before)

    def test_boros_market_account_redacts_subaccount_suffix_in_json(self):
        market_account = self.root + '000002000123'
        self.report['checks'][0]['metrics']['gate.mm_health_ratio']['source'] = market_account
        code, output, _ = self.invoke(True)
        self.assertEqual(code, 0)
        self.assertNotIn(market_account, output)
        self.assertNotIn(market_account[42:], output)

    def test_pool_name_is_a_category_not_a_secret(self):
        self.report['scope']['pool'] = 'account'
        self.report['checks'][0]['metrics']['gate.mm_health_ratio']['source'] = '/account/interest: daily estimate'
        code, output, _ = self.invoke(True)
        self.assertEqual(code, 0)
        self.assertIn('/account/interest', output)
        self.assertNotIn(self.root, output)
        self.assertNotIn('private-install-id', output)

    def test_carry_uses_exact_equity_from_the_same_report(self):
        self.add_equity()
        expected = 9644.9801234 + 456.7920001
        completed = subprocess.CompletedProcess([], 0, stdout='carry output\n', stderr='')
        out = io.StringIO()
        with patch('risk_monitor.request_json', return_value=self.response()), \
                patch('risk_report.subprocess.run', return_value=completed) as run, \
                contextlib.redirect_stdout(out):
            code = main(['--config', str(self.config_path), '--carry'])
        self.assertEqual(code, 0)
        command = run.call_args.args[0]
        self.assertEqual(command[:4], ['yarn', '-s', 'attribute:carry', '--equity'])
        self.assertEqual(float(command[4]), expected)
        self.assertIn('carry output', out.getvalue())

    def test_carry_omits_annualization_when_equity_is_not_complete(self):
        self.add_equity()
        self.report['complete'] = False
        self.assertIsNone(carry_equity(sanitize(self.report)))
        completed = subprocess.CompletedProcess([], 0, stdout='absolute carry only\n', stderr='')
        out = io.StringIO()
        with patch('risk_monitor.request_json', return_value=self.response()), \
                patch('risk_report.subprocess.run', return_value=completed) as run, \
                contextlib.redirect_stdout(out):
            code = main(['--config', str(self.config_path), '--carry'])
        self.assertEqual(code, 2)
        self.assertEqual(run.call_args.args[0], ['yarn', '-s', 'attribute:carry'])
        self.assertIn('不计算权益年化', out.getvalue())

    def test_successful_diagnostics_are_opt_in_but_errors_remain_visible(self):
        self.report['diagnostics'] = {'completedAt': self.report['observedAt'], 'sources': {
            'account': [{'durationMs': 10, 'result': 'ok', 'ageSeconds': 1}],
            'positions': [{'durationMs': 20, 'result': 'error', 'ageSeconds': None}],
        }}
        _, output, _ = self.invoke()
        self.assertNotIn('来源 account', output)
        self.assertIn('来源 positions', output)
        _, verbose, _ = self.invoke(extra_args=['--diagnostics'])
        self.assertIn('来源 account', verbose)
        self.assertIn('采集完成时间', verbose)

    def test_expired_response_or_corrupt_state_fails_closed_without_writing(self):
        self.report['observedAt'] = time.time() - 121
        code, output, _ = self.invoke(True)
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(output)['status'], 'UNKNOWN')
        (self.folder / 'state.json').write_text('corrupt private-api-token-fixture')
        code, output, request = self.invoke(True)
        self.assertEqual(code, 1)
        self.assertFalse(request.called)
        self.assertNotIn('private-api-token-fixture', output)


if __name__ == '__main__':
    unittest.main()
