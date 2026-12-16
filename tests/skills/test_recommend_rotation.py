"""Offline rotation execution-path, precision and margin regressions."""

from decimal import Decimal as D
import unittest
from recommend_tier_fixtures import rule
from unittest.mock import patch

from test_recommend_economics import pair, setup_report, entries
from screen_cash import wire
from screen_economics import enrich_report
from screen_report import _economics
from screen_sources import _extract_held_pairs


def pos(symbol, qty, im, lev):
    return {'symbol': symbol, 'positionQty': str(qty), 'positionValue': str(abs(qty) * 100),
            'initialMargin': str(im), 'leverage': str(lev), 'positionSide': 'NONE', 'markPrice': '100'}


class RotationTest(unittest.TestCase):
    def setUp(self):
        self.old = dict(pair(), id='old', shortSymbol='a', longSymbol='b', apr30d=0)
        self.new = dict(pair(), shortSymbol='a', longSymbol='c', longVenue='C', warnings=[])
        self.data = setup_report(self.new)
        self.data['account'].update(marginBalance='1500', initialMargin='1000', availableMargin='500', bufferToWarn115Usd='350')
        self.data['account']['interestBuckets'].append(
            {'coin': 'USDC', 'venue': 'C', 'rateAprPct': '10', 'equity': '-10', 'borrow': '10', 'imHeldUsd': '1', 'mmHeldUsd': '0.5'})
        self.source = dict(self.old, referencePrice='100', notionalUsd='3000', reducibleUsd='1002')
        self.data['rotationSources'].append(self.source)
        self.positions = [pos('a', -30, 60, 50), pos('b', 30, 300, 10), pos('c', 20, 100, 20)]
        self.rules = dict(a=rule(50), b=rule(10, '0.02', '0.03'), c=rule(20, lot='0.05'))

    def compare(self):
        enrich_report(self.data, [self.old, self.new], 30, {'positions': self.positions}, self.rules)
        result, = self.source['comparisons']
        return result

    def test_keep_short_only_changed_legs_pay_and_borrow(self):
        with patch('screen_rotation._full', side_effect=AssertionError):
            r = self.compare()
        self.assertEqual(r['retainedSide'], 'short')
        self.assertEqual(r['sourceQty'], D('9.90'))
        self.assertEqual(r['notionalUsd'], 990)
        self.assertEqual(r['transitionUsd'], D('0.792'))
        self.assertEqual(r['borrow']['debtDeltaUsd'], D('0.396'))
        self.assertEqual(r['releasedImUsd'], D('99.7425'))
        self.assertEqual(r['requiredImUsd'], D('50.2425'))
        self.assertEqual(r['category'], 'IMPROVING')
        self.assertEqual(r['imAfterUsd'], D('950.5396'))
        self.assertEqual(r['peakImUsd'], D('1050.2821'))
        self.assertEqual(r['paybackDays'], D('0.792') / ((990 * D('0.073') - D('0.0396')) / 365))
        self.assertAlmostEqual(r['periods']['30']['deltaUsd'], r['dailyDeltaUsd'] * 30 - D('0.792'), places=22)

    def test_keep_long_buys_old_short_and_sells_new(self):
        self.new.update(shortSymbol='c', shortVenue='C', longSymbol='b', longVenue='B')
        self.rules['a'] = rule(50, lot='0.05')
        self.positions[-1] = pos('c', -20, 100, 20)
        self.data['account'].update(marginBalance='1600', bufferToWarn115Usd='450')
        r = self.compare()
        self.assertEqual(r['retainedSide'], 'long')
        self.assertEqual(r['sourceQty'], 10)
        self.assertEqual(r['transitionUsd'], D('0.8'))
        self.assertEqual(r['releasedImUsd'], D('20.75'))
        self.assertEqual(r['category'], 'PASS')

    def test_missing_shared_data_never_falls_back(self):
        self.old['book']['longBidAskBp'] = None
        with patch('screen_rotation._full', side_effect=AssertionError):
            self.assertEqual(self.compare()['periods'], {})
            self.rules.clear()
            self.assertEqual(self.compare()['category'], 'UNKNOWN')

    def test_block_peak_and_end_separately(self):
        # 1.15x warning buffer is negative on peak at 1180, yet 1.12x Spot-loop floor still allows it.
        self.data['account']['marginBalance'] = '1180'
        r = self.compare()
        self.assertLess(r['peakBufferUsd'], 0)
        self.assertGreater(r['spotFloorPeakUsd'], 0)
        self.assertEqual(r['category'], 'IMPROVING')

        self.data['account']['marginBalance'] = '1160'
        r = self.compare()
        self.assertGreater(r['spotFloorAfterUsd'], 0)
        self.assertLess(r['spotFloorPeakUsd'], 0)
        self.assertEqual(r['category'], 'BLOCKED')
        self.rules['c'] = rule(5, lot='0.05')
        r = self.compare()
        self.assertLess(r['spotFloorAfterUsd'], 0)
        self.assertEqual(r['category'], 'BLOCKED')
        self.assertGreater(r['periods']['30']['deltaUsd'], 0)

    def test_warn_reduction_and_unverified_data(self):
        self.data['account']['marginBalance'] = '1050'
        self.assertEqual(self.compare()['category'], 'RISK_REDUCTION_ONLY')
        self.rules['c'].pop('riskTiers')
        r = self.compare()
        self.assertEqual(r['category'], 'UNKNOWN')
        self.assertTrue(r['periods'])
        self.assertIsNone(r['requiredImUsd'])

    def test_unheld_target_uses_public_tier_and_does_not_change_payback(self):
        before = self.compare()
        self.positions.pop()
        after = self.compare()
        self.assertEqual(after['requiredImUsd'], D('50.2425'))
        self.assertEqual(after['requiredMmUsd'], D('10.6425'))
        self.assertEqual(after['peakMmUsd'], D('410.6623'))
        self.assertEqual(after['category'], 'IMPROVING')
        self.assertEqual(after['paybackDays'], before['paybackDays'])
        self.assertEqual(after['periods'], before['periods'])
        self.data['account'].pop('maintenanceMargin')
        self.assertEqual(self.compare()['category'], 'UNKNOWN')

    def test_no_daily_gain(self):
        self.old['apr30d'] = 9
        r = self.compare()
        self.assertEqual(r['category'], 'HOLD')
        self.assertIsNone(r['paybackDays'])
        self.assertEqual(r['paybackStatus'], 'NO_CARRY_GAIN')

    def test_scenario_display_is_keyed(self):
        self.compare()
        self.data['top'] = 1
        scenarios = self.new['economics']['borrow']
        self.new['economics']['borrow'] = dict(reversed(list(scenarios.items())))
        lines = _economics(wire(self.data))
        self.assertIn('flat/-10%/+10%', lines[1])
        self.assertIn('0.600/200.600/90.400', lines[2])
        self.assertIn('keep short a', lines[-1])

    def test_sub_cent_reducible_amount_survives_serialization(self):
        for amount in ('1.006', '0.004'):
            legs = [{'contract': v + '_FUTURE_BTC_USDC', 'side': side, 'qty': '2'}
                    for v, side in [('A', 'short'), ('B', 'long')]]
            free = {side: {'reducible': amount} for side in ('short', 'long')}
            slices = [{'kind': 'funding-two-leg', 'legs': legs, 'reducible': free}]
            exposure = [{'legs': [{'symbol': legs[0]['contract'], 'qty': '2', 'value': '2'}]}]
            held, = _extract_held_pairs(slices, {'exposure': exposure})
            self.assertEqual(wire(held)['reducibleUsd'], amount)

    def test_full_rotation_blocks_profitable_breach_and_computes_payback(self):
        # The review counterexample: +$360 IM despite a positive 30d delta.
        self.source['reducibleUsd'] = '2000'
        self.old['longMaxLeverage'] = 50
        self.new.update(coin='ETH', id='eth', shortSymbol='d', longSymbol='e',
                        longVenue='B', longMaxLeverage=5)
        self.new['role']['makerSide'] = 'short'
        self.rules = dict(a=rule(50), b=rule(50), d=rule(50), e=rule(5))
        self.new['book']['entrySpread24hMedBp'] = 1
        self.positions[1]['initialMargin'] = '60'
        self.positions.extend([pos('d', -10, 20, 50), pos('e', 10, 200, 5)])
        self.data['account']['marginBalance'] = '1210'
        r = self.compare()
        self.assertIsNone(r['retainedSide'])
        self.assertEqual(r['imDeltaUsd'], 360)
        self.assertEqual(r['periods']['30']['deltaUsd'], D('9.2'))
        self.assertEqual(r['paybackDays'], 7)
        self.assertEqual(r['category'], 'BLOCKED')
        self.assertLess(r['bufferAfterUsd'], -354)

    def test_safe_but_smaller_gain_beats_blocked_target(self):
        from copy import deepcopy
        alt = deepcopy(self.new)
        alt.update(id='alt', longSymbol='z', longVenue='Z', apr30d=20, apr7d=20)
        self.data['recommended'].append(alt)
        self.data['account']['interestBuckets'].append(
            dict(self.data['account']['interestBuckets'][0], venue='Z'))
        self.positions.append(pos('z', 10, 500, 2))
        self.rules['z'] = rule(2, lot='0.05')
        enrich_report(self.data, [self.old, self.new, alt], 30,
                      {'positions': self.positions}, self.rules)
        good, blocked = self.source['comparisons']
        self.assertEqual(good['category'], 'IMPROVING')
        self.assertEqual(blocked['category'], 'BLOCKED')
        self.assertGreater(blocked['periods']['30']['deltaUsd'], good['periods']['30']['deltaUsd'])

    def test_unrounded_near_tie_for_efficiency(self):
        first, second = pair('BTC', D('10.000001')), pair('ETH', 10)
        data = setup_report(first, second)
        entries(data, [first, second], 30)
        self.assertEqual(second['economics']['efficiencyRank'], 1)
        self.assertEqual(first['economics']['efficiencyRank'], 2)

    def test_reserve_before_release_checks_cash_not_just_im(self):
        self.data['account']['availableMargin'] = '1'
        result = self.compare()
        self.assertEqual(result['category'], 'BLOCKED')
        self.assertEqual(result['availableAfterReserveUsd'], D('-50.0741'))
        self.assertIsNone(self.new['economics']['efficiencyRank'])
        self.data['account']['availableMargin'] = '51.0741'
        self.assertEqual(self.compare()['category'], 'IMPROVING')
        self.data['account'].pop('availableMargin')
        self.assertEqual(self.compare()['category'], 'UNKNOWN')

    def test_unverified_margin_preserves_known_economics_and_coverage(self):
        baseline = self.compare()
        self.data['account']['risk']['counts']['UNKNOWN'] = 1
        result = self.compare()
        self.assertEqual(result['periods'], baseline['periods'])
        self.assertEqual(result['paybackDays'], baseline['paybackDays'])
        self.assertFalse(result['executionVerified'])
        self.assertEqual(result['category'], 'UNKNOWN')
        self.data['account']['risk']['counts']['UNKNOWN'] = 0
        self.rules['c'].pop('riskTiers')
        result = self.compare()
        self.assertEqual(result['coverageBefore'], D('1.5'))
        self.assertEqual(result['releasedImUsd'], D('99.7425'))
        self.data['top'] = 1
        self.assertIn('released/new 99.742/UNKNOWN', _economics(wire(self.data))[-1])

    def test_cap_before_flooring_to_shared_step(self):
        self.rules['c']['maxMarketSize'] = '5'
        r = self.compare()
        self.assertEqual(r['sourceQty'], D('4.95'))
        self.assertEqual(r['releasedImUsd'], D('49.87125'))
        self.rules['b']['minNotional'] = '496'
        self.assertEqual(self.compare()['periods'], {})

    def test_negative_available_blocks_even_when_margin_balance_missing(self):
        self.data['account']['availableMargin'] = '1'
        self.data['account']['marginBalance'] = None
        result = self.compare()
        self.assertLess(result['availableAfterReserveUsd'], 0)
        self.assertEqual(result['marginStatus'], 'BLOCKED')
        self.assertEqual(result['category'], 'BLOCKED')
        self.data['account']['risk']['counts']['UNKNOWN'] = 1
        result = self.compare()
        self.assertEqual(result['category'], 'UNKNOWN')
        self.assertLess(result['availableAfterReserveUsd'], 0)
