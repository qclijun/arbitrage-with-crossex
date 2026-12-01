"""Offline unit tests for the review-open skill analyzers and cost/portfolio helpers."""

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OPEN_DIR = str(ROOT / '.agents/skills/review-open')
if OPEN_DIR not in sys.path:
    sys.path.insert(0, OPEN_DIR)

import open_sources  # noqa: E402

HOUR_MS = 3_600_000
DAY_MS = 86_400_000


class ParseObsDealTest(unittest.TestCase):
    def test_matches_salted_hash_by_window_market_and_qty(self):
        t0 = 1_796_138_049_568
        pair = {
            'id': 'fi-test', 'createdAt': t0, 'targetQty': '33950',
            'a': {'contract': 'DERIBIT_FUTURE_DOGE_USDC', 'side': 'BUY'},
            'b': {'contract': 'LIGHTER_FUTURE_DOGE_USDC', 'side': 'SELL'},
        }
        orders = [{'leg': 'A', 'createdAt': t0 + 3162, 'resolvedAt': t0 + 12342}]
        trades = [
            {'symbol': 'DERIBIT_FUTURE_DOGE_USDC', 'createTime': str(t0 + 10996)},
            {'symbol': 'LIGHTER_FUTURE_DOGE_USDC', 'createTime': str(t0 + 12810)},
        ]
        recs = [
            {'run': 'r1', 'seq': 1, 'tick': 1, 'deal': 'OTHER_HASH', 'stage': 'registered', 'leg': 'A',
             'market': 'ETH_PERP', 'quantity': '5', 'utcMs': t0 + 1000, 'monoMs': 1000.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 2, 'tick': 155, 'deal': 'HASHED_TAG', 'stage': 'tick-start',
             'utcMs': t0 + 16, 'monoMs': 1016.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 3, 'tick': 155, 'deal': 'HASHED_TAG', 'stage': 'receipt',
             'operation': 'sdk-leverage-read', 'venue': 'DERIBIT', 'outcome': 'ok',
             'startedMonoMs': 1017.0, 'monoMs': 2885.0, 'utcMs': t0 + 1885, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 4, 'tick': 157, 'deal': 'HASHED_TAG', 'stage': 'registered', 'leg': 'A',
             'market': 'DERIBIT_FUTURE_DOGE_USDC', 'quantity': '33950', 'utcMs': t0 + 3159, 'monoMs': 4159.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 5, 'tick': 162, 'deal': 'HASHED_TAG', 'stage': 'decision',
             'action': 'cancel', 'reasonCode': 'cancel', 'restingSpreadBp': '-0.72',
             'utcMs': t0 + 11687, 'monoMs': 12687.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 6, 'tick': 162, 'deal': 'HASHED_TAG', 'stage': 'receipt',
             'operation': 'sdk-cancel', 'venue': 'DERIBIT', 'outcome': 'unknown', 'httpStatus': 422,
             'startedMonoMs': 12687.0, 'monoMs': 13006.0, 'utcMs': t0 + 12006, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 7, 'tick': 163, 'deal': 'HASHED_TAG', 'stage': 'fill-confirmed', 'leg': 'A',
             'utcMs': t0 + 12348, 'monoMs': 13348.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 8, 'tick': 164, 'deal': 'HASHED_TAG', 'stage': 'tick-end',
             'utcMs': t0 + 14013, 'monoMs': 15013.0, 'evidence': 'COMPLETE'},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            obs_file = Path(tmp) / 'obs-1-r1-1.jsonl'
            obs_file.write_text('\n'.join(json.dumps(r) for r in recs) + '\n')
            out = open_sources.parse_obs_deal(tmp, pair, orders, trades)
            self.assertEqual(out['status'], 'ok')
            self.assertEqual(out['evidence'], 'COMPLETE')
            self.assertEqual(out['timings']['cancel422Count'], 1)
            self.assertAlmostEqual(out['timings']['fillDiscoverySec'], 1.352, places=3)
            self.assertAlmostEqual(out['timings']['oneLegExposureSec'], 1.814, places=3)
            self.assertAlmostEqual(out['timings']['cancelTriggerSpreadBp'], -0.72, places=2)
            self.assertAlmostEqual(out['timings']['totalSec'], 14.013, places=3)

            miss_pair = {**pair, 'createdAt': t0 + 500_000}
            miss = open_sources.parse_obs_deal(tmp, miss_pair, [], [])
            self.assertEqual(miss['status'], 'missing')


class MarketAndCostTest(unittest.TestCase):
    def test_analyze_funding_history_windows_stability_and_regime(self):
        cutoff = 1_796_083_200_000  # aligned 00:00 UTC so 90d covers 90 full UTC days
        start = cutoff - 90 * DAY_MS
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'fh.sqlite'
            con = sqlite3.connect(db)
            con.executescript("""
                CREATE TABLE legs (id INTEGER PRIMARY KEY, venue TEXT, contract_id TEXT, cutoff INTEGER,
                  body TEXT, head TEXT, review TEXT, background TEXT, UNIQUE (venue, contract_id));
                CREATE TABLE records (leg_id INTEGER, settled_at INTEGER, kind TEXT, variant INTEGER,
                  rate TEXT, raw_time INTEGER, time_mapping_evidence TEXT, interval_hours INTEGER, status TEXT,
                  evidence TEXT, first_seen_at INTEGER, confirmed_at INTEGER, confirmed_cutoff INTEGER,
                  restored INTEGER, PRIMARY KEY (leg_id, settled_at, kind, variant)) WITHOUT ROWID;
            """)
            con.execute("INSERT INTO legs VALUES (1,'LIGHTER','DOGE',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (2,'DERIBIT','DOGE_USDC-PERPETUAL',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (3,'BYBIT','DOGEUSDT',?,'',NULL,NULL,NULL)", (cutoff,))
            recs = []
            for h in range(1, 90 * 24 + 1):
                ts = start + h * HOUR_MS
                day_idx = (ts - 1 - start) // DAY_MS
                # Make 2 consecutive negative spread days (days 10-11), rest positive
                lt_r = 0.00012 if day_idx not in (10, 11) else -0.00005
                dr_r = 0.0 if h % 2 == 0 else -0.00002
                recs.append((1, ts, 'regular', 0, str(lt_r), None, None, 1, 'settled', '', ts, ts, cutoff, 0))
                recs.append((2, ts, 'regular', 0, str(dr_r), None, None, 1, 'settled', '', ts, ts, cutoff, 0))
                if h % 8 == 0:
                    recs.append((3, ts, 'regular', 0, '0.00008', None, None, 8, 'settled', '', ts, ts, cutoff, 0))
            con.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", recs)
            con.commit()
            con.close()

            res = open_sources.analyze_funding_history(db, 'LIGHTER', 'DOGE', 'DERIBIT', 'DOGE_USDC-PERPETUAL', cutoff, 'DOGE')
            self.assertEqual(res['status'], 'ok')
            self.assertEqual(res['stability90d']['positiveDays'], 88)
            self.assertEqual(res['stability90d']['totalDays'], 90)
            self.assertEqual(res['stability90d']['maxNegStreak'], 2)
            self.assertGreater(res['windows']['30d'], 90.0)
            self.assertEqual(res['hourlyRegime']['long']['7d']['zero'], 84)
            self.assertTrue(any(p['pair'] == 'DOGE S:LIGHTER L:BYBIT' for p in res['comparisons']))

    def test_analyze_book_samples_vwap_basis_and_close_spread(self):
        t0 = 1_796_138_049_568
        t0_min = t0 // 60_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'bs.sqlite'
            con = sqlite3.connect(db)
            con.execute('CREATE TABLE samples (venue TEXT, base TEXT, minute INTEGER, bids TEXT, asks TEXT, PRIMARY KEY (venue, base, minute)) WITHOUT ROWID')
            for m in range(t0_min - 5, t0_min + 2):
                # Short (LIGHTER): 0.05888 / 0.05890; Long (DERIBIT): 0.05885 / 0.05889
                con.execute("INSERT INTO samples VALUES ('LIGHTER','DOGE',?,?,?)",
                            (m, json.dumps([[0.05888, 20000], [0.05887, 30000]]), json.dumps([[0.05890, 40000]])))
                con.execute("INSERT INTO samples VALUES ('DERIBIT','DOGE',?,?,?)",
                            (m, json.dumps([[0.05885, 50000]]), json.dumps([[0.05889, 50000]])))
            con.commit()
            con.close()
            res = open_sources.analyze_book_samples(db, 'LIGHTER', 'DERIBIT', 'DOGE', 33950, t0)
            self.assertEqual(res['status'], 'ok')
            self.assertEqual(res['matchedMinutes'], 6)
            # Mid basis: LT mid 0.05889 vs DR mid 0.05887 -> +3.397 bp
            self.assertAlmostEqual(res['midBasisBp']['med'], (0.05889 - 0.05887) / 0.05887 * 1e4, places=2)
            # Both-taker close: sell DR bid 0.05885 vs buy LT ask 0.05890 -> -8.489 bp
            self.assertAlmostEqual(res['closeSpreadBp']['bothTaker']['med'], (0.05885 - 0.05890) / 0.05890 * 1e4, places=2)
            # Long-maker close: sell DR ask 0.05889 vs buy LT ask 0.05890 -> -1.698 bp
            self.assertAlmostEqual(res['closeSpreadBp']['longMaker']['med'], (0.05889 - 0.05890) / 0.05890 * 1e4, places=2)

    def test_portfolio_concentration_and_cost_payback(self):
        pos_data = {
            'exposure': [
                {'base': 'DOGE', 'legs': [
                    {'symbol': 'DERIBIT_FUTURE_DOGE_USDC', 'exchange': 'DERIBIT', 'side': 'LONG', 'value': 1000},
                    {'symbol': 'LIGHTER_FUTURE_DOGE_USDC', 'exchange': 'LIGHTER', 'side': 'SHORT', 'value': 1000},
                ]},
                {'base': 'ETH', 'legs': [
                    {'symbol': 'OKX_FUTURE_ETH_USDT', 'exchange': 'OKX', 'side': 'LONG', 'value': 3000},
                    {'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'exchange': 'LIGHTER', 'side': 'SHORT', 'value': 3000},
                ]},
            ],
            'positions': [
                {'symbol': 'DERIBIT_FUTURE_DOGE_USDC', 'initialMargin': '50', 'maintenanceMargin': '20'},
                {'symbol': 'LIGHTER_FUTURE_DOGE_USDC', 'initialMargin': '75', 'maintenanceMargin': '40'},
                {'symbol': 'OKX_FUTURE_ETH_USDT', 'initialMargin': '125', 'maintenanceMargin': '50'},
                {'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'initialMargin': '150', 'maintenanceMargin': '90'},
            ],
        }
        pf = open_sources.summarize_portfolio_concentration(pos_data)
        self.assertAlmostEqual(pf['totalSingleSideNotional'], 4000.0)
        self.assertAlmostEqual(pf['totalIM'], 400.0)
        self.assertAlmostEqual(pf['byVenue'][0]['shortPct'], 100.0)

        pair = {
            'a': {'contract': 'DERIBIT_FUTURE_DOGE_USDC', 'side': 'BUY'},
            'b': {'contract': 'LIGHTER_FUTURE_DOGE_USDC', 'side': 'SELL'},
            'targetQty': '33950', 'limitPrice': '0.05887', 'entryFloorBp': '0.85',
            'reportJson': json.dumps({'aFilled': '33950', 'aAvgFill': '0.05887', 'bAvgFill': '0.05885868', 'actualEntrySpreadBp': '-1.92'}),
        }
        orders = [
            {'leg': 'A', 'kind': 'maker', 'venueOrderId': '111', 'clientId': 'A1'},
            {'leg': 'B', 'kind': 'taker', 'venueOrderId': '222', 'clientId': 'B1'},
        ]
        trades = [
            {'orderId': '111', 'text': 'A1', 'fee': '0.3598'},
            {'orderId': '222', 'text': 'B1', 'fee': '0.8393'},
        ]
        intent_content = {
            'entrySpreadBp': '2.85', 'holdDays': '30',
            'fees': {'short': {'maker': '0.00018', 'taker': '0.00042'}, 'long': {'maker': '0.00018', 'taker': '0.00042'}},
            'amounts': {'normalOneTime': '4.16', 'daily': '0.52'},
        }
        cost = open_sources.compute_cost_and_payback(
            pair, orders, intent_content, trades,
            {'closeSpreadBp': {'bothTaker': {'med': -8.34}, 'longMaker': {'med': -2.26}, 'shortMaker': {'med': -3.70}}},
            {'windows': {'1d': 9.08, '7d': 6.42, '30d': 9.47, '90d': 8.43}, 'stability90d': {'medianDailyApr': 9.64}},
        )
        self.assertEqual(cost['feeSource'], 'trades')
        self.assertAlmostEqual(cost['openFeeTotal'], 1.1991, places=4)
        self.assertGreater(cost['roundTripBothTakerUsd'], cost['roundTripMakerExitUsd'])
        s7 = next(s for s in cost['scenarios'] if s['label'] == '7d')
        self.assertLess(s7['paybackMakerExitDays'], s7['paybackBothTakerDays'])


if __name__ == '__main__':
    unittest.main()
