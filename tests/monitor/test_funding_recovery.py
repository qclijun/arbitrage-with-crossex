"""Funding history survives uncertain service cycles without claiming continuity."""
import contextlib
import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_funding_applicability import collection
from test_shared_report import ADDRESS, NOW, response
from risk_monitor import main


class FundingRecoveryTest(unittest.TestCase):
    def test_partial_failed_and_false_complete_cycles_preserve_history(self):
        for failure in ('partial', 'transport', 'malformed', 'false-complete'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                token = folder / 'api-token'; token.write_text('synthetic-token')
                config = {'root': ADDRESS, 'token_file': str(token), 'state_dir': directory}
                path = folder / 'config.json'; path.write_text(json.dumps(config))

                def run(at, mode='valid'):
                    envelope = response(config)
                    report = envelope['data']
                    report.update({'version': 2, 'observedAt': at})
                    report['collection'].update(collection())
                    report['collection']['fundingApplicability'] = []
                    if mode == 'partial':
                        report['complete'] = False
                    if mode == 'false-complete':
                        report['collection']['fundingApplicability'] = None
                    if mode == 'malformed':
                        report['observedAt'] = 'invalid'
                    with patch('sys.argv', ['risk_monitor.py', '--config', str(path), '--json']), \
                            patch('risk_monitor.request_json', side_effect=RuntimeError('offline') if mode == 'transport' else None,
                                  return_value=envelope), patch('risk_monitor.time.time', return_value=at), \
                            contextlib.redirect_stdout(io.StringIO()):
                        main()
                    return json.loads((folder / 'state.json').read_text())

                before = run(NOW)['funding_gap']
                interrupted = run(NOW + 300, failure)
                self.assertEqual(interrupted['funding_gap'], before)
                self.assertEqual(interrupted['funding_gap_interrupted_at'], NOW + 300)
                resumed = run(NOW + 600)['funding_gap']
                self.assertEqual(resumed['fingerprint'], before['fingerprint'])
                self.assertEqual(resumed['started_at'], NOW)
                self.assertEqual(resumed['confirmed_seconds'], 0)
