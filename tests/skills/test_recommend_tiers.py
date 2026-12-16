"""Public rules, marginal IM/MM and all-source ranking. No venue access."""

import unittest
from decimal import Decimal as D
from unittest.mock import patch

from recommend_tier_fixtures import public_rows, rule, tier
from test_recommend_economics import pair, setup_report
from screen_economics import enrich_report
from screen_margin import position_map
from screen_report import format_summary
from screen_tiers import contract_changes, contract_margin, fee_debt_margin, fetch_tiers, normalize

A, B = 'A_FUTURE_X_USDT', 'B_FUTURE_X_USDC'
TABLE = [tier(20, '0.01', stop=1000), tier(10, '0.02', 1000, 5000, 10)]


class TierTests(unittest.TestCase):
    def test_batch_only_names_and_normalized_numbers_leave_or_enter(self):
        names = [f'GATE_FUTURE_X{i}_USDT' for i in range(43)]
        with patch('screen_tiers._read', side_effect=public_rows) as read:
            tables = fetch_tiers(names + [names[0], 'token?bad'])
        self.assertEqual(set(names), set(tables))
        self.assertEqual([len(c.args[0]) for c in read.call_args_list], [20, 20, 3])
        self.assertEqual(fetch_tiers([A, B], lambda _: [
            {'symbol': A, 'tiers': [dict(tier(), extra='secret')]},
            {'symbol': B, 'tiers': TABLE}, {'symbol': B, 'tiers': TABLE},
        ]), {A: [tier()]})
        with patch('screen_tiers._read', side_effect=TimeoutError):
            self.assertEqual(fetch_tiers([A]), {})

    def test_bad_arrays_are_never_interpolated(self):
        first, second = TABLE
        for data in ([], None, [second], [first, first], [dict(first, leverage_max='NaN')],
                     [dict(first, maintenance_rate='-1')], [dict(first, quick_cal_amount='1')],
                     [first, dict(second, min_risk_limit_value='1100')],
                     [first, dict(second, min_risk_limit_value='999')],
                     [first, dict(second, quick_cal_amount='0')]):
            with self.subTest(data=data):
                self.assertEqual(normalize(data), [])
        self.assertEqual(normalize([second, first]), TABLE)
        with self.assertRaises(ValueError):
            contract_margin(TABLE, D('5000.01'))

    def test_tier_boundary_revalues_whole_leg_and_deducts_quick_amount(self):
        self.assertEqual(contract_margin(TABLE, D(1000)), (D('100.75'), D('10.75')))
        self.assertEqual(contract_margin(TABLE, D(5000)), (D('503.75'), D('93.75')))
        p = {A: dict(positionValue='900', positionQty='-9', leverage='3')}
        rules = {A: {'riskTiers': TABLE}}
        new = dict(pair(), shortSymbol=A)
        self.assertEqual(contract_changes(p, rules, new, ['short'], D(200)),
                         (D('65.15'), D('3.15'), 0, 0))
        # Close 3 of 9 after opening 2 on the same leg. Peak 1100, final 800.
        old = dict(new, longSymbol=B)
        p[B] = dict(positionValue='900', positionQty='9')
        self.assertEqual(contract_changes(p, rules, new, ['short'], D(200), D(2), old, D(3)),
                         (D('65.15'), D('3.15'), D('70.225'), D('4.225')))

    def test_empty_position_is_distinct_from_duplicate_or_opposite(self):
        row = dict(pair(), shortSymbol=A, longSymbol=B)
        rules = {A: rule(25, '0.005'), B: rule(40, '0.01')}
        self.assertEqual(contract_changes({}, rules, row, ['short', 'long'], D(2000)),
                         (D(133), D(33), 0, 0))
        held = dict(symbol=A, positionQty='2', positionValue='200')
        for p in ({A: held}, position_map({'positions': [held, held]})):
            with self.assertRaisesRegex(ValueError, 'position'):
                contract_changes(p, rules, row, ['short'], D(2000))
        row['book']['shortMedMidUsd'] = None
        with self.assertRaisesRegex(ValueError, 'price'):
            contract_changes({}, rules, row, ['short'], D(2000), D(20))

    def test_gap_local_to_symbol_preserves_carry_and_unrelated_ranking(self):
        bad, good = pair(), pair('ETH')
        report = setup_report(bad, good)
        report['gaps'] = ['risk-limits:A_BTC: unavailable']
        rules = {s: rule() for s in ('B_BTC', 'A_ETH', 'B_ETH')}
        enrich_report(report, [bad, good], 30, {'positions': []}, rules)
        self.assertTrue(report['accountComparison'])
        self.assertEqual(good['economics']['efficiencyRank'], 1)
        self.assertIsNone(bad['economics']['efficiencyRank'])
        self.assertEqual(bad['economics']['missing'], ['risk-limits:A_BTC'])
        self.assertEqual(bad['economics']['periods']['30']['netUsd'], 10)
        report['account']['maintenanceMargin'] = '740'
        enrich_report(report, [bad, good], 30, {'positions': []}, rules)
        self.assertLess(good['economics']['mmHealthAfterEntry'], 2)
        self.assertIsNone(good['economics']['efficiencyRank'])

    def test_fee_debt_and_repayment_do_not_double_credit_the_same_dollar(self):
        bucket = dict(venue='D', coin='USDC', borrow=100, imHeldUsd=10, mmHeldUsd=5)
        account = dict(interestBuckets=[bucket])
        change = dict(buckets=[dict(venue='D', coin='USDC', debtDeltaUsd=D(2))])
        for paid, left in [(1, 1), (2, 0), (50, 0)]:
            repay = dict(transfers=[dict(toVenue='D', toCoin='USDC', repaidUsd=D(paid))])
            self.assertEqual(fee_debt_margin(account, change, repay),
                             (D('0.2'), D('0.1'), D(left)/10, D(left)/20))
        bucket['borrow'] = 0
        with self.assertRaisesRegex(ValueError, 'borrow margin'):
            fee_debt_margin(account, change)

    def test_summary_compares_all_paths_by_increment_over_realizing(self):
        target = dict(pair(), economics={'efficiencyRank': None})
        report = setup_report(target)
        report.update(asOfTaipei='test', horizonDays=30, accountComparison=True, top=2, avoidTraps=[])
        for coin, cat, delta, dvr in [('AAA', 'PASS', 10, 1), ('BBB', 'PASS', 4, 3),
                                       ('CCC', 'IMPROVING', 3, 3)]:
            period = dict(deltaUsd=str(delta), deltaVsRealizeUsd=str(dvr))
            c = dict(category=cat, periods={'30': period}, paybackDays='5', targetId=target['id'])
            report['rotationSources'].append(dict(pair(coin), comparisons=[c]))
        text = format_summary(report)
        self.assertNotIn('AAA', text)
        self.assertLess(text.index('CCC'), text.index('BBB'))
