"""Offline unit tests for recommend-floating-spreads analytics and classification."""

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REC_DIR = str(ROOT / '.agents/skills/recommend-floating-spreads')
if REC_DIR not in sys.path:
    sys.path.insert(0, REC_DIR)

import screen_sources  # noqa: E402

HOUR_MS = 3_600_000
DAY_MS = 86_400_000


class ScreenSourcesTest(unittest.TestCase):
    def test_fee_lookup_special_binance_usdc_and_fallback(self):
        fees = [
            {
                'exchangeType': 'BINANCE',
                'futureMakerFee': '0.00018',
                'futureTakerFee': '0.00042',
                'specialFeeList': [
                    {'symbol': 'BINANCE_FUTURE_BTC_USDC', 'makerFeeRate': '0', 'takerFeeRate': '0.000252'},
                ],
            },
            {'exchangeType': 'LIGHTER', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'},
        ]
        lookup = screen_sources.build_fee_lookup(fees)
        self.assertEqual(screen_sources.leg_fee_bp(lookup, 'BINANCE_FUTURE_BTC_USDC', 'BINANCE'), (0.0, 2.52, True))
        self.assertEqual(screen_sources.leg_fee_bp(lookup, 'BINANCE_FUTURE_BTC_USDT', 'BINANCE'), (1.8, 4.2, False))
        self.assertEqual(screen_sources.leg_fee_bp(lookup, 'UNKNOWN_SYM', 'OKX'), (1.8, 4.2, False))

    def test_execution_times_filters_and_quantiles(self):
        orders = {
            'orders': [
                {'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.1', 'createTime': '1000', 'updateTime': '1012'},
                {'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.1', 'createTime': '2000', 'updateTime': '2020'},
                {'symbol': 'BINANCE_FUTURE_BTC_USDC', 'type': 'LIMIT', 'timeInForce': 'GTC', 'executedQty': '0.1', 'createTime': '3000', 'updateTime': '4000'},
                {'symbol': 'BINANCE_SPOT_BTC_USDT', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.1', 'createTime': '3000', 'updateTime': '3005'},
                {'symbol': 'LIGHTER_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0', 'createTime': '3000', 'updateTime': '3900'},
                {'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'type': 'MARKET', 'timeInForce': 'IOC', 'executedQty': '0.2', 'createTime': '5000', 'updateTime': '5760'},
            ],
        }
        lat = screen_sources.compute_execution_times(orders)
        self.assertEqual(lat['BINANCE']['samples'], 2)
        self.assertEqual(lat['BINANCE']['medianMs'], 16.0)
        self.assertEqual(lat['HYPERLIQUID']['medianMs'], 760.0)
        self.assertNotIn('LIGHTER', lat)

    def test_pick_maker_role_prefers_slow_venue_and_falls_back_to_lower_fee(self):
        lookup = screen_sources.build_fee_lookup([
            {
                'exchangeType': 'BINANCE', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042',
                'specialFeeList': [{'symbol': 'BINANCE_FUTURE_BTC_USDC', 'makerFeeRate': '0', 'takerFeeRate': '0.000252'}],
            },
            {'exchangeType': 'LIGHTER', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'},
            {'exchangeType': 'OKX', 'futureMakerFee': '0.00018', 'futureTakerFee': '0.00042'},
        ])
        exec_times = {
            'LIGHTER': {'samples': 3, 'medianMs': 356.0},
            'BINANCE': {'samples': 6, 'medianMs': 16.0},
            'OKX': {'samples': 2, 'medianMs': 25.0},
        }
        r1 = screen_sources.pick_maker_role('LIGHTER', 'BINANCE', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE_FUTURE_BTC_USDC', lookup, exec_times)
        self.assertEqual(r1['makerSide'], 'short')
        self.assertEqual(r1['makerReason'], 'avoid-slow-hedge')
        self.assertAlmostEqual(r1['entryFeeBp'], 4.32, places=3)

        r2 = screen_sources.pick_maker_role('BINANCE', 'OKX', 'BINANCE_FUTURE_BTC_USDC', 'OKX_FUTURE_BTC_USDT', lookup, {'BINANCE': exec_times['BINANCE'], 'OKX': exec_times['OKX']})
        self.assertEqual(r2['makerSide'], 'short')
        self.assertEqual(r2['makerReason'], 'lower-fee')
        self.assertAlmostEqual(r2['entryFeeBp'], 4.2, places=3)

        r3 = screen_sources.pick_maker_role('OKX', 'HYPERLIQUID', 'OKX_FUTURE_BTC_USDT', 'HYPERLIQUID_FUTURE_BTC_USDC', lookup, {'HYPERLIQUID': {'samples': 1, 'medianMs': 700.0}})
        self.assertEqual(r3['makerSide'], 'long')
        self.assertEqual(r3['makerReason'], 'known-slow-venue-maker')

    def test_funding_stability_30d_90d_and_missing_leg(self):
        cutoff = 1_796_083_200_000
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
            con.execute("INSERT INTO legs VALUES (1,'LIGHTER','BTC',?,'',NULL,NULL,NULL)", (cutoff,))
            con.execute("INSERT INTO legs VALUES (2,'BINANCE','BTCUSDC',?,'',NULL,NULL,NULL)", (cutoff,))
            recs = []
            for h in range(1, 90 * 24 + 1):
                ts = start + h * HOUR_MS
                day_idx = (ts - 1 - start) // DAY_MS
                lr = 0.000012 if day_idx != 75 else -0.00002
                recs.append((1, ts, 'regular', 0, str(lr), None, None, 1, 'settled', '', ts, ts, cutoff, 0))
                if h % 8 == 0:
                    br = -0.00002 if day_idx >= 60 else 0.00002
                    recs.append((2, ts, 'regular', 0, str(br), None, None, 8, 'settled', '', ts, ts, cutoff, 0))
            con.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", recs)
            con.commit()
            con.close()

            res = screen_sources.analyze_funding_stability(db, [
                ('p_ok', 'LIGHTER', 'BTC', 'BINANCE', 'BTCUSDC'),
                ('p_miss', 'LIGHTER', 'BTC', 'KRAKEN', 'PF_XBTUSD'),
            ], cutoff)
            self.assertEqual(res['p_ok']['status'], 'ok')
            self.assertEqual(res['p_ok']['totalDays90'], 90)
            self.assertEqual(res['p_ok']['totalDays30'], 30)
            self.assertEqual(res['p_ok']['posDays30'], 29)
            self.assertEqual(res['p_ok']['posDays7'], 7)
            self.assertEqual(len(res['p_ok']['weekly4']), 4)
            self.assertEqual(res['p_miss']['status'], 'missing')

    def test_book_liquidity_depth_spread_and_thin_book_detection(self):
        now_ms = 1_797_120_000_000
        now_min = now_ms // 60_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'bs.sqlite'
            con = sqlite3.connect(db)
            con.execute('CREATE TABLE samples (venue TEXT, base TEXT, quote TEXT, minute INTEGER, bids TEXT, asks TEXT, PRIMARY KEY (venue, base, quote, minute)) WITHOUT ROWID')
            rows = []
            for m in range(now_min - 20, now_min + 1):
                rows.append(('LIGHTER', 'BTC', 'USDC', m, json.dumps([['47700', '0.5']]), json.dumps([['47710', '0.5']])))
                rows.append(('BINANCE', 'BTC', 'USDC', m, json.dumps([['47680', '0.5']]), json.dumps([['47681', '0.5']])))
                rows.append(('BINANCE', 'HYPE', 'USDC', m, json.dumps([['59.4', '5.0']]), json.dumps([['59.5', '5.0']])))
                rows.append(('DERIBIT', 'HYPE', 'USDC', m, json.dumps([['59.6', '50.0']]), json.dumps([['59.7', '50.0']])))
            con.executemany('INSERT INTO samples VALUES (?,?,?,?,?,?)', rows)
            con.commit()
            con.close()

            live = {
                'LIGHTER_FUTURE_BTC_USDC': {'bestBid': 47700.0, 'bestAsk': 47710.0},
                'BINANCE_FUTURE_BTC_USDC': {'bestBid': 47680.0, 'bestAsk': 47681.0},
                'BINANCE_FUTURE_HYPE_USDC': {'bestBid': 59.4, 'bestAsk': 59.5},
                'DERIBIT_FUTURE_HYPE_USDC': {'bestBid': 59.6, 'bestAsk': 59.7},
            }
            res = screen_sources.analyze_book_liquidity(db, [
                ('btc', 'BTC', 'LIGHTER', 'USDC', 'LIGHTER_FUTURE_BTC_USDC', 'BINANCE', 'USDC', 'BINANCE_FUTURE_BTC_USDC', 'short'),
                ('hype', 'HYPE', 'BINANCE', 'USDC', 'BINANCE_FUTURE_HYPE_USDC', 'DERIBIT', 'USDC', 'DERIBIT_FUTURE_HYPE_USDC', 'long'),
            ], now_ms, live, notional_usd=2000.0)
            self.assertEqual(res['btc']['bookStatus'], 'ok')
            self.assertGreater(res['btc']['liveEntrySpreadBp'], 5.0)
            self.assertGreater(res['btc']['minTop5DepthUsd24h'], 20000.0)
            self.assertEqual(res['btc']['canWalkRatio24h'], 1.0)
            self.assertLess(res['hype']['minTop5DepthUsd24h'], 400.0)
            self.assertEqual(res['hype']['canWalkRatio24h'], 0.0)

    def test_classify_recommended_watch_and_traps_with_borrow_and_concentration_flags(self):
        acct = {
            'usdtLiabilityUsd': 5500.0,
            'interestBuckets': [
                {'venue': 'BINANCE', 'coin': 'USDC', 'equity': 90.0, 'borrow': 0.0, 'rateAprPct': 3.52},
                {'venue': 'DERIBIT', 'coin': 'USDC', 'equity': 20.0, 'borrow': 0.0, 'rateAprPct': 18.25},
            ],
            'highBorrowThinBuckets': [{'venue': 'DERIBIT', 'coin': 'USDC', 'equity': 20.0, 'borrow': 0.0, 'rateAprPct': 18.25}],
            'concentration': {
                'byCoin': [{'coin': 'DOGE', 'notionalPct': 42.0, 'imPct': 44.0}],
                'byVenue': [{'venue': 'LIGHTER', 'shortPct': 64.0, 'imPct': 33.0}],
            },
            'heldPairs': [
                {'coin': 'DOGE', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'DERIBIT', 'longQuote': 'USDC', 'notionalUsd': 11200.0},
                {'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDT', 'notionalUsd': 5000.0},
            ],
        }
        base_role = {'makerSide': 'short', 'makerVenue': 'LIGHTER', 'hedgeVenue': 'BINANCE', 'entryFeeBp': 4.32, 'rtMakerExitFeeBp': 8.64, 'rtBothTakerFeeBp': 12.96, 'hasSpecialFee': True, 'slowHedgeMs': None}
        cands = [
            {
                'id': 'btc_lb', 'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDC',
                'rank30d': 9, 'rank7d': 10, 'apr90d': 3.8, 'apr30d': 6.5, 'apr7d': 9.3, 'apr24h': 11.8, 'aprNow': 11.4,
                'currentReversed': False, 'executionBlockers': [], 'rateEstimate': True,
                'role': base_role,
                'stability': {'totalDays30': 30, 'posDays30': 29, 'minDaily30': -3.8},
                'book': {'liveEntrySpreadBp': 5.2, 'entrySpread24hMedBp': 5.7, 'basisEdgeVs24hBp': -0.5, 'closeMakerExit7dMedBp': -5.3, 'closeBothTaker7dMedBp': -5.8, 'shortBidAskBp': 0.4, 'longBidAskBp': 0.02, 'hedgeWalkSlipBp': 0.1, 'minTop5DepthUsd24h': 8000.0, 'canWalkRatio24h': 1.0},
            },
            {
                'id': 'btc_ld', 'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'DERIBIT', 'longQuote': 'USDC',
                'rank30d': 2, 'rank7d': 3, 'apr90d': 3.6, 'apr30d': 9.2, 'apr7d': 10.4, 'apr24h': 10.5, 'aprNow': 10.5,
                'currentReversed': False, 'executionBlockers': [], 'rateEstimate': False,
                'role': {**base_role, 'hedgeVenue': 'DERIBIT', 'entryFeeBp': 6.0, 'rtMakerExitFeeBp': 12.0, 'rtBothTakerFeeBp': 16.8, 'hasSpecialFee': False},
                'stability': {'totalDays30': 30, 'posDays30': 29, 'minDaily30': -0.1},
                'book': {'liveEntrySpreadBp': 2.4, 'entrySpread24hMedBp': 2.5, 'basisEdgeVs24hBp': -0.1, 'closeMakerExit7dMedBp': -2.5, 'closeBothTaker7dMedBp': -3.0, 'shortBidAskBp': 0.4, 'longBidAskBp': 0.02, 'hedgeWalkSlipBp': 0.1, 'minTop5DepthUsd24h': 10000.0, 'canWalkRatio24h': 1.0},
            },
            {
                'id': 'doge_ld', 'coin': 'DOGE', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'DERIBIT', 'longQuote': 'USDC',
                'rank30d': 1, 'rank7d': 20, 'apr90d': 8.1, 'apr30d': 9.8, 'apr7d': 8.1, 'apr24h': 2.8, 'aprNow': 10.5,
                'currentReversed': False, 'executionBlockers': [], 'rateEstimate': False,
                'role': {**base_role, 'hedgeVenue': 'DERIBIT', 'entryFeeBp': 6.0, 'rtMakerExitFeeBp': 12.0, 'rtBothTakerFeeBp': 16.8, 'hasSpecialFee': False},
                'stability': {'totalDays30': 30, 'posDays30': 29, 'minDaily30': -2.4},
                'book': {'liveEntrySpreadBp': 1.0, 'entrySpread24hMedBp': -3.3, 'basisEdgeVs24hBp': 4.3, 'closeMakerExit7dMedBp': -3.0, 'closeBothTaker7dMedBp': -5.0, 'shortBidAskBp': 3.0, 'longBidAskBp': 4.0, 'hedgeWalkSlipBp': 0.2, 'minTop5DepthUsd24h': 5000.0, 'canWalkRatio24h': 1.0},
            },
            {
                'id': 'hype_hk', 'coin': 'HYPE', 'shortVenue': 'HYPERLIQUID', 'shortQuote': 'USDC', 'longVenue': 'KRAKEN', 'longQuote': 'USD',
                'rank30d': 8, 'rank7d': 7, 'apr90d': None, 'apr30d': 6.5, 'apr7d': 9.5, 'apr24h': -11.3, 'aprNow': -12.9,
                'currentReversed': True, 'executionBlockers': [], 'rateEstimate': True,
                'role': {**base_role, 'makerVenue': 'HYPERLIQUID', 'hedgeVenue': 'KRAKEN'},
                'stability': {'totalDays30': 30, 'posDays30': 22, 'minDaily30': -11.3},
                'book': {'liveEntrySpreadBp': -5.0, 'entrySpread24hMedBp': -4.0, 'minTop5DepthUsd24h': 600.0, 'canWalkRatio24h': 0.2},
            },
        ]
        res = screen_sources.score_and_classify(cands, acct, notional_usd=2000.0)
        rec_ids = [r['id'] for r in res['recommended']]
        self.assertEqual(set(rec_ids), {'btc_lb', 'btc_ld'})
        by_id = {r['id']: r for r in res['all']}
        self.assertIn('low-fee-usdc', by_id['btc_lb']['advantages'])
        self.assertNotIn('already-held', by_id['btc_lb']['warnings'])
        self.assertIn('low-borrow-venue', by_id['btc_lb']['advantages'])
        self.assertIn('high-borrow-venue', by_id['btc_ld']['warnings'])
        self.assertIn('exact-basis', by_id['btc_ld']['advantages'])
        self.assertEqual([r['id'] for r in res['watch_or_rotate']], ['doge_ld'])
        self.assertIn('already-held', by_id['doge_ld']['warnings'])
        self.assertIn('concentrated-coin', by_id['doge_ld']['warnings'])
        self.assertEqual([r['id'] for r in res['avoid_traps']], ['hype_hk'])
        self.assertIn('current-reversed', by_id['hype_hk']['disqualifiers'])
        self.assertIn('thin-book', by_id['hype_hk']['disqualifiers'])
        self.assertIn('adverse-entry-basis', by_id['hype_hk']['disqualifiers'])

    def test_find_rotation_sources_flags_negative_now_and_low_30d_held_pairs(self):
        held = [
            {'coin': 'ETH', 'shortVenue': 'HYPERLIQUID', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDC', 'qty': 4.0, 'notionalUsd': 6000.0},
            {'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BYBIT', 'longQuote': 'USDT', 'qty': 0.3, 'notionalUsd': 14000.0},
            {'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDT', 'qty': 0.1, 'notionalUsd': 4800.0},
        ]
        board = {
            ('ETH', 'HYPERLIQUID', 'USDC', 'BINANCE', 'USDC'): {'aprNow': -7.9, 'apr24h': 3.9, 'apr7d': 4.1, 'apr30d': 1.4},
            ('BTC', 'LIGHTER', 'USDC', 'BYBIT', 'USDT'): {'aprNow': 8.6, 'apr24h': 5.0, 'apr7d': 7.1, 'apr30d': 6.1},
            ('BTC', 'LIGHTER', 'USDC', 'BINANCE', 'USDC'): {'aprNow': -5.0, 'apr24h': -2.0, 'apr7d': 1.0, 'apr30d': 2.0},
        }
        rot = screen_sources.find_rotation_sources(held, board)
        self.assertEqual(len(rot), 1)
        self.assertEqual((rot[0]['coin'], rot[0]['longVenue'], rot[0]['longQuote']), ('ETH', 'BINANCE', 'USDC'))
        self.assertEqual(rot[0]['aprNow'], -7.9)

    def test_missing_book_quotes_stay_unknown_and_short_leg_high_borrow_flagged(self):
        acct = screen_sources.summarize_account_context(
            {
                'account': {'marginBalance': '10000', 'initialMargin': '4000', 'availableMargin': '6000', 'maintenanceMargin': '2000', 'assets': []},
                'buckets': [
                    {'venue': 'CROSSEX', 'coin': 'USDT', 'equity': -1000.0, 'borrow': 1000.0, 'ratePerYear': 0.046, 'interestPerDayUsd': 0.12},
                    {'venue': 'BYBIT', 'coin': 'USDT', 'equity': 200.0, 'borrow': 500.0, 'ratePerYear': 0.09, 'interestPerDayUsd': 0.12},
                    {'venue': 'DERIBIT', 'coin': 'USDC', 'equity': 50.0, 'borrow': 0.0, 'ratePerYear': 0.1825, 'interestPerDayUsd': 0.0},
                ],
            },
            {'positions': [], 'exposure': [], 'marginTiers': {}, 'quantitySteps': {}},
            None,
            {'slices': [], 'contracts': []},
        )
        self.assertTrue(acct['interestRatesAvailable'])
        self.assertEqual(acct['usdtBorrowAprPct'], 4.6)

        cands = [{
            'id': 'aster_p', 'coin': 'ETH', 'shortVenue': 'DERIBIT', 'shortQuote': 'USDC', 'longVenue': 'ASTER', 'longQuote': 'USDT',
            'rank30d': 15, 'rank7d': 12, 'apr90d': 4.0, 'apr30d': 6.0, 'apr7d': 7.0, 'apr24h': 6.5, 'aprNow': 5.0,
            'currentReversed': False, 'executionBlockers': [], 'rateEstimate': True,
            'role': {'makerSide': 'short', 'makerVenue': 'DERIBIT', 'hedgeVenue': 'ASTER', 'entryFeeBp': 6.0, 'rtMakerExitFeeBp': 12.0, 'rtBothTakerFeeBp': 16.8, 'hasSpecialFee': False, 'slowHedgeMs': None},
            'stability': {'totalDays30': 30, 'posDays30': 28, 'minDaily30': -1.0},
            'book': {'bookStatus': 'insufficient', 'shortBidAskBp': None, 'longBidAskBp': None, 'minTop5DepthUsd24h': None},
        }]
        res = screen_sources.score_and_classify(cands, acct, notional_usd=2000.0)
        self.assertEqual(res['recommended'], [])
        self.assertEqual(len(res['watch_or_rotate']), 1)
        item = res['watch_or_rotate'][0]
        self.assertIsNone(item['costs']['effectiveMakerExitBp'])
        self.assertIsNone(item['costs']['paybackConservativeDays'])
        self.assertIn('book-unverified', item['warnings'])
        self.assertIn('high-borrow-venue', item['warnings'])
        self.assertIn('adds-usdt-liability', item['warnings'])
