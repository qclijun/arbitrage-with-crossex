"""Three-leg Spread plans beside four-leg singles (ADR 0002). Synthetic data only."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from opportunity_support import ScanCase  # noqa: E402


class SpreadScreeningTest(ScanCase):
    def test_three_leg_spread_is_screened_beside_its_four_leg_singles(self):
        for side in ('SHORT', 'LONG'):
            with self.subTest(side=side):
                code, report = self.spread_scan(side=side)
                self.assertEqual(code, 0, report['excluded'])
                spread, singles = report['candidates']
                self.assertEqual((spread['plan'], singles['plan']), ('spread', 'singles'))
                self.assertEqual((spread['shortLeg']['marketId'], spread['longLeg']['marketId']), (9, 9))
                self.assertEqual(spread['shortLeg']['crossexVenue'], 'okx' if side == 'SHORT' else 'binance')
                self.assertEqual(spread['capital']['borosSpreadImUsd'], 50)
                self.assertNotIn('borosShortImUsd', spread['capital'])
                self.assertEqual(spread['oiUsd'], [50000])
                self.assertEqual(spread['roll']['status'], 'VALID')
                self.assertIn('spread market 9', self.md)

    def test_three_leg_spread_without_its_book_row_or_matching_perps_is_unknown(self):
        cases = {'no row': dict(row=False), 'venue': None, 'capital': None}
        for kind, kw in cases.items():
            with self.subTest(kind=kind):
                close = self.with_spread_beside(self.current_response(), **(kw or {}))
                pair = close['data']['groups'][0]['pairs'][1]
                if kind == 'venue':
                    pair['borosLegs'][0]['spreadVenues'] = ['okx', 'gate']
                elif kind == 'capital':
                    pair['capital']['borosIms'][0]['marketId'] = 1
                code, report = self.run_scan(close, self.with_spread_beside(self.current_response('roll')))
                self.assertEqual(code, 2)
                self.assertEqual([row['plan'] for row in report['candidates']], ['singles'])
                self.assertEqual(report['excluded'][0]['status'], 'UNKNOWN')

    def test_missing_spread_perp_symbol_evidence_only_blocks_that_spread(self):
        envelopes = []
        for mode in ('close', 'roll'):
            envelope = self.with_spread_beside(self.current_response(mode))
            group = envelope['data']['groups'][0]
            group['pairs'][1]['longLeg']['crossexSymbol'] = None
            group['warnings'] = ['No live CrossEx binance symbol']
            group['warningEvidence'] = [dict(code='missing-perp-symbol', marketId=9)]
            envelopes.append(envelope)
        code, report = self.run_scan(*envelopes)
        self.assertEqual([row['plan'] for row in report['candidates']], ['singles'])
        self.assertIn('selected market lacks a confirmed CrossEx perpetual contract', report['excluded'][0]['reasons'])
        self.assertEqual(code, 2)


if __name__ == '__main__':
    unittest.main()
