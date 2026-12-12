"""Offline checks for the spread page's legs: the page prices one contract per
venue, so a held quote it does not quote — or two held quotes at one venue —
is a gap or an ambiguity, never the other contract's rate. No network."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / '.agents/skills/review-floating-spreads'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


book = load('pairbook', SKILL / 'pairbook.py')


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
        apr, why = book.page_spread(self.ROW, 'LIGHTER', 'DERIBIT',
                                      {'LIGHTER': {'USDC'}, 'DERIBIT': {'USDC'}})
        self.assertIsNone(apr)
        self.assertIn('DERIBIT', why)
        self.assertIn('no current rate', why)

    def test_the_other_contract_is_a_gap_not_a_guess(self):
        # BINANCE lists both USDT and USDC; the page keeps whichever it saw first.
        row = {'underlying': 'ETH', 'venues': [
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDC', 'apr': 0.04},
            {'venue': 'OKX', 'symbol': 'OKX_FUTURE_ETH_USDT', 'apr': 0.02}]}
        apr, why = book.page_spread(row, 'BINANCE', 'OKX', {'BINANCE': {'USDT'}})
        self.assertIsNone(apr)
        self.assertIn('USDC', why)

    def test_both_held_quotes_are_ambiguous_not_the_pages_pick(self):
        # Holding both quotes at one venue: even a page leg in one of them
        # prices only part of the book — ambiguous, like the settled windows.
        row = {'underlying': 'ETH', 'venues': [
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDT', 'apr': 0.04},
            {'venue': 'OKX', 'symbol': 'OKX_FUTURE_ETH_USDT', 'apr': 0.02}]}
        apr, why = book.page_spread(row, 'BINANCE', 'OKX', {'BINANCE': {'USDT', 'USDC'}})
        self.assertIsNone(apr)
        self.assertIn('multiple held quotes', why)

    def test_page_leg_prices_one_venue_at_a_time(self):
        apr, why = book.page_leg(self.ROW, 'LIGHTER', {'USDC'})
        self.assertEqual((apr, why), (0.0788, None))
        apr, why = book.page_leg(self.ROW, 'OKX', {'USDC'})
        self.assertIsNone(apr)
        self.assertIn('OKX USDT', why)

    def test_no_row_is_a_gap(self):
        apr, why = book.page_spread(None, 'LIGHTER', 'OKX',
                                      {'LIGHTER': {'USDC'}, 'OKX': {'USDT'}})
        self.assertIsNone(apr)
        self.assertIn('no row', why)

    def test_multiple_held_quotes_are_named_even_without_a_page_leg(self):
        # The ambiguity is the reason `now` is blank, whether or not the page
        # has a row or a leg for the venue — not the page's absence.
        apr, why = book.page_leg(self.ROW, 'DERIBIT', {'USDT', 'USDC'})
        self.assertIsNone(apr)
        self.assertIn('multiple held quotes', why)
        apr, why = book.page_leg(None, 'BINANCE', {'USDT', 'USDC'})
        self.assertIsNone(apr)
        self.assertIn('multiple held quotes', why)

    def test_no_held_quote_recorded_is_a_gap_not_the_pages_pick(self):
        # No recorded held quote: the page's contract proves nothing about
        # the contract we hold, so it cannot price the leg.
        apr, why = book.page_leg(self.ROW, 'LIGHTER', set())
        self.assertIsNone(apr)
        self.assertIn('no held quote', why)
        apr, why = book.page_leg(self.ROW, 'LIGHTER', None)
        self.assertIsNone(apr)
        self.assertIn('no held quote', why)


if __name__ == '__main__':
    unittest.main()
