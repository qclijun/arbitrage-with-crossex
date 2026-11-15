import contextlib
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import risk_sample

ROW = {'value': 1.25, 'unit': 'USD/day', 'complete': True, 'reason': None, 'source': '/account/interest',
       'check': 'gate.liability_usdt', 'status': 'WARNING', 'observedAt': 1794770000.0}


class RiskSampleTest(unittest.TestCase):
    def run_main(self, argv, sample):
        output = io.StringIO()
        with patch.object(risk_sample, 'sample_metric', sample), contextlib.redirect_stdout(output):
            code = risk_sample.main(argv)
        return code, output.getvalue()

    def test_all_complete_samples_exit_zero_with_one_value(self):
        code, output = self.run_main(['--metric', 'gate.interest_daily_usd', '--count', '3', '--interval', '0'],
                                     lambda _config, _metric: dict(ROW))
        self.assertEqual(code, 0)
        self.assertIn('complete 3/3', output)
        self.assertIn('1.25', output)

    def test_a_minority_gap_exits_two_and_counts_each_reason(self):
        calls = []

        def sample(_config, _metric):
            calls.append(1)
            if len(calls) == 2:
                return {**ROW, 'value': None, 'complete': False,
                        'reason': 'Debt/rate buckets missing, invalid or inconsistent'}
            return dict(ROW)

        code, output = self.run_main(['--metric', 'gate.interest_daily_usd', '--count', '4', '--interval', '0'], sample)
        self.assertEqual(code, 2)
        self.assertIn('complete 3/4，incomplete 1', output)
        self.assertIn('1 次 incomplete：Debt/rate buckets', output)
        self.assertIn('竞态', output)

    def test_every_sample_failing_is_a_query_failure_not_a_race(self):
        def sample(_config, _metric):
            raise OSError('terminal unreachable')

        code, output = self.run_main(['--metric', 'gate.interest_daily_usd', '--count', '2', '--interval', '0'], sample)
        self.assertEqual(code, 1)
        self.assertIn('查询失败', output)
        self.assertNotIn('竞态', output)

    def test_an_absent_metric_fails_closed_instead_of_reading_zero(self):
        def sample(_config, metric):
            raise ValueError(f'metric {metric} is absent from the shared report')

        code, output = self.run_main(['--metric', 'gate.nope', '--count', '1', '--interval', '0'], sample)
        self.assertEqual(code, 1)
        self.assertIn('absent from the shared report', output)

    def test_json_mode_keeps_the_raw_samples(self):
        output = io.StringIO()
        with patch.object(risk_sample, 'sample_metric', lambda _config, _metric: dict(ROW)), \
                contextlib.redirect_stdout(output):
            code = risk_sample.main(['--metric', 'gate.interest_daily_usd', '--count', '1', '--interval', '0', '--json'])
        self.assertEqual(code, 0)
        data = json.loads(output.getvalue())
        self.assertEqual(data['metric'], 'gate.interest_daily_usd')
        self.assertEqual(data['samples'][0]['value'], 1.25)
        self.assertEqual(data['samples'][0]['check'], 'gate.liability_usdt')


if __name__ == '__main__':
    unittest.main()
