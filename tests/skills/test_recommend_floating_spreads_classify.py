"""Offline unit tests for recommend-floating-spreads classification buckets."""

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REC_DIR = str(ROOT / '.agents/skills/recommend-floating-spreads')
if REC_DIR not in sys.path:
    sys.path.insert(0, REC_DIR)

import screen_sources  # noqa: E402


class ScreenClassifyTest(unittest.TestCase):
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
                # Instantaneous now<=0 with no other hard trap: timing warning
                # only, so it lands in Watch rather than Recommended or Avoid.
                'id': 'eth_lb_rev', 'coin': 'ETH', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDC',
                'rank30d': 25, 'rank7d': 52, 'apr90d': 3.1, 'apr30d': 3.5, 'apr7d': 3.8, 'apr24h': 5.9, 'aprNow': -1.64,
                'currentReversed': True, 'executionBlockers': [], 'rateEstimate': True,
                'role': base_role,
                'stability': {'totalDays30': 30, 'posDays30': 26, 'minDaily30': -3.14},
                'book': {'liveEntrySpreadBp': 2.51, 'entrySpread24hMedBp': 3.21, 'basisEdgeVs24hBp': -0.7, 'closeMakerExit7dMedBp': -3.2, 'closeBothTaker7dMedBp': -3.2, 'shortBidAskBp': 0.4, 'longBidAskBp': 0.02, 'hedgeWalkSlipBp': 0.1, 'minTop5DepthUsd24h': 9684.0, 'canWalkRatio24h': 1.0},
            },
            {
                # Reversed-only with weak windows (both <3%): still Watch,
                # never silently dropped from every bucket.
                'id': 'eth_lb_rev_weak', 'coin': 'ETH', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BINANCE', 'longQuote': 'USDC',
                'rank30d': 120, 'rank7d': 130, 'apr90d': 1.2, 'apr30d': 2.5, 'apr7d': 2.9, 'apr24h': 1.5, 'aprNow': -0.8,
                'currentReversed': True, 'executionBlockers': [], 'rateEstimate': True,
                'role': base_role,
                'stability': {'totalDays30': 30, 'posDays30': 24, 'minDaily30': -5.0},
                'book': {'liveEntrySpreadBp': 2.51, 'entrySpread24hMedBp': 3.21, 'basisEdgeVs24hBp': -0.7, 'closeMakerExit7dMedBp': -3.2, 'closeBothTaker7dMedBp': -3.2, 'shortBidAskBp': 0.4, 'longBidAskBp': 0.02, 'hedgeWalkSlipBp': 0.1, 'minTop5DepthUsd24h': 9684.0, 'canWalkRatio24h': 1.0},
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
        self.assertEqual([r['id'] for r in res['watch_or_rotate']], ['doge_ld', 'eth_lb_rev', 'eth_lb_rev_weak'])
        self.assertIn('already-held', by_id['doge_ld']['warnings'])
        self.assertIn('concentrated-coin', by_id['doge_ld']['warnings'])
        self.assertEqual(by_id['eth_lb_rev']['disqualifiers'], [])
        self.assertIn('current-reversed', by_id['eth_lb_rev']['warnings'])
        self.assertEqual(by_id['eth_lb_rev']['bucket'], 'watch_or_rotate')
        self.assertEqual(by_id['eth_lb_rev_weak']['disqualifiers'], [])
        self.assertIn('current-reversed', by_id['eth_lb_rev_weak']['warnings'])
        self.assertEqual(by_id['eth_lb_rev_weak']['bucket'], 'watch_or_rotate')
        self.assertEqual([r['id'] for r in res['avoid_traps']], ['hype_hk'])
        # Reversed alongside other hard traps stays Avoid, but the reversal
        # itself is only a warning, not a disqualifier.
        self.assertNotIn('current-reversed', by_id['hype_hk']['disqualifiers'])
        self.assertIn('current-reversed', by_id['hype_hk']['warnings'])
        self.assertIn('thin-book', by_id['hype_hk']['disqualifiers'])
        self.assertIn('adverse-entry-basis', by_id['hype_hk']['disqualifiers'])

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
