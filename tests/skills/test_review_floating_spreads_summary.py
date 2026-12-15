"""Floating summary-row checks for review-floating-spreads; offline, mocked reads."""
import contextlib
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from review_spreads_harness import position, run_report  # noqa: E402
import spreads_text  # noqa: E402


class FloatingSummaryTest(unittest.TestCase):
    def test_totals_sum_money_and_weight_spreads(self):
        # Two floating pairs: BTC now +5% on 0.1224 (notional 9792), ETH now +8% on
        # 0.2448 (notional 19584). Weighted now must be 7.0 (not the simple mean 6.5),
        # and now USD/day must be the per-row sum.
        slices = [
            {'id': 'fs-btc', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
                {'contract': 'BINANCE_FUTURE_BTC_USDT', 'side': 'long', 'qty': '0.1224'}]},
            {'id': 'fs-eth', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_ETH_USDC', 'side': 'short', 'qty': '0.2448'},
                {'contract': 'BYBIT_FUTURE_ETH_USDT', 'side': 'long', 'qty': '0.2448'}]},
        ]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDT', 0.1224),
                     position('HYPERLIQUID_FUTURE_ETH_USDC', -0.2448),
                     position('BYBIT_FUTURE_ETH_USDT', 0.2448)]
        page_rows = [
            {'underlying': 'BTC', 'venues': [
                {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10},
                {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_BTC_USDT', 'apr': 0.05}]},
            {'underlying': 'ETH', 'venues': [
                {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_ETH_USDC', 'apr': 0.10},
                {'venue': 'BYBIT', 'symbol': 'BYBIT_FUTURE_ETH_USDT', 'apr': 0.02}]},
        ]
        _, report = run_report(slices, positions, [], page_rows=page_rows)
        totals = report['totals']['floating']
        self.assertAlmostEqual(totals['notional'], 9792 + 19584)
        self.assertAlmostEqual(totals['now'], 7.0)
        self.assertAlmostEqual(totals['dailyUsd']['now'],
                                (9792 * 5 + 19584 * 8) / 100 / 365)

    def test_text_table_summary_row_sums_money_and_weights_spreads(self):
        def row(base, short, long_, notional, now, w24, w168, w720):
            return {'base': base, 'short': short, 'long': long_, 'notional': notional,
                    'now': now, 'windows': {'24': w24, '168': w168, '720': w720}, 'notes': []}
        floating = [row('BTC', 'HYPERLIQUID', 'BINANCE', 10_000, 10.0, 8.0, 6.0, 4.0),
                    row('ETH', 'LIGHTER', 'OKX', 30_000, -5.0, 4.0, 2.0, 1.0)]
        coverage = {k: {'pricedRows': 2, 'rows': 2, 'pricedNotional': 40_000,
                        'totalNotional': 40_000} for k in ('now', '24', '168', '720')}
        payload = {'asOf': 1_795_996_800_000, 'address': None, 'locked': [], 'floating': floating,
                   'totals': {'locked': {'notional': 0, 'locked': None,
                                         'coverage': {'locked': {'pricedRows': 0, 'rows': 0,
                                                              'pricedNotional': 0, 'totalNotional': 0}}},
                              'floating': {'notional': 40_000, 'now': -1.25, '24': 5.0,
                                           '168': 3.0, '720': 1.75, 'coverage': coverage}},
                   'gaps': [], 'warnings': []}
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            spreads_text.print_tables(payload, [24, 168, 720])
        lines = out.getvalue().splitlines()
        self.assertTrue(any('+2.74' in ln for ln in lines))   # 10000 x 10% / 365
        self.assertTrue(any('-4.11' in ln for ln in lines))   # 30000 x -5% / 365
        summary = [ln for ln in lines if ln.startswith('汇总/加权')]
        self.assertEqual(len(summary), 1)
        self.assertIn('40,000', summary[0])    # notional: sum
        self.assertIn('-1.25%', summary[0])    # now: notional-weighted
        self.assertIn('+5.00%', summary[0])    # 24h: notional-weighted
        self.assertIn('-1.37', summary[0])     # now USD/day: per-row sum (2.74 - 4.11)


if __name__ == '__main__':
    unittest.main()
