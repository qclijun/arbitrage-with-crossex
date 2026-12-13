"""Report-level ownership checks with mocked terminal reads; no live account or network."""
import importlib.util
import io
import json
from pathlib import Path
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / '.agents/skills/review-floating-spreads'
sys.path.insert(0, str(SKILL))
spec = importlib.util.spec_from_file_location('review_floating_spreads_report', SKILL / 'spreads.py')
spreads = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spreads)

NOW_MS = 1_795_996_800_000
MATURITY = 1_798_156_800
ADDRESS = '0x' + '0' * 40


def position(symbol, qty):
    return {'symbol': symbol, 'positionQty': str(qty), 'positionValue': str(abs(qty) * 80_000)}


def run_report(slices, positions=None, boros_legs=None, rates_calls=None,
               page_rows=None, current_calls=None, current_value=None):
    boros_leg = {'marketId': 243, 'venue': 'HYPERLIQUID', 'side': 'SHORT', 'sizeToken': 0.1224,
                 'entryApr': 0.03, 'settleFeeApr': 0.001, 'spreadVenues': ['HYPERLIQUID', 'GATE'],
                 'maturity': MATURITY, 'notionalUsd': 10_000}
    if positions is None:
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('GATE_FUTURE_BTC_USDT', 0.1224)]
    if boros_legs is None:
        boros_legs = [boros_leg]

    def fake_api(path, timeout):
        if path == '/api/slices':
            return {'slices': slices}
        if path == '/api/positions':
            return {'positions': positions}
        if path == f'/api/asset-view/{ADDRESS}':
            return {'assets': [{'base': 'BTC', 'borosOpen': boros_legs}]}
        if path == '/api/funding-spreads':
            return {'rows': page_rows or []}
        raise AssertionError(path)

    def fake_rates(http, venue, base, since, now, quote=None):
        if rates_calls is not None:
            rates_calls.append((venue, base, quote))
        return []

    def fake_current(http, venue, base, quote):
        if current_calls is not None:
            current_calls.append((venue, base, quote))
        if venue in ('BINANCE', 'GATE') and current_value is not None:
            return current_value
        raise spreads.Gap(f'{venue} current rate: held contract {base}{quote} is not read directly')

    with mock.patch.object(spreads, 'api', side_effect=fake_api), \
            mock.patch.object(spreads, 'risk_root', return_value=ADDRESS), \
            mock.patch.object(spreads, 'rates', side_effect=fake_rates), \
            mock.patch.object(spreads, 'current_apr', side_effect=fake_current), \
            mock.patch.object(spreads.time, 'time', return_value=NOW_MS / 1000), \
            mock.patch('sys.argv', ['spreads.py', '--json']), \
            mock.patch('sys.stdout', new_callable=io.StringIO) as out:
        rc = spreads.main()
    return rc, json.loads(out.getvalue())


class OwnershipReportTest(unittest.TestCase):
    def test_claimed_boros_hedge_is_locked_without_an_unattributed_warning(self):
        slices = [{'id': 'claim:one', 'kind': 'boros-hedge', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'GATE_FUTURE_BTC_USDT', 'side': 'long', 'qty': '0.1224'},
        ]}]
        rc, report = run_report(slices)
        self.assertEqual(rc, 0)
        self.assertEqual(report['warnings'], [])
        self.assertEqual(report['gaps'], [])
        self.assertEqual(len(report['locked']), 1)
        self.assertEqual(report['locked'][0]['pairOwnership']['boros-hedge'], 0.1224)
        self.assertEqual(report['locked'][0]['pairOwnership']['unattributed'], 0)
        self.assertEqual(report['floating'], [])

    def test_unattributed_boros_residual_is_locked_but_keeps_an_ownership_note(self):
        rc, report = run_report([])
        self.assertEqual(rc, 0)
        self.assertEqual(report['gaps'], [])
        self.assertEqual(len(report['locked']), 1)
        self.assertEqual(report['locked'][0]['pairOwnership']['unattributed'], 0.1224)
        self.assertEqual(len(report['warnings']), 1)
        self.assertIn('未归属不等于未对冲', report['warnings'][0])

    def test_wholly_ambiguous_book_returns_its_gap_instead_of_no_pairs(self):
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -1), position('OKX_FUTURE_BTC_USDT', -2),
                     position('GATE_FUTURE_BTC_USDT', 1), position('BINANCE_FUTURE_BTC_USDT', 2)]
        rc, report = run_report([], positions, [])
        self.assertEqual(rc, 2)
        self.assertEqual(report['locked'], [])
        self.assertEqual(report['floating'], [])
        self.assertIn('ambiguous unattributed BTC residuals', report['gaps'][0])

    def test_settled_windows_measure_the_held_quote_contract(self):
        # A Binance USDC leg must read BTCUSDC settlements, not the BTCUSDT
        # default the venue mapping falls back to.
        slices = [{'id': 'fs-usdc', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        calls = []
        run_report(slices, positions, [], rates_calls=calls)
        self.assertIn(('BINANCE', 'BTC', 'USDC'), calls)
        self.assertIn(('HYPERLIQUID', 'BTC', 'USDC'), calls)

    def test_two_held_quotes_at_one_venue_leave_the_windows_unknown(self):
        # The pair book aggregates by venue, but USDT and USDC settle on
        # different series — guessing either one prices the wrong contract.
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
        calls = []
        rc, report = run_report(slices, positions, [], rates_calls=calls)
        self.assertEqual(rc, 2)
        self.assertEqual(len(report['floating']), 1)
        self.assertTrue(all(v is None for v in report['floating'][0]['windows'].values()))
        self.assertFalse(any(v == 'BINANCE' for v, _, _ in calls))
        self.assertTrue(any('multiple held quotes' in g and 'BINANCE' in g for g in report['gaps']))

    def test_now_reads_the_held_quote_direct_when_the_page_quotes_the_other(self):
        # The page keeps one contract per venue (USDT first), so a held Binance
        # USDC leg has no page rate: read BTCUSDC direct, never borrow BTCUSDT.
        slices = [{'id': 'fs-usdc', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        page_rows = [{'underlying': 'BTC', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_BTC_USDT', 'apr': 0.05}]}]
        calls = []
        _, report = run_report(slices, positions, [], page_rows=page_rows,
                               current_calls=calls, current_value=0.02)
        self.assertAlmostEqual(report['floating'][0]['now'], 8.0)
        self.assertEqual(calls, [('BINANCE', 'BTC', 'USDC')])
        self.assertFalse(any('spread page quotes BINANCE' in g for g in report['gaps']))

    def test_now_reads_the_held_quote_direct_when_the_page_has_no_leg_for_it(self):
        # The page row exists but carries no BINANCE leg at all: the held
        # BTCUSDC contract is still read direct, like the quote-mismatch case.
        slices = [{'id': 'fs-usdc', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_BTC_USDC', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('BINANCE_FUTURE_BTC_USDC', 0.1224)]
        page_rows = [{'underlying': 'BTC', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10}]}]
        calls = []
        _, report = run_report(slices, positions, [], page_rows=page_rows,
                               current_calls=calls, current_value=0.02)
        self.assertAlmostEqual(report['floating'][0]['now'], 8.0)
        self.assertEqual(calls, [('BINANCE', 'BTC', 'USDC')])
        self.assertFalse(any('current rate' in g for g in report['gaps']))

    def test_now_reads_the_held_gate_contract_direct_when_the_page_has_no_leg_for_it(self):
        # The page row exists but carries no GATE leg (its bulk feed failed
        # that round): the held BTC_USDT contract is still read direct.
        slices = [{'id': 'fs-gate', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'GATE_FUTURE_BTC_USDT', 'side': 'long', 'qty': '0.1224'},
        ]}]
        positions = [position('HYPERLIQUID_FUTURE_BTC_USDC', -0.1224),
                     position('GATE_FUTURE_BTC_USDT', 0.1224)]
        page_rows = [{'underlying': 'BTC', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_BTC_USDC', 'apr': 0.10}]}]
        calls = []
        _, report = run_report(slices, positions, [], page_rows=page_rows,
                               current_calls=calls, current_value=0.02)
        self.assertAlmostEqual(report['floating'][0]['now'], 8.0)
        self.assertEqual(calls, [('GATE', 'BTC', 'USDT')])
        self.assertFalse(any('current rate' in g for g in report['gaps']))

    def test_now_stays_unknown_when_both_quotes_are_held_at_one_venue(self):
        # Both quotes held: the page leg prices only part of the book, so `now`
        # is ambiguous like the settled windows — no direct read guessed either.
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
        calls = []
        _, report = run_report(slices, positions, [], page_rows=page_rows,
                               current_calls=calls, current_value=0.02)
        self.assertIsNone(report['floating'][0]['now'])
        self.assertFalse(any(v == 'BINANCE' for v, _, _ in calls))
        self.assertTrue(any('current rate' in g and 'multiple held quotes' in g and 'BINANCE' in g
                            for g in report['gaps']))

    def test_two_pairs_sharing_a_venue_in_different_quotes_price_per_pair(self):
        # Regression (2026-12-13): ETH HYPERLIQUID/BINANCE held ETHUSDT and ETH
        # LIGHTER/BINANCE held ETHUSDC. A book-wide (coin, venue) quote set
        # branded BOTH pairs UNKNOWN; each pair's own leg quote is unambiguous.
        slices = [
            {'id': 'fs-t', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_ETH_USDC', 'side': 'short', 'qty': '0.1224'},
                {'contract': 'BINANCE_FUTURE_ETH_USDT', 'side': 'long', 'qty': '0.1224'}]},
            {'id': 'fs-c', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'LIGHTER_FUTURE_ETH_USDC', 'side': 'short', 'qty': '0.1224'},
                {'contract': 'BINANCE_FUTURE_ETH_USDC', 'side': 'long', 'qty': '0.1224'}]},
        ]
        positions = [position('HYPERLIQUID_FUTURE_ETH_USDC', -0.1224),
                     position('LIGHTER_FUTURE_ETH_USDC', -0.1224),
                     position('BINANCE_FUTURE_ETH_USDT', 0.1224),
                     position('BINANCE_FUTURE_ETH_USDC', 0.1224)]
        page_rows = [{'underlying': 'ETH', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'LIGHTER', 'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDT', 'apr': 0.05}]}]
        calls, currents = [], []
        _, report = run_report(slices, positions, [], rates_calls=calls,
                               page_rows=page_rows, current_calls=currents, current_value=0.02)
        self.assertEqual(len(report['floating']), 2)
        by_pair = {(r['short'], r['long']): r for r in report['floating']}
        self.assertAlmostEqual(by_pair[('HYPERLIQUID', 'BINANCE')]['now'], 5.0)
        self.assertAlmostEqual(by_pair[('LIGHTER', 'BINANCE')]['now'], 8.0)
        self.assertIn(('BINANCE', 'ETH', 'USDT'), calls)
        self.assertIn(('BINANCE', 'ETH', 'USDC'), calls)
        self.assertFalse(any('multiple held quotes' in g for g in report['gaps']))

    def test_unattributed_residual_prices_its_own_quote_at_a_shared_venue(self):
        # The LIGHTER/BINANCE leg exists only as an unattributed residual in
        # ETHUSDC while a sliced pair holds ETHUSDT at the same venue: the
        # residual's contract, not the venue's other pair, decides its series.
        slices = [{'id': 'fs-t', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_ETH_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'BINANCE_FUTURE_ETH_USDT', 'side': 'long', 'qty': '0.1224'}]}]
        positions = [position('HYPERLIQUID_FUTURE_ETH_USDC', -0.1224),
                     position('LIGHTER_FUTURE_ETH_USDC', -0.5),
                     position('BINANCE_FUTURE_ETH_USDT', 0.1224),
                     position('BINANCE_FUTURE_ETH_USDC', 0.5)]
        page_rows = [{'underlying': 'ETH', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'LIGHTER', 'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDT', 'apr': 0.05}]}]
        calls = []
        _, report = run_report(slices, positions, [], rates_calls=calls,
                               page_rows=page_rows, current_value=0.02)
        by_pair = {(r['short'], r['long']): r for r in report['floating']}
        self.assertAlmostEqual(by_pair[('LIGHTER', 'BINANCE')]['now'], 8.0)
        self.assertIn(('BINANCE', 'ETH', 'USDC'), calls)
        self.assertFalse(any('multiple held quotes' in g for g in report['gaps']))

    def test_sliced_pair_merges_its_same_quote_residual_beside_an_other_quote_pair(self):
        # Regression for the exact 2026-12-13 book: HYPERLIQUID/BINANCE is a
        # sliced ETHUSDT leg (4.464) plus a same-quote unattributed residual
        # (3.627) merging into the SAME pair key, while LIGHTER/BINANCE holds
        # ETHUSDC (1.344). The residual quotes must union into the sliced
        # pair (not replace it, not leak the other pair's quote into it).
        slices = [
            {'id': 'fs-t', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'HYPERLIQUID_FUTURE_ETH_USDC', 'side': 'short', 'qty': '4.464'},
                {'contract': 'BINANCE_FUTURE_ETH_USDT', 'side': 'long', 'qty': '4.464'}]},
            {'id': 'fs-c', 'kind': 'funding-two-leg', 'legs': [
                {'contract': 'LIGHTER_FUTURE_ETH_USDC', 'side': 'short', 'qty': '1.344'},
                {'contract': 'BINANCE_FUTURE_ETH_USDC', 'side': 'long', 'qty': '1.344'}]},
        ]
        positions = [position('HYPERLIQUID_FUTURE_ETH_USDC', -8.091),
                     position('LIGHTER_FUTURE_ETH_USDC', -1.344),
                     position('BINANCE_FUTURE_ETH_USDT', 8.091),
                     position('BINANCE_FUTURE_ETH_USDC', 1.344)]
        page_rows = [{'underlying': 'ETH', 'venues': [
            {'venue': 'HYPERLIQUID', 'symbol': 'HYPERLIQUID_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'LIGHTER', 'symbol': 'LIGHTER_FUTURE_ETH_USDC', 'apr': 0.10},
            {'venue': 'BINANCE', 'symbol': 'BINANCE_FUTURE_ETH_USDT', 'apr': 0.05}]}]
        calls = []
        _, report = run_report(slices, positions, [], rates_calls=calls,
                               page_rows=page_rows, current_value=0.02)
        self.assertEqual(len(report['floating']), 2)
        by_pair = {(r['short'], r['long']): r for r in report['floating']}
        merged = by_pair[('HYPERLIQUID', 'BINANCE')]
        self.assertAlmostEqual(merged['pairOwnership']['funding-two-leg'], 4.464)
        self.assertAlmostEqual(merged['pairOwnership']['unattributed'], 3.627)
        self.assertAlmostEqual(merged['qty'], 8.091)
        self.assertAlmostEqual(merged['notional'], 8.091 * 80_000)  # priced via its own contract id
        self.assertAlmostEqual(merged['now'], 5.0)
        self.assertAlmostEqual(by_pair[('LIGHTER', 'BINANCE')]['now'], 8.0)
        self.assertIn(('BINANCE', 'ETH', 'USDT'), calls)
        self.assertIn(('BINANCE', 'ETH', 'USDC'), calls)
        self.assertFalse(any('multiple held quotes' in g for g in report['gaps']))

    def test_partial_window_coverage_is_explicit_in_the_totals(self):
        slices = [{'id': 'fs-one', 'kind': 'funding-two-leg', 'legs': [
            {'contract': 'HYPERLIQUID_FUTURE_BTC_USDC', 'side': 'short', 'qty': '0.1224'},
            {'contract': 'GATE_FUTURE_BTC_USDT', 'side': 'long', 'qty': '0.1224'},
        ]}]
        rc, report = run_report(slices, boros_legs=[])
        self.assertEqual(rc, 2)
        self.assertEqual(len(report['floating']), 1)
        coverage = report['totals']['floating']['coverage']['24']
        self.assertEqual(coverage['pricedRows'], 0)
        self.assertEqual(coverage['rows'], 1)
        self.assertEqual(coverage['pricedNotional'], 0)
        self.assertGreater(coverage['totalNotional'], 0)


class CurrentNoteTest(unittest.TestCase):
    def test_zero_deribit_quote_explains_the_damper_instead_of_calling_it_a_proxy(self):
        row = {'venues': [{'venue': 'LIGHTER', 'apr': 0.1}, {'venue': 'DERIBIT', 'apr': 0}]}
        note = spreads.current_notes(row, 'LIGHTER', 'DERIBIT')[0]
        self.assertIn('±0.025% 阻尼区', note)
        self.assertIn('有效值', note)
        self.assertNotIn('单边年化', note)

    def test_nonzero_deribit_quote_needs_no_note(self):
        row = {'venues': [{'venue': 'LIGHTER', 'apr': 0.1}, {'venue': 'DERIBIT', 'apr': 0.02}]}
        self.assertEqual(spreads.current_notes(row, 'LIGHTER', 'DERIBIT'), [])


if __name__ == '__main__':
    unittest.main()
