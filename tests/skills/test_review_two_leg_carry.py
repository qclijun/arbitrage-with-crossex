"""Offline checks for the two-leg carry collector's unit, sign and window rules.

Every case here is a bug this tool already had or a rule its numbers depend on:
Lighter's percent-per-hour, the short-receives/long-pays sign, the hour
boundaries Lighter refuses to page outside of, and the gap detection that turns
a missing settlement into a coverage gap instead of a zero. No network, no
terminal, no account.
"""
import contextlib
import importlib.util
import io
import json
import sqlite3
import tempfile
from pathlib import Path
from unittest import mock
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    'review_two_leg_carry', ROOT / '.agents/skills/review-two-leg-carry/collect.py')
collect = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collect)

HOUR = 3_600_000
OPEN = 1_794_999_600_000  # hour-aligned, like a real settlement stamp


def fake_premium_http(premium, info):
    """Venue http stub: premiumIndex -> `premium`, fundingInfo -> `info`."""
    def call(venue, url, body=None):
        return premium if 'premiumIndex' in url else info
    return call


def fake_gate_http(row):
    """Venue http stub: the single-contract read -> `row`."""
    def call(venue, url, body=None):
        return row
    return call


class LighterRateTest(unittest.TestCase):
    def test_percent_per_hour_becomes_a_fraction(self):
        # 0.0004 percent per hour is 4e-6, not 4e-4: the tool's first version
        # read it as a fraction and inflated Lighter funding 100x.
        self.assertAlmostEqual(collect.lighter_rate('0.0004', 'long'), 4e-6, places=12)
        self.assertAlmostEqual(collect.lighter_rate('0.06', 'long'), 6e-4, places=12)

    def test_short_direction_pays(self):
        self.assertAlmostEqual(collect.lighter_rate('0.0004', 'short'), -4e-6, places=12)
        self.assertEqual(collect.lighter_rate('0.0000', 'short'), 0.0)

    def test_missing_rate_is_zero_not_an_error(self):
        self.assertEqual(collect.lighter_rate(None, 'long'), 0.0)


class FundingSignTest(unittest.TestCase):
    def test_short_receives_a_positive_rate(self):
        self.assertAlmostEqual(collect.funding_cash('sell', 2.0, 100.0, 0.0001), 0.02)

    def test_long_pays_a_positive_rate(self):
        self.assertAlmostEqual(collect.funding_cash('buy', 2.0, 100.0, 0.0001), -0.02)

    def test_a_negative_rate_flips_both_sides(self):
        self.assertAlmostEqual(collect.funding_cash('sell', 2.0, 100.0, -0.0001), -0.02)
        self.assertAlmostEqual(collect.funding_cash('buy', 2.0, 100.0, -0.0001), 0.02)


class LighterPageTest(unittest.TestCase):
    def test_both_bounds_land_on_whole_hours(self):
        start, end = collect.lighter_page(OPEN + 17 * 60_000, OPEN + 3 * HOUR + 17 * 60_000)
        self.assertEqual(end, collect.hour_floor(OPEN + 3 * HOUR + 17 * 60_000))
        self.assertEqual(start % HOUR, 0)
        self.assertLessEqual(start, OPEN + 17 * 60_000)

    def test_a_page_starts_at_or_before_the_position_and_caps_at_30_days(self):
        start, end = collect.lighter_page(OPEN, OPEN + 90 * 24 * HOUR)
        self.assertEqual(end - start, 30 * 24 * HOUR)
        start, _ = collect.lighter_page(OPEN + 5 * HOUR, OPEN + 6 * HOUR)
        self.assertEqual(start, OPEN + 5 * HOUR)


class GapTest(unittest.TestCase):
    def test_a_missed_hour_is_detected(self):
        rows = [(OPEN + HOUR * i, 0.0, None) for i in (0, 1, 2, 4)]
        self.assertEqual(collect.cadence_gap(rows), 2.0)

    def test_eight_hour_cadence_is_normalised_to_its_own_step(self):
        rows = [(OPEN + 8 * HOUR * i, 0.0, None) for i in range(3)]
        rows.append((OPEN + 8 * HOUR * 4, 0.0, None))
        self.assertEqual(collect.cadence_gap(rows), 2.0)

    def test_a_single_settlement_has_no_cadence(self):
        self.assertIsNone(collect.cadence_gap([(OPEN, 0.0, None)]))


class PriceAndSpreadTest(unittest.TestCase):
    def test_price_falls_back_to_the_previous_hour(self):
        series = {OPEN: 100.0, OPEN + HOUR: 101.0}
        self.assertEqual(collect.price_at(series, OPEN + HOUR + 59 * 60_000), 101.0)

    def test_price_beyond_the_lookback_is_a_gap(self):
        with self.assertRaises(collect.Gap):
            collect.price_at({OPEN: 100.0}, OPEN + 6 * HOUR)

    def test_spread_apr_annualises_the_settled_rates(self):
        short = [(OPEN + HOUR * i, 0.0001, None) for i in range(3)]
        long = [(OPEN + HOUR * i, 0.0, None) for i in range(3)]
        self.assertAlmostEqual(collect.spread_apr(short, long, 24, OPEN + 4 * HOUR), 10.95, places=6)

    def test_spread_apr_is_negative_when_the_long_leg_yields_more(self):
        short = [(OPEN + HOUR * i, 0.0, None) for i in range(3)]
        long = [(OPEN + HOUR * i, 0.0001, None) for i in range(3)]
        self.assertAlmostEqual(collect.spread_apr(short, long, 24, OPEN + 4 * HOUR), -10.95, places=6)


class PendingTest(unittest.TestCase):
    def test_a_position_younger_than_one_hour_is_pending(self):
        self.assertTrue(collect.is_pending(OPEN + 45 * 60_000, OPEN + HOUR))

    def test_a_position_older_than_one_hour_is_a_gap_not_pending(self):
        # Deliberately noisy for 8 h venues: an empty read past the first hour is
        # reported as a gap rather than hidden behind "nothing settled yet".
        self.assertFalse(collect.is_pending(OPEN, OPEN + HOUR + 1))
        self.assertFalse(collect.is_pending(OPEN, OPEN + 8 * HOUR))


class EntrySpreadTest(unittest.TestCase):
    def test_short_leg_on_a_sells_above_the_bought_b_leg(self):
        sides = {'A': {'side': 'SELL'}, 'B': {'side': 'BUY'}}
        self.assertAlmostEqual(collect.entry_spread({'A': 100.0, 'B': 99.9}, sides, 4.0), 0.4)

    def test_a_buying_leg_a_gives_the_same_positive_spread(self):
        sides = {'A': {'side': 'BUY'}, 'B': {'side': 'SELL'}}
        self.assertAlmostEqual(collect.entry_spread({'A': 99.9, 'B': 100.0}, sides, 4.0), 0.4)

    def test_an_unfavourable_entry_is_negative_whichever_leg_is_a(self):
        sides = {'A': {'side': 'BUY'}, 'B': {'side': 'SELL'}}
        self.assertAlmostEqual(collect.entry_spread({'A': 100.1, 'B': 100.0}, sides, 4.0), -0.4)

    def test_a_part_filled_leg_has_no_spread(self):
        sides = {'A': {'side': 'SELL'}, 'B': {'side': 'BUY'}}
        self.assertIsNone(collect.entry_spread({'A': 100.0, 'B': None}, sides, 4.0))


class DealQuantityTest(unittest.TestCase):
    def test_a_part_filled_deal_counts_only_what_filled(self):
        # fi-d878dc3e asked for 17,970 and got 1,499; counting the target
        # inflated its funding, notional and fees by 12x.
        pair = {'targetQty': '17970'}
        self.assertEqual(collect.deal_qty(pair, {'aFilled': '1499', 'bFilled': '1499'}), 1499.0)

    def test_a_fully_filled_deal_keeps_its_target(self):
        pair = {'targetQty': '54830'}
        self.assertEqual(collect.deal_qty(pair, {'aFilled': '54830', 'bFilled': '54830'}), 54830.0)

    def test_a_deal_without_a_fill_report_falls_back_to_the_target(self):
        self.assertEqual(collect.deal_qty({'targetQty': '100'}, {}), 100.0)


class DealListTest(unittest.TestCase):
    def setUp(self):
        self.real_api = collect.api

    def tearDown(self):
        collect.api = self.real_api

    @staticmethod
    def deal(coin, asked, filled='10'):
        return {'pair': {'id': f'fi-{coin}-{asked}', 'purpose': 'funding-two-leg',
                         'a': {'contract': f'LIGHTER_FUTURE_{coin}_USDC'},
                         'reportJson': json.dumps({'aFilled': filled, 'bFilled': filled})}}

    def test_old_deals_beyond_the_default_page_are_still_reviewed(self):
        # The route answers the newest 20 unless asked for more; the 2026-11-25
        # DOGE review silently dropped 243,730 DOGE because of that default.
        asked = []

        def api(path):
            asked.append(path)
            return [self.deal('DOGE', 'new'), self.deal('DOGE', 'old')]

        collect.api = api
        self.assertEqual(len(collect.pick('DOGE', None)), 2)
        self.assertEqual(asked, [f'/api/deals?limit={collect.DEAL_LIST_CAP}'])

    def test_a_full_page_says_so_instead_of_passing_as_complete(self):
        collect.api = lambda path: [self.deal('DOGE', str(i)) for i in range(collect.DEAL_LIST_CAP)]
        with contextlib.redirect_stderr(io.StringIO()) as err:
            collect.pick('DOGE', None)
        self.assertIn('older deals are missing', err.getvalue())


class ContractNameTest(unittest.TestCase):
    def test_venue_and_base_come_from_the_contract(self):
        self.assertEqual(collect.leg_venue('HYPERLIQUID_FUTURE_ETH_USDC'), 'HYPERLIQUID')
        self.assertEqual(collect.base_coin('HYPERLIQUID_FUTURE_ETH_USDC'), 'ETH')
        self.assertEqual(collect.base_coin('LIGHTER_FUTURE_DOGE_USDC'), 'DOGE')

    def test_a_short_contract_has_no_base(self):
        self.assertIsNone(collect.base_coin('ETH'))


class LocalFundingDbTest(unittest.TestCase):
    @staticmethod
    def _build_db(db_path, *, cutoff, rows, gaps=()):
        con = sqlite3.connect(db_path)
        con.executescript("""
            CREATE TABLE legs (
              id INTEGER PRIMARY KEY, venue TEXT NOT NULL, contract_id TEXT NOT NULL, cutoff INTEGER NOT NULL,
              body TEXT NOT NULL, head TEXT, review TEXT, background TEXT, UNIQUE (venue, contract_id)
            );
            CREATE TABLE records (
              leg_id INTEGER NOT NULL, settled_at INTEGER NOT NULL, kind TEXT NOT NULL, variant INTEGER NOT NULL,
              rate TEXT NOT NULL, raw_time INTEGER, time_mapping_evidence TEXT, interval_hours INTEGER, status TEXT NOT NULL,
              evidence TEXT NOT NULL, first_seen_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, confirmed_cutoff INTEGER NOT NULL,
              restored INTEGER NOT NULL, PRIMARY KEY (leg_id, settled_at, kind, variant)
            ) WITHOUT ROWID;
            CREATE TABLE gaps (
              leg_id INTEGER NOT NULL, settled_at INTEGER NOT NULL, "before" INTEGER NOT NULL,
              "after" INTEGER NOT NULL, found_at INTEGER NOT NULL, tried_at INTEGER, attempts INTEGER NOT NULL,
              PRIMARY KEY (leg_id, settled_at)
            ) WITHOUT ROWID;
        """)
        con.execute("INSERT INTO legs VALUES (1, 'LIGHTER', 'DOGE', ?, '', NULL, NULL, NULL)", (cutoff,))
        con.executemany(
            "INSERT INTO records VALUES (1, ?, 'regular', 0, ?, NULL, NULL, 1, 'settled', '', ?, ?, ?, ?)",
            [(ts, str(rate), ts, ts, cutoff, restored) for ts, rate, restored in rows],
        )
        con.executemany(
            "INSERT INTO gaps VALUES (1, ?, ?, ?, ?, NULL, 1)",
            [(g, g - HOUR, g + HOUR, g) for g in gaps],
        )
        con.commit()
        con.close()

    def test_local_contract_id_maps_all_nine_venues(self):
        expected = {
            ('LIGHTER', 'DOGE', None): 'DOGE',
            ('HYPERLIQUID', 'ETH', None): 'ETH',
            ('DERIBIT', 'DOGE', None): 'DOGE_USDC-PERPETUAL',
            ('BYBIT', 'DOGE', None): 'DOGEUSDT',
            ('ASTER', 'SOL', None): 'SOLUSDT',
            ('BINANCE', 'DOGE', None): 'DOGEUSDT',
            ('BINANCE', 'DOGE', 'USDC'): 'DOGEUSDC',
            ('OKX', 'ETH', None): 'ETH-USDT-SWAP',
            ('GATE', 'BTC', None): 'BTC_USDT',
            ('KRAKEN', 'BTC', None): 'PF_XBTUSD',
            ('KRAKEN', 'DOGE', None): 'PF_DOGEUSD',
        }
        for (v, c, q), cid in expected.items():
            self.assertEqual(collect.local_contract_id(v, c, q), cid)
        self.assertIsNone(collect.local_contract_id('UNKNOWN_VENUE', 'DOGE'))

    def test_public_fallback_reads_the_held_binance_quote_contract(self):
        # A held BTCUSDC leg must not silently fall back to BTCUSDT history
        # when the local series is unusable; no quote keeps the USDT default.
        import funding_sources
        with mock.patch.object(funding_sources.funding_venues, 'history',
                               return_value=[(OPEN + HOUR, 0.0001)]) as hist:
            funding_sources.rates_public(None, 'BINANCE', 'BTC', OPEN, OPEN + HOUR, quote='USDC')
            self.assertEqual(hist.call_args.kwargs['symbol'], 'BTCUSDC')
            funding_sources.rates_public(None, 'BINANCE', 'BTC', OPEN, OPEN + HOUR)
            self.assertIsNone(hist.call_args.kwargs['symbol'])

    def test_current_apr_reads_the_held_binance_contract(self):
        import funding_sources

        four_hour = fake_premium_http({'symbol': 'BTCUSDC', 'lastFundingRate': '0.0002'},
                                      [{'symbol': 'BTCUSDC', 'fundingIntervalHours': 4}])
        self.assertAlmostEqual(funding_sources.current_apr(four_hour, 'BINANCE', 'BTC', 'USDC'),
                               0.0002 * 8760 / 4)
        absent = fake_premium_http({'symbol': 'BTCUSDC', 'lastFundingRate': '0.0001'}, [])
        self.assertAlmostEqual(funding_sources.current_apr(absent, 'BINANCE', 'BTC', 'USDC'),
                               0.0001 * 8760 / 8)

    def test_current_apr_reads_the_held_gate_contract(self):
        import funding_sources

        # The page's GATE bulk feed failed that round, so the leg is read off
        # its single USDT contract: rate per funding_interval seconds.
        gate = fake_gate_http({'name': 'BTC_USDT', 'funding_rate': '0.0003',
                               'funding_interval': 28800, 'in_delisting': False})
        self.assertAlmostEqual(funding_sources.current_apr(gate, 'GATE', 'BTC', 'USDT'),
                               0.0003 * 8760 / 8)
        four_hour = fake_gate_http({'name': 'ETH_USDT', 'funding_rate': '0.0002',
                                    'funding_interval': 14400, 'in_delisting': False})
        self.assertAlmostEqual(funding_sources.current_apr(four_hour, 'GATE', 'ETH', 'USDT'),
                               0.0002 * 8760 / 4)

    def test_current_apr_fails_closed_off_the_held_gate_contract(self):
        import funding_sources

        good = {'name': 'BTC_USDT', 'funding_rate': '0.0001', 'funding_interval': 28800}
        for row in ({**good, 'name': 'ETH_USDT'}, {**good, 'in_delisting': True},
                    {**good, 'funding_rate': 'nan'}, {**good, 'funding_rate': True},
                    {**good, 'funding_interval': 0}, {**good, 'funding_interval': None}):
            with self.assertRaises(funding_sources.Gap):
                funding_sources.current_apr(fake_gate_http(row), 'GATE', 'BTC', 'USDT')
        # A non-USDT Gate hold is never priced off the USDT contract.
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(fake_gate_http(good), 'GATE', 'BTC', 'USDC')
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(fake_gate_http(good), 'GATE', 'BTC', None)

    def test_current_apr_fails_closed_off_the_held_contract(self):
        import funding_sources

        wrong_symbol = fake_premium_http({'symbol': 'BTCUSDT', 'lastFundingRate': '0.0001'}, [])
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(wrong_symbol, 'BINANCE', 'BTC', 'USDC')
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(wrong_symbol, 'HYPERLIQUID', 'BTC', 'USDC')
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(wrong_symbol, 'BINANCE', 'BTC', None)
        bad_interval = fake_premium_http({'symbol': 'BTCUSDC', 'lastFundingRate': '0.0001'},
                                         [{'symbol': 'BTCUSDC', 'fundingIntervalHours': 0}])
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(bad_interval, 'BINANCE', 'BTC', 'USDC')
        nan_rate = fake_premium_http({'symbol': 'BTCUSDC', 'lastFundingRate': 'nan'}, [])
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(nan_rate, 'BINANCE', 'BTC', 'USDC')
        bool_rate = fake_premium_http({'symbol': 'BTCUSDC', 'lastFundingRate': True}, [])
        with self.assertRaises(funding_sources.Gap):
            funding_sources.current_apr(bool_rate, 'BINANCE', 'BTC', 'USDC')

    def test_rates_prefers_fresh_gap_free_local_sqlite(self):
        import funding_sources
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'funding.sqlite'
            since, now = OPEN, OPEN + 3 * HOUR
            self._build_db(db, cutoff=now, rows=[(OPEN + i * HOUR, 0.0001 * (i + 1), 0) for i in range(4)])
            with mock.patch.object(funding_sources, 'rates_lighter', side_effect=AssertionError('should not hit API')):
                got = funding_sources.rates(None, 'LIGHTER', 'DOGE', since, now, db_path=db)
            self.assertEqual(len(got), 4)
            self.assertAlmostEqual(got[-1][1], 0.0004)

    def test_rates_skips_local_with_gap_or_restored_and_falls_back_on_api_error(self):
        import funding_sources
        with tempfile.TemporaryDirectory() as tmp:
            db_gap = Path(tmp) / 'gap.sqlite'
            since, now = OPEN, OPEN + 3 * HOUR
            self._build_db(db_gap, cutoff=now, rows=[(OPEN + i * HOUR, 0.0001, 0) for i in range(4)], gaps=(OPEN + HOUR,))
            with mock.patch.object(funding_sources, 'rates_lighter', return_value=[(now, 0.0009, None)]) as ext:
                got = funding_sources.rates(None, 'LIGHTER', 'DOGE', since, now, db_path=db_gap)
            self.assertEqual(ext.call_count, 1)
            self.assertEqual(got, [(now, 0.0009, None)])

            db_restored = Path(tmp) / 'restored.sqlite'
            self._build_db(db_restored, cutoff=now, rows=[(OPEN, 0.0001, 1), (OPEN + 2 * HOUR, 0.0002, 0)])
            with mock.patch.object(funding_sources, 'rates_lighter', return_value=[(now, 0.0007, None)]) as ext:
                got = funding_sources.rates(None, 'LIGHTER', 'DOGE', since, now, db_path=db_restored)
            self.assertEqual(ext.call_count, 1)

            db_stale = Path(tmp) / 'stale.sqlite'
            stale_cutoff = OPEN + 2 * HOUR
            later_now = stale_cutoff + 10 * HOUR
            self._build_db(db_stale, cutoff=stale_cutoff, rows=[(stale_cutoff - i * HOUR, 0.0002, 0) for i in range(4)])
            with mock.patch.object(funding_sources, 'rates_lighter', side_effect=OSError('SSL EOF')):
                got = funding_sources.rates(None, 'LIGHTER', 'DOGE', stale_cutoff - 3 * HOUR, later_now, db_path=db_stale)
            self.assertEqual(len(got), 4)
            with mock.patch.object(funding_sources, 'rates_lighter', side_effect=OSError('SSL EOF')):
                with self.assertRaises(collect.Gap):
                    funding_sources.rates(None, 'LIGHTER', 'DOGE', since, now, db_path=db_gap)


if __name__ == '__main__':
    unittest.main()
