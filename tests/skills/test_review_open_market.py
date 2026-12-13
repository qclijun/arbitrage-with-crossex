"""Offline unit tests for review-open market, funding cadence, cost and portfolio helpers."""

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

HOUR_MS = 3_600_000
DAY_MS = 86_400_000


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

    def test_analyze_book_samples_reads_the_legs_own_quote(self):
        t0 = 1_796_138_049_568
        t0_min = t0 // 60_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'bs.sqlite'
            con = sqlite3.connect(db)
            con.execute('CREATE TABLE samples (venue TEXT, base TEXT, quote TEXT, minute INTEGER, bids TEXT, asks TEXT, '
                        'PRIMARY KEY (venue, base, quote, minute)) WITHOUT ROWID')
            for m in range(t0_min - 5, t0_min + 2):
                con.execute("INSERT INTO samples VALUES ('HYPERLIQUID','BTC','USDC',?,?,?)",
                            (m, json.dumps([[100.0, 5]]), json.dumps([[100.2, 5]])))
                con.execute("INSERT INTO samples VALUES ('BINANCE','BTC','USDT',?,?,?)",
                            (m, json.dumps([[90.0, 5]]), json.dumps([[90.2, 5]])))
                con.execute("INSERT INTO samples VALUES ('BINANCE','BTC','USDC',?,?,?)",
                            (m, json.dumps([[99.9, 5]]), json.dumps([[100.1, 5]])))
            con.commit()
            con.close()
            res = open_sources.analyze_book_samples(db, 'HYPERLIQUID', 'BINANCE', 'BTC', 1, t0,
                                                    short_quote='USDC', long_quote='USDC')
            self.assertEqual(res['status'], 'ok')
            self.assertAlmostEqual(res['midBasisBp']['med'], (100.1 - 100.0) / 100.0 * 1e4, places=2)
            usdt = open_sources.analyze_book_samples(db, 'HYPERLIQUID', 'BINANCE', 'BTC', 1, t0)
            self.assertAlmostEqual(usdt['midBasisBp']['med'], (100.1 - 90.1) / 90.1 * 1e4, places=2)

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

    def test_leg_regime_and_pair_metrics_respect_8h_4h_and_cadence_switch(self):
        cutoff = 1_796_083_200_000
        days = 10
        start = cutoff - days * DAY_MS
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'fh_cadence.sqlite'
            con = sqlite3.connect(db)
            con.executescript("""
                CREATE TABLE legs (id INTEGER PRIMARY KEY, venue TEXT, contract_id TEXT, cutoff INTEGER,
                  body TEXT, head TEXT, review TEXT, background TEXT, UNIQUE (venue, contract_id));
                CREATE TABLE records (leg_id INTEGER, settled_at INTEGER, kind TEXT, variant INTEGER,
                  rate TEXT, raw_time INTEGER, time_mapping_evidence TEXT, interval_hours INTEGER, status TEXT,
                  evidence TEXT, first_seen_at INTEGER, confirmed_at INTEGER, confirmed_cutoff INTEGER,
                  restored INTEGER, PRIMARY KEY (leg_id, settled_at, kind, variant)) WITHOUT ROWID;
            """)
            con.execute("INSERT INTO legs VALUES (1,'HYPERLIQUID','HYPE',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (2,'OKX','HYPE-USDT-SWAP',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (3,'BINANCE','HYPEUSDT',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (4,'KRAKEN','PF_HYPEUSD',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (5,'BYBIT','HYPEUSDT',?,'',NULL,NULL,NULL)", (cutoff,))
            recs = []
            for h in range(1, days * 24 + 1):
                ts = start + h * HOUR_MS
                day_idx = (ts - 1 - start) // DAY_MS
                # 1. HYPERLIQUID 1h: 0.0000125 -> 10.95% APR
                recs.append((1, ts, 'regular', 0, '0.0000125', None, None, None, 'settled', '', ts, ts, cutoff, 0))
                # 2. OKX 8h: 0.0001 -> 10.95% APR (not 87.6%)
                if h % 8 == 0:
                    recs.append((2, ts, 'regular', 0, '0.0001', None, None, None, 'settled', '', ts, ts, cutoff, 0))
                # 3. BINANCE 4h: 0.00005 -> 10.95% APR; omit final 3 settlements on day 9 (12h incomplete day)
                if h % 4 == 0 and not (day_idx == 9 and h > 9 * 24 + 12):
                    recs.append((3, ts, 'regular', 0, '0.00005', None, None, None, 'settled', '', ts, ts, cutoff, 0))
                # 4. KRAKEN 1h: omit 1 hour on day 5 (2h gap surrounded by 1h regime)
                if not (day_idx == 5 and (h % 24) == 11):
                    recs.append((4, ts, 'regular', 0, '0.0000125', None, None, None, 'settled', '', ts, ts, cutoff, 0))
                # 5. BYBIT cadence switch: days 0-4 8h (0.0001), days 5-9 4h (0.00005)
                if day_idx < 5 and h % 8 == 0:
                    recs.append((5, ts, 'regular', 0, '0.0001', None, None, None, 'settled', '', ts, ts, cutoff, 0))
                elif day_idx >= 5 and h % 4 == 0:
                    recs.append((5, ts, 'regular', 0, '0.00005', None, None, None, 'settled', '', ts, ts, cutoff, 0))
            con.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", recs)
            con.commit()
            con.close()

            okx = open_sources.analyze_funding_history(db, 'HYPERLIQUID', 'HYPE', 'OKX', 'HYPE-USDT-SWAP', cutoff, 'HYPE')
            self.assertEqual(okx['hourlyRegime']['short']['cadenceHours'], [1])
            self.assertAlmostEqual(okx['hourlyRegime']['short']['median90dApr'], 10.95, places=2)
            self.assertEqual(okx['hourlyRegime']['long']['cadenceHours'], [8])
            self.assertAlmostEqual(okx['hourlyRegime']['long']['median90dApr'], 10.95, places=2)
            self.assertEqual(okx['hourlyRegime']['long']['topModes'][0][0], 10.95)
            self.assertEqual(okx['stability90d']['totalDays'], 10)

            bn = open_sources.analyze_funding_history(db, 'HYPERLIQUID', 'HYPE', 'BINANCE', 'HYPEUSDT', cutoff, 'HYPE')
            self.assertEqual(bn['hourlyRegime']['long']['cadenceHours'], [4])
            self.assertAlmostEqual(bn['hourlyRegime']['long']['median90dApr'], 10.95, places=2)
            self.assertEqual(bn['stability90d']['totalDays'], 9)

            kr = open_sources.analyze_funding_history(db, 'HYPERLIQUID', 'HYPE', 'KRAKEN', 'PF_HYPEUSD', cutoff, 'HYPE')
            self.assertEqual(kr['hourlyRegime']['long']['cadenceHours'], [1])
            self.assertAlmostEqual(kr['hourlyRegime']['long']['median90dApr'], 10.95, places=2)
            self.assertEqual(kr['stability90d']['totalDays'], 9)

            byb = open_sources.analyze_funding_history(db, 'HYPERLIQUID', 'HYPE', 'BYBIT', 'HYPEUSDT', cutoff, 'HYPE')
            self.assertEqual(byb['hourlyRegime']['long']['cadenceHours'], [4, 8])
            self.assertAlmostEqual(byb['hourlyRegime']['long']['median90dApr'], 10.95, places=2)
            self.assertEqual(byb['stability90d']['totalDays'], 10)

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

            # Direct analyze_book_samples with qty=0 must not raise ZeroDivisionError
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
                'orders': [{'leg': 'A', 'kind': 'maker', 'clientId': 't0A1', 'venueOrderId': '1'}],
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
                    return {'snapshotId': 'snap', 'opportunities': []}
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
