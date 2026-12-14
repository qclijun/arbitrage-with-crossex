"""Per-leg audit fields and --out for review-floating-spreads; offline, mocked reads."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from review_spreads_harness import position, run_report  # noqa: E402


class LegsReportTest(unittest.TestCase):
    def test_json_carries_per_leg_contract_quote_and_source(self):
        # A later prediction-vs-settled audit needs the exact held contract per
        # leg (BTCUSDC settles differently from BTCUSDT) and where each `now`
        # quote came from — the pair-level `now` alone cannot reconstruct it.
        slices = [{'id': 'fs-usdc', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        page_rows = [{'underlying': 'BTC', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_BTC_USDT', 'apr': 0.05}]}]
        _, report = run_report(slices, positions, [], page_rows=page_rows, current_value=0.02)
        legs = {leg['venue']: leg for leg in report['floating'][0]['legs']}
        self.assertEqual(legs['BINANCE']['contract'], 'BTCUSDC')
        self.assertEqual(legs['BINANCE']['quote'], 'USDC')
        self.assertEqual(legs['BINANCE']['nowApr'], 0.02)
        self.assertEqual(legs['BINANCE']['nowSource'], 'direct')
        self.assertEqual(legs['HYPERLIQUID']['contract'], 'BTC')
        self.assertEqual(legs['HYPERLIQUID']['nowSource'], 'page')
        self.assertEqual(legs['HYPERLIQUID']['side'], 'short')

    def test_multiple_held_quotes_leave_the_leg_contract_unknown(self):
        slices = [
            {'id': 'fs-t', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
                {'contract': 'BINANCE_FUTURE_BTC_USDT', 'side': 'long', 'qty': '0.1224'}]},
            {'id': 'fs-c', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
                {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'}]},
        ]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.2448),
                     position('BINANCE_FUTURE_BTC_USDT', 0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        page_rows = [{'underlying': 'BTC', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_BTC_USDT', 'apr': 0.05}]}]
        _, report = run_report(slices, positions, [], page_rows=page_rows, current_value=0.02)
        legs = {leg['venue']: leg for leg in report['floating'][0]['legs']}
        self.assertIsNone(legs['BINANCE']['quote'])
        self.assertEqual(legs['BINANCE']['heldQuotes'], ['USDC', 'USDT'])
        self.assertIsNone(legs['BINANCE']['contract'])
        self.assertIsNone(legs['BINANCE']['nowApr'])

    def test_out_writes_the_same_json_payload(self):
        slices = [{'id': 'fs-usdc', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        with tempfile.TemporaryDirectory() as tmp:
            out = str(Path(tmp) / 'nested' / 'report.json')
            _, report = run_report(slices, positions, [], current_value=0.02,
                                   argv=('--json', '--out', out))
            written = json.loads(Path(out).read_text())
        self.assertEqual(written['floating'], report['floating'])
        self.assertEqual(written['asOf'], report['asOf'])


if __name__ == '__main__':
    unittest.main()
