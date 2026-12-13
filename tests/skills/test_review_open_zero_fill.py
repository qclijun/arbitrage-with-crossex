"""Offline unit tests for 0-fill deal review-open handling and fractional qty output."""

import io
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
OPEN_DIR = str(ROOT / '.agents/skills/review-open')
if OPEN_DIR not in sys.path:
    sys.path.insert(0, OPEN_DIR)

import collect_open  # noqa: E402
import market_sources  # noqa: E402
import open_sources  # noqa: E402


class ZeroFillOpenReviewTest(unittest.TestCase):
    def test_zero_fill_deal_avoids_vwap_div_by_zero_and_prints_fractional_qty(self):
        self.assertIsNone(market_sources._vwap([[47983.7, 0.26]], 0))
        t0 = 1_797_132_371_882
        t0_min = t0 // 60_000
        with tempfile.TemporaryDirectory() as tmp:
            bs_db = Path(tmp) / 'bs.sqlite'
            con = sqlite3.connect(bs_db)
            con.execute(
                'CREATE TABLE samples (venue TEXT, base TEXT, quote TEXT, minute INTEGER, bids TEXT, asks TEXT, '
                'PRIMARY KEY (venue, base, quote, minute)) WITHOUT ROWID'
            )
            for m in range(t0_min - 2, t0_min + 2):
                con.execute(
                    "INSERT INTO samples VALUES ('LIGHTER','BTC','USDC',?,?,?)",
                    (m, json.dumps([[47983.7, 0.26]]), json.dumps([[47985.8, 0.05]])),
                )
                con.execute(
                    "INSERT INTO samples VALUES ('DERIBIT','BTC','USDC',?,?,?)",
                    (m, json.dumps([[47973.1, 0.55]]), json.dumps([[47973.2, 0.50]])),
                )
            con.commit()
            con.close()

            zero_res = open_sources.analyze_book_samples(bs_db, 'LIGHTER', 'DERIBIT', 'BTC', 0, t0,
                                                         short_quote='USDC', long_quote='USDC')
            self.assertEqual(zero_res['status'], 'ok')
            self.assertIsNone(zero_res['openSpreadBp']['shortMaker']['med'])

            deal = {
                'pair': {
                    'id': 'fi-zero-btc',
                    'purpose': 'funding-two-leg',
                    'purposeContext': json.dumps({'intentId': 'zero-btc', 'candidateId': 'cand-btc'}),
                    'a': {'contract': 'LIGHTER_FUTURE_BTC_USDC', 'side': 'SELL'},
                    'b': {'contract': 'DERIBIT_FUTURE_BTC_USDC', 'side': 'BUY'},
                    'targetQty': '0.0416',
                    'limitPrice': '47985.5',
                    'entryFloorBp': '0.31',
                    'mode': 'DONE',
                    'createdAt': t0,
                    'reportJson': json.dumps({
                        'aFilled': '0',
                        'bFilled': '0',
                        'unhedged': '0',
                        'reason': 'stopped (unacquired residual 0.0416 — not filled before the stop)',
                        'aAvgFill': None,
                        'bAvgFill': None,
                        'actualEntrySpreadBp': None,
                    }),
                },
                'orders': [{'leg': 'A', 'kind': 'maker', 'clientId': 't0A1', 'venueOrderId': '1',
                            'state': 'CLOSED', 'cumQty': '0', 'closeReason': 'cancelled'}],
            }
            intent = {
                'content': {
                    'entrySpreadBp': '1.77',
                    'holdDays': '30',
                    'fees': {'short': {'maker': '0.00018', 'taker': '0.00042'}, 'long': {'maker': '0.00018', 'taker': '0.00042'}},
                    'legs': {'short': {'contractId': 'BTC', 'margin': '39.92'}, 'long': {'contractId': 'BTC_USDC-PERPETUAL', 'margin': '49.9'}},
                    'amounts': {'normalOneTime': '2.91', 'daily': '0.5'},
                },
            }

            def fake_api(path):
                if path.startswith('/api/deals'):
                    return [deal]
                if path == '/api/funding/intents/zero-btc':
                    return intent
                if path == '/api/trades':
                    return []
                if path.startswith('/api/funding/opportunities'):
                    return {
                        'snapshotId': 'snap',
                        'candidateCount': 0,
                        'matched': 0,
                        'rankedCount': 0,
                        'offset': 0,
                        'limit': 50,
                        'rows': [],
                    }
                if path == '/api/positions':
                    return {'exposure': [], 'positions': []}
                raise AssertionError(f'unexpected api path: {path}')

            with mock.patch.object(collect_open, 'api', side_effect=fake_api), \
                 mock.patch.object(collect_open, 'parse_obs_deal', return_value={'status': 'missing', 'reason': 'none'}), \
                 mock.patch.object(collect_open, 'analyze_funding_history', return_value={'status': 'missing', 'reason': 'none'}), \
                 mock.patch.object(collect_open, 'analyze_book_samples',
                                   side_effect=lambda _p, *a, **kw: open_sources.analyze_book_samples(bs_db, *a, **kw)):
                out = collect_open.collect_report(deal_id='fi-zero-btc', with_risk=False)
            self.assertAlmostEqual(out['qty'], 0.0416)
            self.assertEqual(out['opportunities']['rankedCount'], 0)
            self.assertEqual(out['opportunities']['top5'], [])
            self.assertEqual(out['bookSamples']['status'], 'ok')
            self.assertIsNotNone(out['bookSamples']['openSpreadBp']['shortMaker']['med'])
            buf = io.StringIO()
            with redirect_stdout(buf):
                collect_open.print_human(out)
            printed = buf.getvalue()
            self.assertIn('qty=0.0416 ', printed)
            self.assertIn('Cost (none-unfilled): openFee=0.0000', printed)


if __name__ == '__main__':
    unittest.main()
