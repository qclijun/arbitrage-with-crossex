"""End-to-end scenarios for the rotation comparison boundary."""
import unittest
from recommend_tier_fixtures import rule
from decimal import Decimal as D

from test_recommend_rotation import pos
from test_recommend_economics import pair, setup_report
from screen_economics import enrich_report


class LimitsTest(unittest.TestCase):
    def setUp(self):
        self.old = dict(pair('ETH'), shortSymbol='a', longSymbol='b', apr30d=0)
        self.new = dict(pair(), shortSymbol='c', longSymbol='d')
        self.new['role']['makerSide'] = 'short'
        self.report = setup_report(self.new)
        self.report['account'].update(initialMargin='1000', marginBalance='1500')
        self.source = dict(self.old, referencePrice='100', notionalUsd='3000', reducibleUsd='1002')
        self.report['rotationSources'] = [self.source]
        self.positions = [pos(k, (-30 if k in 'ac' else 30), 100, 30) for k in 'abcd']
        self.rules = {k: rule(30, minSize='11') for k in 'abcd'}

    def compare(self):
        enrich_report(self.report, [self.old, self.new], 30, {'positions': self.positions}, self.rules)
        return self.source['comparisons'][0]

    def test_full_replacement_respects_all_four_orders(self):
        self.assertEqual(self.compare()['periods'], {})
        for rule in self.rules.values():
            rule['minSize'] = '1'
        self.assertEqual(self.compare()['sourceQty'], 10)
        self.rules['c']['maxLimitSize'] = '8'
        self.rules['d']['maxMarketSize'] = '7'
        self.rules['b']['maxMarketSize'] = '6'
        r = self.compare()
        self.assertEqual((r['sourceQty'], r['targetQty']), (6, 6))
        self.rules['a']['minNotional'] = '601'
        self.assertEqual(self.compare()['periods'], {})
        self.rules['a']['minNotional'] = '0'
        self.rules['d']['minNotional'] = '601'
        self.assertEqual(self.compare()['category'], 'UNKNOWN')
        self.rules.pop('c')
        self.assertEqual(self.compare()['periods'], {})

    def test_different_prices_use_separate_rounded_notionals(self):
        for rule in self.rules.values():
            rule['minSize'] = '1'
        self.new['book'].update(shortMedMidUsd=300, longMedMidUsd=300)
        r = self.compare()
        self.assertEqual((r['sourceQty'], r['targetQty']), (10, 3))
        self.assertEqual((r['notionalUsd'], r['targetNotionalUsd']), (1000, 900))
        self.assertEqual(r['dailyDeltaUsd'], D('0.18'))

    def test_missing_median_entry_is_unknown_not_free(self):
        self.source.update(reducibleUsd='990')
        self.new.update(shortSymbol='a', shortVenue='A', coin='ETH', longVenue='B2')
        self.report['account']['interestBuckets'].append(
            dict(self.report['account']['interestBuckets'][0], venue='B2'))
        self.rules = {k: {'lotSize': '0.01'} for k in 'bd'}
        for rule in self.rules.values():
            rule['minSize'] = '1'
        # Retained-short path: reserve includes the new long leg's median BA half-spread.
        self.new['book']['longBidAskBp'] = 2
        expected = self.compare()['entryReserveUsd']
        self.assertEqual(expected, D('0.891'))  # taker fees 0.792 + 990*2bp/2
        self.new['book']['longBidAskBp'] = None
        r = self.compare()
        self.assertEqual(r['periods'], {})
        self.assertEqual(r['category'], 'UNKNOWN')

    def test_small_fee_difference_survives_role_selection_and_costs(self):
        from screen_sources import build_fee_lookup, pick_maker_role
        from screen_scoring import score_and_classify
        rows = []
        for fee in ('0.000100004', '0.000100001'):
            lookup = build_fee_lookup([{'exchangeType': venue, 'futureMakerFee': fee,
                                        'futureTakerFee': '0.0002'} for venue in ('A', 'B')])
            role = pick_maker_role('A', 'B', 'a', 'b', lookup, {})
            rows.append(dict(pair(), id=fee, role=role))
        scored = score_and_classify(rows, {})['all']
        self.assertEqual(scored[0]['role']['entryFeeBp'], D('3.00004'))
        self.assertEqual(scored[1]['role']['entryFeeBp'], D('3.00001'))
        self.assertEqual(scored[0]['costs']['rtBasisAwareMakerExitBp'], D('7.00008'))

    def test_negative_payback_clamps_to_zero_and_tie_breaks_by_apr(self):
        from screen_scoring import score_and_classify
        rows = []
        for cid, entry_bp, apr_val in (('neg-10', 10, 10), ('zero-20', 5, 20)):
            row = dict(pair(cid), apr30d=apr_val, apr7d=apr_val, apr24h=apr_val, aprNow=apr_val,
                       stability={'totalDays30': 30, 'posDays30': 30, 'minDaily30': 0.0})
            row['role'] = dict(row['role'], rtMakerExitFeeBp=5, rtBothTakerFeeBp=8)
            row['book'] = dict(row['book'], entrySpread24hMedBp=entry_bp, closeMakerExit7dMedBp=0,
                               closeBothTaker7dMedBp=0, minTop5DepthUsd24h=10000, canWalkRatio24h=1.0)
            rows.append(row)
        recommended = score_and_classify(rows, {})['recommended']
        self.assertEqual([r['id'] for r in recommended], ['zero-20', 'neg-10'])
        self.assertEqual([r['costs']['paybackConservativeDays'] for r in recommended], [0, 0])

    def test_full_sizes_falls_back_to_long_median_mid_when_short_missing(self):
        for rule in self.rules.values():
            rule['minSize'] = '1'
        self.new['role']['makerSide'] = 'long'
        self.new['book']['shortMedMidUsd'] = None
        r = self.compare()
        self.assertEqual(r['targetQty'], 10)
        self.assertNotEqual(r['category'], 'UNKNOWN')
        self.new['book']['longMedMidUsd'] = None
        r = self.compare()
        self.assertEqual(r['periods'], {})
        self.assertEqual(r['category'], 'UNKNOWN')
