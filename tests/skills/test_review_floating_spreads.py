"""Offline checks for the floating-spread tool: the pair book, the Boros cover, the windows.

Every case is a rule the numbers depend on: the sides come from the slice (not from which
leg was leg A), an unbooked remainder is a real position rather than noise, a Boros leg past
its maturity hedges nothing, the locked rate is the entry rate net of settlement fees, the
spread page may quote the other contract, and a window annualises settled funding on the
same formula the carry review uses. No network, no terminal, no account.
"""
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / '.agents/skills/review-floating-spreads'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


book = load('pairbook', SKILL / 'pairbook.py')
windows = load('funding_windows', SKILL / 'funding_windows.py')
spreads = load('review_floating_spreads', SKILL / 'spreads.py')  # the entry point must import

HOUR = 3_600_000
NOW = 1_795_996_800_000  # hour-aligned


def slice_(legs, kind='funding-two-leg', id='fs-1'):
    return {'id': id, 'kind': kind, 'legs': [
        {'contract': c, 'side': s, 'qty': str(q)} for c, s, q in legs]}


def hourly(rate, hours, start=None):
    """`hours` settlements ending at NOW — the window bound is exclusive on both ends,
    so a series starting exactly at NOW - hours * H would count one settlement fewer."""
    first = NOW - (hours - 1) * HOUR if start is None else start
    return [(first + i * HOUR, rate, None) for i in range(hours)]


class ContractTest(unittest.TestCase):
    def test_a_leg_splits_into_venue_coin_and_quote(self):
        self.assertEqual(book.parts('HYPERLIQUID_FUTURE_ETH_USDC'),
                         ('HYPERLIQUID', 'ETH', 'USDC'))

    def test_anything_else_is_refused(self):
        # A spot or Boros id must not be silently read as venue 0 / coin 2.
        self.assertRaises(ValueError, book.parts, 'ETHUSDT')
        self.assertRaises(ValueError, book.parts, 'BOROS_MARKET_ETH_20270101')


class BookedPairsTest(unittest.TestCase):
    def test_sides_come_from_the_slice_not_from_leg_a(self):
        pairs, booked, gaps = book.sliced_pairs([slice_([
            ('OKX_FUTURE_ETH_USDT', 'long', 1.795),
            ('LIGHTER_FUTURE_ETH_USDC', 'short', 1.795)])])
        self.assertEqual(pairs, {('ETH', 'LIGHTER', 'OKX'): {
            'funding-two-leg': 1.795, 'boros-hedge': 0.0, 'unattributed': 0.0}})
        self.assertEqual(booked, {'OKX_FUTURE_ETH_USDT': 1.795, 'LIGHTER_FUTURE_ETH_USDC': 1.795})
        self.assertEqual(gaps, [])

    def test_a_fully_closed_slice_books_nothing(self):
        pairs, _, _ = book.sliced_pairs([slice_([
            ('LIGHTER_FUTURE_BTC_USDC', 'short', 0),
            ('BYBIT_FUTURE_BTC_USDT', 'long', 0)])])
        self.assertEqual(pairs, {})

    def test_two_longs_are_a_gap_not_a_spread(self):
        pairs, _, gaps = book.sliced_pairs([slice_([
            ('OKX_FUTURE_ETH_USDT', 'long', 1),
            ('BYBIT_FUTURE_ETH_USDT', 'long', 1)])])
        self.assertEqual(pairs, {})
        self.assertTrue(any('one short and one long' in g for g in gaps))

    def test_two_coins_are_a_gap(self):
        _, _, gaps = book.sliced_pairs([slice_([
            ('OKX_FUTURE_ETH_USDT', 'long', 1),
            ('LIGHTER_FUTURE_DOGE_USDC', 'short', 1)])])
        self.assertTrue(any('two different coins' in g for g in gaps))

    def test_unequal_legs_count_the_smaller_and_say_so(self):
        pairs, _, gaps = book.sliced_pairs([slice_([
            ('OKX_FUTURE_ETH_USDT', 'long', 2),
            ('LIGHTER_FUTURE_ETH_USDC', 'short', 1)])])
        self.assertEqual(pairs[('ETH', 'LIGHTER', 'OKX')]['funding-two-leg'], 1)
        self.assertTrue(any('differ in size' in g for g in gaps))

    def test_a_boros_hedge_slice_keeps_its_pair_and_ownership(self):
        pairs, booked, gaps = book.sliced_pairs([slice_([
            ('GATE_FUTURE_BTC_USDT', 'long', 0.1224),
            ('HYPERLIQUID_FUTURE_BTC_USDC', 'short', 0.1224)], kind='boros-hedge')])
        key = ('BTC', 'HYPERLIQUID', 'GATE')
        self.assertEqual(pairs[key]['boros-hedge'], 0.1224)
        self.assertEqual(pairs[key]['unattributed'], 0)
        self.assertEqual(booked['GATE_FUTURE_BTC_USDT'], 0.1224)
        self.assertEqual(gaps, [])
        self.assertIsNone(book.ownership_note(key, pairs[key]))

    def test_an_unattributed_note_does_not_imply_missing_hedge_or_claim(self):
        key = ('BTC', 'HYPERLIQUID', 'GATE')
        ownership = {'funding-two-leg': 0.0, 'boros-hedge': 0.0, 'unattributed': 0.1224}
        note = book.ownership_note(key, ownership)
        self.assertIn('未归属切片', note)
        self.assertIn('未归属不等于未对冲', note)


class UnbookedTest(unittest.TestCase):
    def test_a_remainder_on_both_sides_is_a_position(self):
        live = {'HYPERLIQUID_FUTURE_ETH_USDC': -8.091, 'BINANCE_FUTURE_ETH_USDT': 8.091}
        booked = {'HYPERLIQUID_FUTURE_ETH_USDC': 4.464, 'BINANCE_FUTURE_ETH_USDT': 4.464}
        pairs, gaps = book.unbooked_pairs(live, booked)
        self.assertAlmostEqual(pairs[('ETH', 'HYPERLIQUID', 'BINANCE')], 3.627)
        self.assertEqual(gaps, [])

    def test_a_lone_remainder_is_named_not_dropped(self):
        live = {'GATE_FUTURE_BTC_USDT': 0.2, 'LIGHTER_FUTURE_BTC_USDC': -0.1}
        # `booked` is a positive quantity per contract, whichever side the slice holds.
        booked = {'GATE_FUTURE_BTC_USDT': 0.1, 'LIGHTER_FUTURE_BTC_USDC': 0.1}
        pairs, gaps = book.unbooked_pairs(live, booked)
        self.assertEqual(pairs, {})
        self.assertTrue(any('unpaired BTC long on GATE' in g for g in gaps))

    def test_booked_and_live_agreeing_is_silence(self):
        live = {'BYBIT_FUTURE_HYPE_USDT': 79.84, 'HYPERLIQUID_FUTURE_HYPE_USDC': -79.84}
        booked = {'BYBIT_FUTURE_HYPE_USDT': 79.84, 'HYPERLIQUID_FUTURE_HYPE_USDC': 79.84}
        self.assertEqual(book.unbooked_pairs(live, booked), ({}, []))

    def test_multiple_possible_pairs_are_a_gap_not_a_greedy_guess(self):
        live = {'HYPERLIQUID_FUTURE_BTC_USDC': -1, 'OKX_FUTURE_BTC_USDT': -2,
                'GATE_FUTURE_BTC_USDT': 1, 'BINANCE_FUTURE_BTC_USDT': 2}
        pairs, gaps = book.unbooked_pairs(live, {})
        self.assertEqual(pairs, {})
        self.assertTrue(any('ambiguous unattributed BTC residuals' in g for g in gaps))

    def test_a_unique_boros_pair_disambiguates_before_the_plain_remainder(self):
        live = {'HYPERLIQUID_FUTURE_BTC_USDC': -1, 'OKX_FUTURE_BTC_USDT': -2,
                'GATE_FUTURE_BTC_USDT': 1, 'BINANCE_FUTURE_BTC_USDT': 2}
        boros = {'BTC': [leg(243, 'HYPERLIQUID', 'SHORT', 1, 0.03,
                             spread=['HYPERLIQUID', 'GATE'])]}
        pairs, gaps = book.unbooked_pairs(live, {}, boros, NOW_SEC)
        self.assertEqual(pairs, {('BTC', 'HYPERLIQUID', 'GATE'): 1,
                                 ('BTC', 'OKX', 'BINANCE'): 2})
        self.assertEqual(gaps, [])


class PageSpreadTest(unittest.TestCase):
    ROW = {'underlying': 'ETH', 'venues': [
        {'venue': 'LIGHTER', 'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'apr': 0.0788},
        {'venue': 'OKX', 'symbol': 'OKX_FUTURE_ETH_USDT', 'apr': 0.0205}]}

    def test_short_minus_long_in_percent(self):
        apr, why = book.page_spread(self.ROW, 'LIGHTER', 'OKX',
                                      {'LIGHTER': {'USDC'}, 'OKX': {'USDT'}})
        self.assertAlmostEqual(apr, 5.83, places=6)
        self.assertIsNone(why)

    def test_an_unquoted_venue_is_a_gap(self):
        apr, why = book.page_spread(self.ROW, 'LIGHTER', 'DERIBIT', {})
        self.assertIsNone(apr)
        self.assertIn('DERIBIT', why)

    def test_the_other_contract_is_a_gap_not_a_guess(self):
        # BINANCE lists both USDT and USDC; the page keeps whichever it saw first.
        row = {'underlying': 'ETH', 'venues': [
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDC', 'apr': 0.04},
            {'venue': 'OKX', 'symbol': 'OKX_FUTURE_ETH_USDT', 'apr': 0.02}]}
        apr, why = book.page_spread(row, 'BINANCE', 'OKX', {'BINANCE': {'USDT'}})
        self.assertIsNone(apr)
        self.assertIn('USDC', why)

    def test_no_row_is_a_gap(self):
        apr, why = book.page_spread(None, 'LIGHTER', 'OKX', {})
        self.assertIsNone(apr)
        self.assertIn('no row', why)


class WindowTest(unittest.TestCase):
    def test_an_hourly_series_annualises_over_the_window(self):
        # 24 settlements of +1e-5 against 0 is 2.4e-4 over one day = 8.76 % a year.
        self.assertAlmostEqual(windows.window_apr(hourly(1e-5, 24), hourly(0, 24), 24, NOW), 8.76, places=6)

    def test_an_eight_hour_series_annualises_the_same_way(self):
        short = [(NOW - 16 * HOUR, 1e-4, None), (NOW - 8 * HOUR, 1e-4, None), (NOW, 1e-4, None)]
        long_ = [(NOW - 16 * HOUR, 0, None), (NOW - 8 * HOUR, 0, None), (NOW, 0, None)]
        self.assertAlmostEqual(windows.window_apr(short, long_, 24, NOW), 10.95, places=6)

    def test_the_long_leg_yielding_more_is_negative(self):
        self.assertAlmostEqual(windows.window_apr(hourly(0, 24), hourly(1e-5, 24), 24, NOW), -8.76, places=6)

    def test_a_thirty_day_window_divides_by_thirty_days(self):
        # 30 settlements of 1e-5 over 720 h is 0.365 % a year, not 8.76 %.
        self.assertAlmostEqual(windows.window_apr(hourly(1e-5, 30), hourly(0, 30), 720, NOW), 0.365, places=6)

    def test_no_settlement_inside_the_window_is_a_gap(self):
        old = hourly(1e-5, 5, start=NOW - 40 * HOUR)
        self.assertIsNone(windows.window_apr(old, hourly(0, 24), 24, NOW))

    def test_settlements_older_than_the_window_are_not_counted(self):
        rows = [(NOW - 48 * HOUR, 1.0, None)] + hourly(1e-5, 24)
        self.assertAlmostEqual(windows.window_apr(rows, hourly(0, 24), 24, NOW), 8.76, places=6)


class CoverageTest(unittest.TestCase):
    def test_counts_only_what_landed_in_the_window(self):
        rows = [(NOW - 30 * HOUR, 1e-5, None)] + hourly(1e-5, 24)
        got = windows.coverage(rows, 24, NOW)
        self.assertEqual(got['settlements'], 24)
        self.assertEqual(got['age_hours'], 0.0)  # the series ends at NOW

    def test_a_quiet_leg_reports_nothing_rather_than_zero(self):
        self.assertEqual(windows.coverage(hourly(1e-5, 3, start=NOW - 50 * HOUR), 24, NOW),
                         {'settlements': 0, 'last': None, 'age_hours': None})

    def test_a_series_behind_its_own_cadence_reports_its_age(self):
        self.assertAlmostEqual(windows.staleness(hourly(1e-5, 5, start=NOW - 30 * HOUR), NOW), 26.0)
        self.assertIsNone(windows.staleness(hourly(1e-5, 24), NOW))

    def test_eight_hour_cadence_gets_eight_hours_of_grace(self):
        rows = [(NOW - 30 * HOUR, 1e-5, None)]
        self.assertIsNone(windows.staleness(rows, NOW))  # one settlement: no cadence to judge by


MAT = 1_798_156_800  # 2026-12-25T00:00Z, in seconds like the asset-view maturity
NOW_SEC = MAT - 25 * 86_400


def leg(market, venue, side, size, entry, fee=0.001, spread=None, maturity=MAT, notional=1000.0):
    return {'marketId': market, 'venue': venue, 'side': side, 'sizeToken': size, 'entryApr': entry,
            'settleFeeApr': fee, 'spreadVenues': spread, 'maturity': maturity, 'notionalUsd': notional}


def one_cover(legs, short, long_, qty):
    covers = book.boros_covers(legs, short, long_, qty, NOW_SEC)
    if len(covers) != 1:
        raise AssertionError(f'expected one cover, got {covers}')
    return covers[0]


class BorosPairTest(unittest.TestCase):
    def test_a_short_spread_hedges_short_venue_zero(self):
        # Verified against the Position page: BTC market 243 (SHORT spread HL-GATE) sits on
        # a perp pair that is short HYPERLIQUID and long GATE.
        self.assertEqual(book.boros_pair(leg(243, 'HYPERLIQUID', 'SHORT', 0.12, 0.029,
                                                spread=['HYPERLIQUID', 'GATE'])),
                         ('HYPERLIQUID', 'GATE'))

    def test_a_long_spread_hedges_the_other_way_round(self):
        self.assertEqual(book.boros_pair(leg(244, 'HYPERLIQUID', 'LONG', 0.12, 0.029,
                                                spread=['HYPERLIQUID', 'GATE'])),
                         ('GATE', 'HYPERLIQUID'))

    def test_a_single_market_leg_has_no_pair_of_its_own(self):
        self.assertIsNone(book.boros_pair(leg(128, 'HYPERLIQUID', 'SHORT', 3.6, 0.08)))


class NetCarryTest(unittest.TestCase):
    def test_a_short_leg_receives_its_entry_rate_net_of_the_settlement_fee(self):
        self.assertAlmostEqual(book.net_carry(leg(1, 'HYPERLIQUID', 'SHORT', 1, 0.0798)), 0.0788)

    def test_a_long_leg_pays_its_entry_rate(self):
        self.assertAlmostEqual(book.net_carry(leg(2, 'BINANCE', 'LONG', 1, 0.0475)), -0.0485)

    def test_an_unpriced_leg_locks_nothing(self):
        self.assertIsNone(book.net_carry(leg(3, 'BINANCE', 'LONG', 1, None)))


class BorosCoverTest(unittest.TestCase):
    def test_two_singles_lock_the_rate_difference(self):
        legs = [leg(128, 'HYPERLIQUID', 'SHORT', 3.627131, 0.07983326958779685),
                leg(129, 'BINANCE', 'LONG', 3.627131, 0.047492109447392586)]
        got = one_cover(legs, 'HYPERLIQUID', 'BINANCE', 8.091)
        self.assertAlmostEqual(got['qty'], 3.627131)
        self.assertAlmostEqual(got['rate'], 0.03034116014040426)  # the page's own 3.034 %
        self.assertEqual(got['kind'], 'singles')
        self.assertEqual(sorted(got['markets']), [128, 129])

    def test_the_spread_leg_matching_the_pair_size_wins(self):
        # Two live spread legs on the same venues; the 0.1224 pair must take market 243,
        # not the larger 0.1837 leg (the page pairs them the same way).
        legs = [leg(233, 'HYPERLIQUID', 'SHORT', 0.18374247, 0.032103765558265246, fee=0.002,
                    spread=['HYPERLIQUID', 'GATE'], maturity=1_795_737_600),
                leg(243, 'HYPERLIQUID', 'SHORT', 0.1224215, 0.029147340066184517, fee=0.002,
                    spread=['HYPERLIQUID', 'GATE'])]
        got = one_cover(legs, 'HYPERLIQUID', 'GATE', 0.1224)
        self.assertEqual(got['markets'], [243])
        self.assertAlmostEqual(got['rate'], 0.027147340066184515)
        self.assertAlmostEqual(got['qty'], 0.1224)

    def test_a_pair_larger_than_its_cover_reports_only_the_covered_size(self):
        legs = [leg(128, 'HYPERLIQUID', 'SHORT', 1.0, 0.08), leg(129, 'BINANCE', 'LONG', 4.0, 0.05)]
        got = one_cover(legs, 'HYPERLIQUID', 'BINANCE', 8.0)
        self.assertAlmostEqual(got['qty'], 1.0)

    def test_one_side_alone_does_not_lock_anything(self):
        legs = [leg(128, 'HYPERLIQUID', 'SHORT', 3.0, 0.08)]
        self.assertEqual(book.boros_covers(legs, 'HYPERLIQUID', 'BINANCE', 3.0, NOW_SEC), [])

    def test_a_matured_leg_hedges_nothing(self):
        # The ETH GATE-HYPERLIQUID perp is floating again because market 232 matured.
        legs = [leg(232, 'HYPERLIQUID', 'SHORT', 0.41, 0.035, spread=['HYPERLIQUID', 'GATE'],
                    maturity=NOW_SEC - 86_400)]
        self.assertEqual(book.boros_covers(legs, 'HYPERLIQUID', 'GATE', 0.41, NOW_SEC), [])

    def test_a_leg_on_another_pair_is_not_borrowed(self):
        legs = [leg(243, 'HYPERLIQUID', 'SHORT', 0.1224, 0.029, spread=['HYPERLIQUID', 'GATE'])]
        self.assertEqual(book.boros_covers(legs, 'HYPERLIQUID', 'BYBIT', 0.1224, NOW_SEC), [])

    def test_mixed_spread_maturities_become_separate_locked_tranches(self):
        legs = [leg(243, 'HYPERLIQUID', 'SHORT', 1, 0.03, spread=['HYPERLIQUID', 'GATE']),
                leg(244, 'HYPERLIQUID', 'SHORT', 1, 0.04, spread=['HYPERLIQUID', 'GATE'],
                    maturity=MAT + 86_400)]
        got = book.boros_covers(legs, 'HYPERLIQUID', 'GATE', 2, NOW_SEC)
        self.assertEqual([c['qty'] for c in got], [1, 1])
        self.assertEqual({c['maturity'] for c in got}, {MAT, MAT + 86_400})
        self.assertNotEqual(got[0]['rate'], got[1]['rate'])

    def test_singles_can_cover_the_rest_after_a_partial_spread(self):
        legs = [leg(243, 'HYPERLIQUID', 'SHORT', 1, 0.03, spread=['HYPERLIQUID', 'GATE']),
                leg(128, 'HYPERLIQUID', 'SHORT', 1, 0.08),
                leg(129, 'GATE', 'LONG', 1, 0.05)]
        got = book.boros_covers(legs, 'HYPERLIQUID', 'GATE', 2, NOW_SEC)
        self.assertEqual([c['kind'] for c in got], ['spread', 'singles'])
        self.assertEqual(sum(c['qty'] for c in got), 2)

    def test_singles_at_different_maturities_are_not_blended(self):
        legs = [leg(128, 'HYPERLIQUID', 'SHORT', 1, 0.08),
                leg(129, 'BINANCE', 'LONG', 1, 0.05, maturity=MAT + 86_400)]
        self.assertEqual(book.boros_covers(legs, 'HYPERLIQUID', 'BINANCE', 1, NOW_SEC), [])

    def test_funding_two_leg_ownership_stays_floating_even_with_boros(self):
        ownership = {'funding-two-leg': 1.0, 'boros-hedge': 0.0, 'unattributed': 0.0}
        legs = [leg(243, 'HYPERLIQUID', 'SHORT', 1, 0.03, spread=['HYPERLIQUID', 'GATE'])]
        covers, rest = book.split_coverage(ownership, legs, 'HYPERLIQUID', 'GATE', NOW_SEC)
        self.assertEqual(covers, [])
        self.assertEqual(rest, 1)

    def test_only_the_unattributed_part_is_coverable(self):
        ownership = {'funding-two-leg': 1.0, 'boros-hedge': 0.0, 'unattributed': 1.0}
        legs = [leg(243, 'HYPERLIQUID', 'SHORT', 1, 0.03, spread=['HYPERLIQUID', 'GATE'])]
        covers, rest = book.split_coverage(ownership, legs, 'HYPERLIQUID', 'GATE', NOW_SEC)
        self.assertEqual(sum(c['qty'] for c in covers), 1)
        self.assertEqual(rest, 1)


class UnmatchedBorosTest(unittest.TestCase):
    def test_a_spread_leg_larger_than_its_pair_is_named(self):
        boros = {'BTC': [leg(233, 'HYPERLIQUID', 'SHORT', 0.18374247, 0.032,
                             spread=['HYPERLIQUID', 'GATE'], notional=10_900)]}
        locked = [{'base': 'BTC', 'short': 'HYPERLIQUID', 'long': 'GATE', 'qty': 0.1224,
                   'kind': 'spread'}]
        out = book.unmatched_boros(boros, locked, NOW_SEC)
        self.assertEqual(len(out), 1)
        self.assertIn('0.0613', out[0])

    def test_a_fully_paired_leg_is_silent(self):
        boros = {'BTC': [leg(243, 'HYPERLIQUID', 'SHORT', 0.1224, 0.029,
                             spread=['HYPERLIQUID', 'GATE'], notional=7_267)]}
        locked = [{'base': 'BTC', 'short': 'HYPERLIQUID', 'long': 'GATE', 'qty': 0.1224,
                   'kind': 'spread'}]
        self.assertEqual(book.unmatched_boros(boros, locked, NOW_SEC), [])

    def test_dust_singles_are_not_reported(self):
        boros = {'ETH': [leg(196, 'HYPERLIQUID', 'SHORT', 0.0008, 0.07, notional=1.0)]}
        self.assertEqual(book.unmatched_boros(boros, [], NOW_SEC), [])

    def test_a_live_single_with_no_perp_is_reported(self):
        boros = {'ETH': [leg(128, 'HYPERLIQUID', 'SHORT', 3.6, 0.08, notional=5_900)]}
        out = book.unmatched_boros(boros, [], NOW_SEC)
        self.assertEqual(len(out), 1)
        self.assertIn('HYPERLIQUID', out[0])


if __name__ == '__main__':
    unittest.main()
