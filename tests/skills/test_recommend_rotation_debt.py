"""Offline regressions for debt-aware rotation, MM/IM guardrails, and symmetric realization."""

from copy import deepcopy
from decimal import Decimal as D
import unittest
from recommend_tier_fixtures import rule
from unittest.mock import patch

from test_recommend_economics import pair, setup_report
from screen_debt import plan_debt_repayment, standalone_realize_only
from screen_economics import enrich_report
from screen_report import _economics
from screen_sources import find_rotation_sources


def _pos(symbol, qty, im, lev, mm, upnl=0):
    return {
        'symbol': symbol, 'positionQty': str(qty), 'positionValue': str(abs(qty) * 100),
        'initialMargin': str(im), 'maintenanceMargin': str(mm), 'upnl': str(upnl),
        'leverage': str(lev), 'positionSide': 'NONE', 'markPrice': '100',
    }


def _bucket(venue, coin, cash, upnl, borrow, rate, im_held=0, mm_held=0):
    return {
        'venue': venue, 'coin': coin, 'cash': str(cash), 'upnl': str(upnl),
        'equity': str(D(cash) + D(upnl)), 'borrow': str(borrow),
        'imHeldUsd': str(im_held), 'mmHeldUsd': str(mm_held), 'rateAprPct': str(rate),
    }


class RotationDebtAndGuardrailsTest(unittest.TestCase):
    def _base(self):
        old = deepcopy(pair())
        old.update(id='old', shortVenue='LIGHTER', shortQuote='USDC', shortSymbol='LS',
                   longVenue='GATE', longQuote='USDT', longSymbol='GL', apr30d=2, apr7d=2,
                   shortMaxLeverage=50, longMaxLeverage=25)
        new = deepcopy(pair())
        new.update(id='new', shortVenue='HYPERLIQUID', shortQuote='USDC', shortSymbol='HS',
                   longVenue='DERIBIT', longQuote='USDC', longSymbol='DL', apr30d=8, apr7d=8,
                   shortMaxLeverage=50, longMaxLeverage=40, warnings=[])
        for row in (old, new):
            row['role']['makerSide'] = 'short'
            row['book'].update(shortBidAskBp=1, longBidAskBp=1)
        data = setup_report(new)
        data['account'].update(
            marginBalance='4000', initialMargin='2000', maintenanceMargin='1000',
            availableMargin='2000', bufferToWarn115Usd='1700',
            interestBuckets=[
                _bucket('LIGHTER', 'USDC', 20, 2000, 0, 10.95),
                _bucket('CROSSEX', 'USDT', 500, -2500, 2000, 4.6, 200, 100),
                _bucket('DERIBIT', 'USDC', 100, -400, 300, 18.25, 30, 15),
                _bucket('HYPERLIQUID', 'USDC', 1000, 0, 0, 5),
                _bucket('BINANCE', 'USDC', 0, -500, 500, 3.7, 50, 25),
            ],
        )
        src = dict(old, referencePrice='100', notionalUsd='3000', reducibleUsd='1000')
        data['rotationSources'].append(src)
        positions = [
            _pos('LS', -30, 60, 50, 30, upnl=1500),
            _pos('GL', 30, 120, 25, 60, upnl=-1500),
            _pos('HS', -20, 40, 50, 20),
            _pos('DL', 20, 50, 40, 20),
        ]
        rules = dict(LS=rule(50), GL=rule(25, '0.02'), HS=rule(50), DL=rule(40))
        return data, old, new, src, positions, rules

    def test_pass_higher_gain_beats_improving_and_mm_guardrail_blocks_or_reduces(self):
        data, old, new, src, positions, rules = self._base()
        # Clean zero-debt check for MM & IM sorting.
        for b in data['account']['interestBuckets']:
            b.update(cash='500', upnl='0', equity='500', borrow='0', imHeldUsd='0', mmHeldUsd='0')
        alt = deepcopy(new)
        alt.update(id='alt', shortSymbol='AS', longSymbol='AL', apr30d=25, apr7d=25)
        data['recommended'].append(alt)
        # `new` reduces MM (30+60 -> 40+25 = -25 -> IMPROVING); `alt` increases MM & IM (PASS) with much higher gain.
        positions.extend([_pos('AS', -20, 200, 10, 100), _pos('AL', 20, 200, 10, 100)])
        rules.update(AS=rule(10, '0.05'), AL=rule(10, '0.05'))
        enrich_report(data, [old, new, alt], 30, {'positions': positions}, rules)
        top, second = src['comparisons']
        self.assertEqual(top['targetId'], 'alt')
        self.assertEqual(top['category'], 'PASS')
        self.assertEqual(second['category'], 'IMPROVING')
        self.assertGreater(top['periods']['30']['deltaVsRealizeUsd'], second['periods']['30']['deltaVsRealizeUsd'])

        # MM breach on peak/after -> BLOCKED even if IM >= 1.12x.
        data['account'].update(marginBalance='2100', initialMargin='1000', maintenanceMargin='1040', availableMargin='1100')
        enrich_report(data, [old, new, alt], 30, {'positions': positions}, rules)
        by_id = {c['targetId']: c for c in src['comparisons']}
        self.assertEqual(by_id['alt']['category'], 'BLOCKED')  # MM health drops < 2.0
        self.assertEqual(by_id['new']['category'], 'BLOCKED')  # peak MM 1060 -> 2098/1060=1.979 < 2.0

        # Already MM < 2.0x (`maintenanceMargin='1100'`, 2100/1100=1.909): MM-reducing `new` -> RISK_REDUCTION_ONLY, MM-raising `alt` -> BLOCKED.
        data['account'].update(maintenanceMargin='1100')
        enrich_report(data, [old, new, alt], 30, {'positions': positions}, rules)
        by_id = {c['targetId']: c for c in src['comparisons']}
        self.assertEqual(by_id['new']['category'], 'RISK_REDUCTION_ONLY')
        self.assertEqual(by_id['alt']['category'], 'BLOCKED')

    def test_downtrend_winning_short_repays_deribit_then_crossex_and_frees_borrow_im_mm(self):
        data, old, new, src, positions, rules = self._base()
        # 10 units ($1000) of LS has 1500 * 10 / 30 = $500 realized uPnL -> after fees (~$0.84 total on LIGHTER),
        # clears DERIBIT $300.42 (incl $0.42 new entry fee) + $1 inFee, spills remainder to CROSSEX/USDT, skips BINANCE/USDC.
        enrich_report(data, [old, new], 30, {'positions': positions}, rules)
        r, = src['comparisons']
        dr = r['debtRepay']
        self.assertEqual(dr['status'], 'REPAID')
        self.assertEqual(dr['realizedUpnlUsd'], D('0'))
        self.assertGreater(dr['unlockedCashUsd'], D('495'))
        self.assertGreater(dr['repaidUsd'], D('490'))
        self.assertEqual(dr['transferFeeUsd'], D('1'))
        venues = [(t['toVenue'], t['toCoin']) for t in dr['transfers']]
        self.assertEqual(venues, [('DERIBIT', 'USDC'), ('CROSSEX', 'USDT')])
        self.assertNotIn(('BINANCE', 'USDC'), venues)
        # Borrow IM ($30 + part of $200) and MM ($15 + part of $100) freed.
        self.assertGreater(dr['borrowImFreedUsd'], D('48'))
        self.assertGreater(dr['borrowMmFreedUsd'], D('24'))
        self.assertLess(r['imDeltaUsd'], r['requiredImUsd'] - r['releasedImUsd'])
        self.assertLess(r['mmDeltaUsd'], r['requiredMmUsd'] - r['releasedMmUsd'])
        self.assertTrue(dr['spotLoopAvailable'])

    def test_uptrend_winning_long_repays_lighter_and_hl_excess_above_10k_and_convert_fee_below_112(self):
        data, old, new, src, positions, rules = self._base()
        # Flip to uptrend: LONG leg on GATE(USDT) -> CROSSEX/USDT is winning (+$900 on 10 units).
        old.update(shortVenue='BINANCE', shortQuote='USDC', shortSymbol='BS', longVenue='GATE', longQuote='USDT', longSymbol='GL')
        positions[0] = _pos('BS', -30, 60, 50, 30, upnl=-1500)
        positions[1] = _pos('GL', 30, 120, 25, 60, upnl=2700)
        rules['BS'] = {'lotSize': '1'}
        data['account']['interestBuckets'] = [
            _bucket('CROSSEX', 'USDT', 50, 3000, 0, 4.6),
            _bucket('LIGHTER', 'USDC', -500, 0, 500, 10.95, 50, 25),
            _bucket('HYPERLIQUID', 'USDC', -10300, 0, 10300, 5.0, 1030, 515),  # only $300 charged above 10k
            _bucket('BINANCE', 'USDC', 0, -500, 500, 3.7, 50, 25),
            _bucket('DERIBIT', 'USDC', 100, 0, 0, 18.25),
        ]
        # Set IM so spotFloorAfterUsd <= 0 while RISK_REDUCTION_ONLY? Or test plan_debt_repayment directly at spot_loop_ok=False:
        trades = [(old, 'long', D('0.42'), 0)]
        repay_spot = plan_debt_repayment(data['account'], {p['symbol']: p for p in positions}, old, ('short', 'long'), D('10'), trades, 30, True)
        self.assertEqual([(t['fromVenue'], t['toVenue']) for t in repay_spot['transfers']],
                         [('CROSSEX', 'LIGHTER'), ('CROSSEX', 'HYPERLIQUID')])
        hl_tr = repay_spot['transfers'][1]
        self.assertEqual(hl_tr['repaidUsd'], D('300'))  # never pays into 10k free borrow
        self.assertEqual(hl_tr['via'], 'spot_loop')

        repay_conv = plan_debt_repayment(data['account'], {p['symbol']: p for p in positions}, old, ('short', 'long'), D('10'), trades, 30, False)
        self.assertEqual(repay_conv['transfers'][0]['via'], 'convert')
        self.assertGreater(repay_conv['transferFeeUsd'], repay_spot['transferFeeUsd'])

    def test_debt_edge_cases_hl_free_negative_cash_same_wallet_unprofitable_and_missing(self):
        data, old, _, _, positions, _ = self._base()
        pos_map = {p['symbol']: p for p in positions}
        # 1. HL borrow <= 10,000 saves $0 -> status NONE.
        acct = deepcopy(data['account'])
        acct['interestBuckets'] = [
            _bucket('LIGHTER', 'USDC', 20, 2000, 0, 10.95),
            _bucket('HYPERLIQUID', 'USDC', -9000, 0, 9000, 5.0),
        ]
        res = plan_debt_repayment(acct, pos_map, old, ('short',), D('10'), [], 30, True)
        self.assertEqual(res['status'], 'NO_DEBT')
        self.assertEqual(res['annualInterestSavedUsd'], 0)

        # 2. Same-wallet negative equity unlocks $0; negative-cash positive-equity unlocks only excess > 0.
        acct['interestBuckets'] = [
            _bucket('LIGHTER', 'USDC', -200, 800, 0, 10.95),  # equity=+600, cash=-200 -> 500 realized unlocks 300
            _bucket('CROSSEX', 'USDT', 500, -1500, 1000, 4.6),
        ]
        res2 = plan_debt_repayment(acct, pos_map, old, ('short', 'long'), D('10'), [], 30, True)
        self.assertEqual(res2['unlockedCashUsd'], D('300'))
        self.assertEqual(res2['repaidUsd'], D('300'))

        # 3. Unprofitable transfer skipped (7d interest on $15 < $1 DERIBIT inFee).
        acct['interestBuckets'] = [
            _bucket('LIGHTER', 'USDC', 20, 100, 0, 10.95),
            _bucket('DERIBIT', 'USDC', -15, 0, 15, 18.25),
        ]
        pos_map['LS'] = _pos('LS', -30, 60, 50, 30, upnl=45)  # 10 units -> $15
        res3 = plan_debt_repayment(acct, pos_map, old, ('short',), D('10'), [], 7, True)
        self.assertEqual(res3['repaidUsd'], 0)
        self.assertEqual(res3['transferFeeUsd'], 0)

        # 4. Missing upnl or cash -> UNVERIFIED (never invents credit).
        acct['interestBuckets'][0]['cash'] = None
        res4 = plan_debt_repayment(acct, pos_map, old, ('short',), D('10'), [], 30, True)
        self.assertEqual(res4['status'], 'UNVERIFIED')
        self.assertEqual(res4['repaidUsd'], 0)
        ro = standalone_realize_only(acct, pos_map, old, ('short',), D('10'), D('1000'), 30, True)
        self.assertEqual(ro['status'], 'UNVERIFIED')
        self.assertIsNone(ro['worthIt'])

    def test_prefer_realize_only_demotes_high_carry_pair_to_hold(self):
        data, old, new, src, positions, rules = self._base()
        # Old has higher carry (10%) than new (8%), yet rotation saves huge Deribit debt interest -> deltaUsd > 0,
        # but standalone Realize uPnL captures the same debt savings without abandoning 10% carry!
        old.update(apr30d=10, apr7d=10)
        new.update(apr30d=8, apr7d=8)
        enrich_report(data, [old, new], 30, {'positions': positions}, rules)
        r, = src['comparisons']
        self.assertGreater(r['periods']['30']['deltaUsd'], 0)
        self.assertLess(r['periods']['30']['deltaVsRealizeUsd'], 0)
        self.assertTrue(r['preferRealizeOnly'])
        self.assertEqual(r['category'], 'HOLD')

        # Weak carry old (2%) -> deltaVsRealizeUsd > 0 stays feasible.
        old.update(apr30d=2, apr7d=2)
        enrich_report(data, [old, new], 30, {'positions': positions}, rules)
        r, = src['comparisons']
        self.assertGreater(r['periods']['30']['deltaVsRealizeUsd'], 0)
        self.assertFalse(r['preferRealizeOnly'])
        self.assertEqual(r['category'], 'IMPROVING')

    def test_parallel_keep_vs_replace_both_for_shared_short_and_shared_long(self):
        # 1. Shared SHORT winning in transferable wallet with cross-wallet debt -> emits BOTH paths.
        data, old, new, src, positions, rules = self._base()
        new.update(shortVenue='LIGHTER', shortQuote='USDC', shortSymbol='LS')  # share short LS
        old.update(apr30d=2, apr7d=2)
        new.update(apr30d=8, apr7d=8)
        enrich_report(data, [old, new], 30, {'positions': positions}, rules)
        self.assertEqual(len(src['comparisons']), 2)
        by_mode = {bool(c['retainedSide']): c for c in src['comparisons']}
        self.assertFalse(by_mode[True]['fullToRealize'])
        self.assertTrue(by_mode[False]['fullToRealize'])
        self.assertEqual(by_mode[True]['realizeOnly']['sides'], [])  # keep short only inspects long (losing) leg
        self.assertEqual(by_mode[False]['realizeOnly']['sides'], ['short'])  # replace both includes winning short
        # Report renders BOTH parallel paths for the top target.
        data['top'] = 1
        lines = _economics(data)
        rot_lines = [l for l in lines if ' => ' in l and 'LIGHTER(USDC)->DERIBIT(USDC)' in l]
        self.assertEqual(len(rot_lines), 2)

        # 2. Shared LONG winning in transferable wallet (`GATE/USDT` -> `CROSSEX/USDT`) with LIGHTER debt -> emits BOTH paths.
        data2, old2, new2, src2, pos2, rules2 = self._base()
        old2.update(shortVenue='BINANCE', shortQuote='USDC', shortSymbol='BS', longVenue='GATE', longQuote='USDT', longSymbol='GL')
        src2.update(shortVenue='BINANCE', shortQuote='USDC', shortSymbol='BS', longVenue='GATE', longQuote='USDT', longSymbol='GL')
        new2.update(shortVenue='HYPERLIQUID', shortQuote='USDC', shortSymbol='HS', longVenue='GATE', longQuote='USDT', longSymbol='GL')
        pos2[0] = _pos('BS', -30, 60, 50, 30, upnl=-1500)
        pos2[1] = _pos('GL', 30, 120, 25, 60, upnl=1800)
        rules2['BS'] = {'lotSize': '1'}
        data2['account']['interestBuckets'] = [
            _bucket('CROSSEX', 'USDT', 50, 2500, 0, 4.6),
            _bucket('LIGHTER', 'USDC', -600, 0, 600, 10.95, 60, 30),
            _bucket('BINANCE', 'USDC', 0, -500, 500, 3.7),
            _bucket('HYPERLIQUID', 'USDC', 1000, 0, 0, 5.0),
        ]
        enrich_report(data2, [old2, new2], 30, {'positions': pos2}, rules2)
        self.assertEqual(len(src2['comparisons']), 2)
        by_mode2 = {bool(c['retainedSide']): c for c in src2['comparisons']}
        self.assertEqual(by_mode2[True]['retainedSide'], 'long')
        self.assertEqual(by_mode2[False]['realizeOnly']['sides'], ['long'])

        # 3. Without cross-wallet debt -> ONLY emits keep <side>, never calls _full.
        for b in data['account']['interestBuckets']:
            b.update(borrow='0', equity='500', cash='500', upnl='0')
        with patch('screen_rotation._full', side_effect=AssertionError):
            enrich_report(data, [old, new], 30, {'positions': positions}, rules)
        self.assertEqual(len(src['comparisons']), 1)
        self.assertEqual(src['comparisons'][0]['retainedSide'], 'short')

    def test_expanded_find_rotation_sources_24h_neg_and_symmetric_high_upnl_weak_carry(self):
        held = [
            {'coin': 'DOGE', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'BYBIT', 'longQuote': 'USDT',
             'shortSymbol': 'LD', 'longSymbol': 'BD', 'notionalUsd': D('5000')},
            {'coin': 'BTC', 'shortVenue': 'LIGHTER', 'shortQuote': 'USDC', 'longVenue': 'DERIBIT', 'longQuote': 'USDC',
             'shortSymbol': 'LB', 'longSymbol': 'DB', 'notionalUsd': D('4000')},
            {'coin': 'ETH', 'shortVenue': 'BINANCE', 'shortQuote': 'USDC', 'longVenue': 'GATE', 'longQuote': 'USDT',
             'shortSymbol': 'BE', 'longSymbol': 'GE', 'notionalUsd': D('3000')},
        ]
        board = {
            ('DOGE', 'LIGHTER', 'USDC', 'BYBIT', 'USDT'): {'aprNow': 2.0, 'apr24h': -3.5, 'apr7d': 3.2, 'apr30d': 5.0},
            ('BTC', 'LIGHTER', 'USDC', 'DERIBIT', 'USDC'): {'aprNow': 8.0, 'apr24h': 6.0, 'apr7d': 5.5, 'apr30d': 7.0},
            ('ETH', 'BINANCE', 'USDC', 'GATE', 'USDT'): {'aprNow': 4.0, 'apr24h': 4.0, 'apr7d': 4.2, 'apr30d': 4.8},
        }
        positions = {'positions': [
            _pos('LD', -100, 100, 20, 50, upnl=500),   # 5% upnl, caught by apr24h < -2
            _pos('LB', -20, 100, 20, 50, upnl=600),    # 30% upnl, strong carry (>= 5%) -> skipped!
            _pos('BE', -30, 100, 20, 50, upnl=-500),
            _pos('GE', 30, 100, 20, 50, upnl=750),     # winning LONG 25% upnl + weak carry (4.2% < 5%) -> caught!
        ]}
        account = {
            'interestRatesAvailable': True,
            'interestBuckets': [
                _bucket('LIGHTER', 'USDC', 20, 1000, 0, 10.95),
                _bucket('CROSSEX', 'USDT', 50, 1500, 0, 4.6),
                _bucket('DERIBIT', 'USDC', -200, 0, 200, 18.25),
            ],
        }
        res = find_rotation_sources(held, board, positions, account)
        by_coin = {r['coin']: r for r in res}
        self.assertEqual(set(by_coin), {'DOGE', 'ETH'})
        self.assertIn('recent-24h-severe-neg', by_coin['DOGE']['reasons'])
        self.assertEqual(by_coin['ETH']['reasons'], ['high-upnl-weak-carry'])
        self.assertEqual(by_coin['ETH']['winningLegSide'], 'long')
        self.assertEqual(by_coin['ETH']['winningLegUpnlPct'], 25.0)
        # Zero transferable debt -> high-upnl-weak-carry does not trigger for ETH.
        account['interestBuckets'][2].update(borrow='0', equity='100')
        res_nodebt = find_rotation_sources(held, board, positions, account)
        self.assertEqual([r['coin'] for r in res_nodebt], ['DOGE'])
