"""Offline conditional PnL and equal-notional rotation examples."""

from decimal import Decimal as D
import sys
import unittest
from recommend_tier_fixtures import rule, public_rows
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / '.agents/skills/recommend-floating-spreads'))
from screen_economics import enrich_report
from screen_sources import summarize_account_context


def pair(coin='BTC', cost=10):
    return {
        'coin': coin, 'id': coin, 'bucket': 'recommended',
        'shortSymbol': 'A_' + coin, 'longSymbol': 'B_' + coin,
        'shortVenue': 'A', 'longVenue': 'B', 'shortQuote': 'USDC', 'longQuote': 'USDC',
        'shortMaxLeverage': 50, 'longMaxLeverage': 20, 'stability': {'totalDays30': 30},
        'apr30d': D('7.3'), 'apr7d': 10, 'aprNow': 5,
        'role': {'feesVerified': True, 'shortEntryFeeBp': 2, 'longEntryFeeBp': 3,
                 'entryFeeBp': 5, 'shortTakerFeeBp': 4, 'longTakerFeeBp': 4},
        'book': {'bookStatus': 'ok', 'entrySpread24hMedBp': 0, 'closeBothTaker7dMedBp': -2,
                 'closeMakerExit7dMedBp': -1, 'shortBidAskBp': 0, 'longBidAskBp': 0,
                 'shortMedMidUsd': 100, 'longMedMidUsd': 100},
        'costs': {'rtBasisAwareMakerExitBp': cost, 'rtBasisAwareBothTakerBp': cost + 3},
    }


def setup_report(*rows):
    return {
        'account': {'marginBalance': '1500', 'maintenanceMargin': '400', 'risk': {'status': 'OK', 'counts': {'UNKNOWN': 0}}, 'availableMargin': '500', 'bufferToWarn115Usd': 300,
                    'interestRatesAvailable': True,
                    'interestBuckets': [{'venue': v, 'coin': 'USDC', 'equity': 100, 'borrow': 0,
                                         'rateAprPct': 10} for v in ('A', 'B')]},
        'notionalUsd': 2000, 'recommended': list(rows), 'rotationSources': [], 'watchOrRotate': [], 'gaps': [],
    }


def entries(data, rows, horizon):
    rules = {r[side + 'Symbol']: rule(r[side + 'MaxLeverage']) for r in rows
             for side in ('short', 'long') if r[side + 'MaxLeverage']}
    enrich_report(data, rows, horizon, {'positions': []}, rules)


class EconomicsTest(unittest.TestCase):
    def test_net_returns_and_stresses(self):
        r = pair()
        entries(setup_report(r), [r], 14)
        e = r['economics']
        self.assertEqual(e['minimumImUsd'], 143)
        self.assertEqual(e['bufferAfterEntryUsd'], D('134.55'))
        self.assertEqual([p['netUsd'] for p in e['periods'].values()], [D('0.8'), D('3.6'), 10])
        self.assertAlmostEqual(e['periods']['30']['returnOnImPct'], D(1000) / 143, places=4)
        self.assertEqual(e['netPaybackDays'], 5)
        self.assertEqual(e['stressNetUsd']['halfCarry'], D('0.8'))
        self.assertEqual(e['stressNetUsd']['reverse3d'], D('1.2'))
        self.assertEqual(e['stressNetUsd']['exitWorse5bp'], D('2.6'))
        self.assertEqual(e['stressNetUsd']['takerExit'], 3)
        self.assertEqual(e['borrow']['down10']['debtDeltaUsd'], D('100.6'))
        self.assertEqual(e['borrow']['up10']['debtDeltaUsd'], D('100.4'))

    def test_existing_debt_and_shared_bucket(self):
        r = pair()
        d = setup_report(r)
        b = d['account']['interestBuckets'][1]
        b.update(equity=-40, borrow=40)
        entries(d, [r], 30)
        e = r['economics']
        self.assertEqual(e['borrow']['flat']['annualInterestDeltaUsd'], D('0.06'))
        self.assertEqual(e['borrow']['up10']['debtDeltaUsd'], D('60.4'))
        self.assertLess(e['periods']['30']['netUsd'], 10)
        b.update(venue='CROSSEX', coin='USDT')
        r.update(shortQuote='USDT', longQuote='USDT')
        entries(d, [r], 7)
        for stress in r['economics']['borrow'].values():
            self.assertEqual(stress['debtDeltaUsd'], 1)

    def test_rank_reverses_with_horizon_and_respects_account(self):
        a, b = pair(), pair('ETH', 25)
        b.update(apr30d=14, apr7d=14)
        d = setup_report(a, b)
        for h, winner in [(7, a), (30, b)]:
            entries(d, [a, b], h)
            self.assertEqual(winner['economics']['efficiencyRank'], 1)
            self.assertIs(d['recommended'][0], a)
        d['account']['bufferToWarn115Usd'] = 20
        entries(d, [a, b], 30)
        self.assertIsNone(a['economics']['efficiencyRank'])
        d['account']['risk'] = None
        entries(d, [a, b], 30)
        self.assertFalse(d['accountComparison'])

    def test_partial_rotation_compares_both_exits_and_skips_self(self):
        old, new = pair('ETH'), pair()
        old.update(apr30d=0, shortMaxLeverage=20, shortSymbol='a', longSymbol='b')
        new.update(shortSymbol='c', longSymbol='d')
        new['role']['makerSide'] = 'short'
        rules = dict(a=rule(), b=rule(), c=rule(50), d=rule())
        positions = {'positions': [{'symbol': sym, 'positionQty': qty, 'positionValue': '3500'}
                                   for sym, qty in [('a', '-35'), ('b', '35')]]}
        new['book']['entrySpread24hMedBp'] = 1  # fees 10 minus entry 1 minus exit (-1)
        d = setup_report(old, new)
        source = dict(old, referencePrice=100, notionalUsd=3500, reducibleUsd=1000)
        d['rotationSources'].append(source)
        enrich_report(d, [old, new], 30, positions, rules)
        result, = source['comparisons']
        self.assertEqual(result['notionalUsd'], 1000)
        self.assertEqual(result['minimumImDeltaUsd'], -30)
        self.assertEqual(result['periods']['30'], {
            'holdUsd': D('-0.6'), 'holdRealizeUsd': D('-0.6'),
            'switchUsd': 4, 'deltaUsd': D('4.6'), 'deltaVsRealizeUsd': D('4.6'),
        })
        self.assertLess(result['periods']['7']['deltaUsd'], D('0.01'))
        old['book']['closeBothTaker7dMedBp'] = None
        enrich_report(d, [old, new], 30, positions, rules)
        self.assertEqual(source['comparisons'][0]['periods'], {})
        source['reducibleUsd'] = 0
        enrich_report(d, [old, new], 30, positions, rules)
        self.assertIn('reducible', source['comparisons'][0]['missing'])

    def test_missing_inputs_never_create_free_credit(self):
        r = pair()
        d = setup_report(r)
        r['longMaxLeverage'] = None
        entries(d, [r], 30)
        self.assertIsNone(r['economics']['periods']['30']['returnOnImPct'])
        d['account']['interestBuckets'].pop()
        entries(d, [r], 30)
        self.assertEqual(r['economics']['periods'], {})
        self.assertEqual(r['economics']['beforeInterestUsd']['30'], 10)
        r['role']['feesVerified'] = False
        entries(d, [r], 30)
        self.assertFalse(r['economics']['beforeInterestUsd'])
        ac = summarize_account_context({
            'account': {'marginBalance': '100', 'initialMargin': '10', 'availableMargin': '90',
                        'maintenanceMargin': '5', 'assets': []},
            'buckets': [{'venue': 'A', 'coin': 'USD', 'borrow': 0, 'equity': 0}],
        }, None, None)
        self.assertFalse(ac['interestRatesAvailable'])

    def test_venue_stress_signs_and_partial_coverage(self):
        from screen_economics import venue_stress
        from screen_scoring import pair_key
        from screen_market import DAY_MS, _daily_rate
        r = dict(pair(), notionalUsd=2000)
        hour = DAY_MS // 24
        hourly = [(i * hour, 0.00001, 1) for i in range(1, 173)]
        eight = [(i * hour, 0.00016, 8) for i in range(8, 169, 8)]
        cutoff = 7 * DAY_MS
        stats = {'shortDailyRate7d': _daily_rate(hourly, 'LIGHTER', cutoff),
                 'longDailyRate7d': _daily_rate(eight, 'BINANCE', cutoff), 'stressCutoffMs': cutoff}
        self.assertIsNone(_daily_rate(eight[:-1], 'BINANCE', cutoff))
        self.assertIsNone(_daily_rate(hourly[1:], 'LIGHTER', cutoff))
        result = venue_stress([r, dict(pair('OTHER'), notionalUsd=100)], {pair_key(r): r},
                              {'BTC': stats}, cutoff + 4 * hour)
        self.assertEqual(result['covered'], 1)
        self.assertEqual(result['dailyDeltaUsd'], {'A': D('-0.48'), 'B': D('0.96')})

    def test_local_book_gap_vs_global_failure(self):
        a, b = pair(), pair('ETH')
        a['book']['entrySpread24hMedBp'] = None
        a['book']['bookStatus'] = 'insufficient'
        d = setup_report(a, b)
        d['gaps'] = ['symbols:A_BTC: HTTP Error 504']
        entries(d, [a, b], 30)
        self.assertEqual(b['economics']['efficiencyRank'], 1)
        self.assertEqual(a['economics']['periods'], {})
        d['gaps'].append('history restored')
        entries(d, [a, b], 30)
        self.assertIsNone(b['economics']['efficiencyRank'])

    def test_aggregating_reducible_size_caps_each_slice_separately(self):
        positions = {'exposure': [{'base': 'BTC', 'legs': [
            {'symbol': 'A_FUTURE_BTC_USDC', 'qty': 3, 'value': 300, 'exchange': 'A',
             'side': 'SHORT', 'quote': 'USDC'}]}]}
        legs = [{'contract': 'A_FUTURE_BTC_USDC', 'side': 'short', 'qty': 1},
                {'contract': 'B_FUTURE_BTC_USDC', 'side': 'long', 'qty': 1}]
        slices = [{'kind': 'funding-two-leg', 'legs': legs, 'source': {'candidateId': 'BTC'},
                   'reducible': {'short': {'reducible': a}, 'long': {'reducible': b}}}
                  for a, b in [(1, 0.2), (0.3, 1), (0, 1)]]
        account = summarize_account_context(None, positions, None, slices)
        self.assertEqual(account['heldPairs'][0]['reducibleUsd'], 50)

    def test_no_live_books_fetched_and_renders_rank(self):
        import tempfile
        from test_recommend_floating_spreads_cli import _base_api, _opp_row, _seed_dbs, RISK_OK, screen

        cutoff = 1_796_083_200_000
        now = cutoff + 120_000
        row = _opp_row('btc', 'BTC', 'LIGHTER', 'BTC', 'LIGHTER_FUTURE_BTC_USDC',
                       'BINANCE', 'BTCUSDC', 'BINANCE_FUTURE_BTC_USDC',
                       '0.038', '0.065', '0.093', '0.118', '0.114', cutoff)
        api = _base_api(cutoff, now, [row])
        attempts = []

        def get(path):
            attempts.append(path)
            data = api(path)
            if path == '/api/account/interest':
                data['buckets'].append(dict(data['buckets'][0], venue='LIGHTER'))
            return data

        with tempfile.TemporaryDirectory() as tmp:
            fh, bs = _seed_dbs(tmp, cutoff, now)
            report = screen.collect_screen(tier_reader=public_rows, api_fn=get, risk_fn=RISK_OK, funding_db=fh,
                                           book_db=bs, horizon=14)
        self.assertFalse(any(p.startswith('/api/books/') for p in attempts))
        self.assertEqual(report['gaps'], [])
        self.assertEqual(report['recommended'][0]['economics']['efficiencyRank'], 1)
        self.assertIn('14d efficiency', screen.format_report(report))

    def test_new_entry_available_margin_boundary_and_buffer_independence(self):
        r = pair()
        d = setup_report(r)
        d['account']['bufferToWarn115Usd'] = None
        d['account']['availableMargin'] = '10'
        entries(d, [r], 30)
        e = r['economics']
        self.assertEqual(e['availableAfterEntryUsd'], D('-134'))
        self.assertIsNone(e['bufferAfterEntryUsd'])
        self.assertIsNone(e['efficiencyRank'])

        d['account']['bufferToWarn115Usd'] = 300
        d['account']['availableMargin'] = '144'
        entries(d, [r], 30)
        self.assertEqual(r['economics']['availableAfterEntryUsd'], 0)
        self.assertEqual(r['economics']['efficiencyRank'], 1)

        d['account']['availableMargin'] = '143.99'
        entries(d, [r], 30)
        self.assertEqual(r['economics']['availableAfterEntryUsd'], D('-0.01'))
        self.assertIsNone(r['economics']['efficiencyRank'])

        d['account']['availableMargin'] = None
        entries(d, [r], 30)
        self.assertIsNone(r['economics']['availableAfterEntryUsd'])
        self.assertIsNone(r['economics']['efficiencyRank'])
