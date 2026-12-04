"""Offline unit tests for the review-open observation log parser."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OPEN_DIR = str(ROOT / '.agents/skills/review-open')
if OPEN_DIR not in sys.path:
    sys.path.insert(0, OPEN_DIR)

import open_sources  # noqa: E402


class ParseObsDealTest(unittest.TestCase):
    def test_matches_salted_hash_by_window_market_and_qty(self):
        t0 = 1_796_138_049_568
        pair = {
            'id': 'fi-test', 'createdAt': t0, 'targetQty': '33950',
            'a': {'contract': 'DERIBIT_FUTURE_DOGE_USDC', 'side': 'BUY'},
            'b': {'contract': 'LIGHTER_FUTURE_DOGE_USDC', 'side': 'SELL'},
        }
        orders = [{'leg': 'A', 'createdAt': t0 + 3162, 'resolvedAt': t0 + 12342}]
        trades = [
            {'symbol': 'DERIBIT_FUTURE_DOGE_USDC', 'createTime': str(t0 + 10996)},
            {'symbol': 'LIGHTER_FUTURE_DOGE_USDC', 'createTime': str(t0 + 12810)},
        ]
        recs = [
            {'run': 'r1', 'seq': 1, 'tick': 1, 'deal': 'OTHER_HASH', 'stage': 'registered', 'leg': 'A',
             'market': 'ETH_PERP', 'quantity': '5', 'utcMs': t0 + 1000, 'monoMs': 1000.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 2, 'tick': 155, 'deal': 'HASHED_TAG', 'stage': 'tick-start',
             'utcMs': t0 + 16, 'monoMs': 1016.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 3, 'tick': 155, 'deal': 'HASHED_TAG', 'stage': 'receipt',
             'operation': 'sdk-leverage-read', 'venue': 'DERIBIT', 'outcome': 'ok',
             'startedMonoMs': 1017.0, 'monoMs': 2885.0, 'utcMs': t0 + 1885, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 4, 'tick': 157, 'deal': 'HASHED_TAG', 'stage': 'registered', 'leg': 'A',
             'market': 'DERIBIT_FUTURE_DOGE_USDC', 'quantity': '33950', 'utcMs': t0 + 3159, 'monoMs': 4159.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 5, 'tick': 162, 'deal': 'HASHED_TAG', 'stage': 'decision',
             'action': 'cancel', 'reasonCode': 'cancel', 'restingSpreadBp': '-0.72',
             'utcMs': t0 + 11687, 'monoMs': 12687.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 6, 'tick': 162, 'deal': 'HASHED_TAG', 'stage': 'receipt',
             'operation': 'sdk-cancel', 'venue': 'DERIBIT', 'outcome': 'unknown', 'httpStatus': 422,
             'startedMonoMs': 12687.0, 'monoMs': 13006.0, 'utcMs': t0 + 12006, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 7, 'tick': 163, 'deal': 'HASHED_TAG', 'stage': 'fill-confirmed', 'leg': 'A',
             'utcMs': t0 + 12348, 'monoMs': 13348.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 8, 'tick': 164, 'deal': 'HASHED_TAG', 'stage': 'tick-end',
             'utcMs': t0 + 14013, 'monoMs': 15013.0, 'evidence': 'COMPLETE'},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            obs_file = Path(tmp) / 'obs-1-r1-1.jsonl'
            obs_file.write_text('\n'.join(json.dumps(r) for r in recs) + '\n')
            out = open_sources.parse_obs_deal(tmp, pair, orders, trades)
            self.assertEqual(out['status'], 'ok')
            self.assertEqual(out['evidence'], 'COMPLETE')
            self.assertEqual(out['timings']['cancel422Count'], 1)
            self.assertAlmostEqual(out['timings']['fillDiscoverySec'], 1.352, places=3)
            self.assertAlmostEqual(out['timings']['oneLegExposureSec'], 1.814, places=3)
            self.assertAlmostEqual(out['timings']['cancelTriggerSpreadBp'], -0.72, places=2)
            self.assertAlmostEqual(out['timings']['totalSec'], 14.013, places=3)

            miss_pair = {**pair, 'createdAt': t0 + 500_000}
            miss = open_sources.parse_obs_deal(tmp, miss_pair, [], [])
            self.assertEqual(miss['status'], 'missing')

    def test_multi_wave_partial_fills_discovery_and_exposure(self):
        t0 = 1_796_224_668_103
        pair = {
            'id': 'fi-multi', 'createdAt': t0, 'targetQty': '30',
            'a': {'contract': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'side': 'SELL'},
            'b': {'contract': 'OKX_FUTURE_HYPE_USDT', 'side': 'BUY'},
        }
        orders = [{'leg': 'A', 'createdAt': t0 + 23_247, 'resolvedAt': t0 + 488_725}]
        trades = [
            {'symbol': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'createTime': str(t0 + 226_124), 'qty': '0.43'},
            {'symbol': 'OKX_FUTURE_HYPE_USDT', 'createTime': str(t0 + 226_506), 'qty': '0.4'},
            {'symbol': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'createTime': str(t0 + 488_307), 'qty': '7.33'},
            {'symbol': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'createTime': str(t0 + 488_307), 'qty': '22.24'},
            {'symbol': 'OKX_FUTURE_HYPE_USDT', 'createTime': str(t0 + 488_871), 'qty': '20.0'},
            {'symbol': 'OKX_FUTURE_HYPE_USDT', 'createTime': str(t0 + 488_872), 'qty': '9.6'},
        ]
        recs = [
            {'run': 'r1', 'seq': 1, 'tick': 189, 'deal': 'HASHED', 'stage': 'registered', 'leg': 'A',
             'market': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'quantity': '30', 'utcMs': t0 + 23_254, 'monoMs': 23_254.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 2, 'tick': 388, 'deal': 'HASHED', 'stage': 'fill-confirmed', 'leg': 'A',
             'quantity': '0.43', 'utcMs': t0 + 226_374, 'monoMs': 226_374.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 3, 'tick': 685, 'deal': 'HASHED', 'stage': 'fill-confirmed', 'leg': 'A',
             'quantity': '29.57', 'utcMs': t0 + 488_733, 'monoMs': 488_733.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 4, 'tick': 686, 'deal': 'HASHED', 'stage': 'tick-end',
             'utcMs': t0 + 489_487, 'monoMs': 489_487.0, 'evidence': 'COMPLETE'},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'obs-1-r1-1.jsonl').write_text('\n'.join(json.dumps(r) for r in recs) + '\n')
            out = open_sources.parse_obs_deal(tmp, pair, orders, trades)
            waves = out['timings']['fillWaves']
            self.assertEqual(len(waves), 2)
            self.assertAlmostEqual(waves[0]['makerQty'], 0.43, places=4)
            self.assertAlmostEqual(waves[0]['hedgeQty'], 0.4, places=4)
            self.assertAlmostEqual(waves[0]['fillDiscoverySec'], 0.250, places=3)
            self.assertAlmostEqual(waves[0]['oneLegExposureSec'], 0.382, places=3)
            self.assertAlmostEqual(waves[1]['makerQty'], 29.57, places=4)
            self.assertAlmostEqual(waves[1]['hedgeQty'], 29.6, places=4)
            self.assertAlmostEqual(waves[1]['fillDiscoverySec'], 0.426, places=3)
            self.assertAlmostEqual(waves[1]['oneLegExposureSec'], 0.565, places=3)
            self.assertAlmostEqual(out['timings']['fillDiscoverySec'], 0.426, places=3)
            self.assertAlmostEqual(out['timings']['oneLegExposureSec'], 0.565, places=3)

    def test_dust_fill_without_immediate_hedge_and_truncated_trades(self):
        t0 = 1_796_224_668_103
        pair = {
            'id': 'fi-dust', 'createdAt': t0, 'targetQty': '10',
            'a': {'contract': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'side': 'SELL'},
            'b': {'contract': 'OKX_FUTURE_HYPE_USDT', 'side': 'BUY'},
        }
        orders = [{'leg': 'A', 'createdAt': t0 + 1_000, 'resolvedAt': t0 + 51_000}]
        # Wave 0 maker trade was pushed out of /api/trades window and dust 0.03 had no hedge order
        trades = [
            {'symbol': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'createTime': str(t0 + 49_600), 'qty': '9.97'},
            {'symbol': 'OKX_FUTURE_HYPE_USDT', 'createTime': str(t0 + 50_200), 'qty': '10.0'},
        ]
        recs = [
            {'run': 'r1', 'seq': 1, 'tick': 1, 'deal': 'HASHED', 'stage': 'registered', 'leg': 'A',
             'market': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'quantity': '10', 'utcMs': t0 + 1_000, 'monoMs': 1_000.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 2, 'tick': 5, 'deal': 'HASHED', 'stage': 'fill-confirmed', 'leg': 'A',
             'quantity': '0.03', 'utcMs': t0 + 10_000, 'monoMs': 10_000.0, 'evidence': 'COMPLETE'},
            {'run': 'r1', 'seq': 3, 'tick': 20, 'deal': 'HASHED', 'stage': 'fill-confirmed', 'leg': 'A',
             'quantity': '9.97', 'utcMs': t0 + 50_000, 'monoMs': 50_000.0, 'evidence': 'COMPLETE'},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'obs-1-r1-1.jsonl').write_text('\n'.join(json.dumps(r) for r in recs) + '\n')
            out = open_sources.parse_obs_deal(tmp, pair, orders, trades)
            waves = out['timings']['fillWaves']
            self.assertEqual(len(waves), 2)
            self.assertAlmostEqual(waves[0]['makerQty'], 0.03, places=4)
            self.assertIsNone(waves[0]['hedgeQty'])
            self.assertIsNone(waves[0]['fillDiscoverySec'])
            self.assertIsNone(waves[0]['oneLegExposureSec'])
            self.assertAlmostEqual(waves[1]['fillDiscoverySec'], 0.400, places=3)
            self.assertAlmostEqual(waves[1]['oneLegExposureSec'], 0.600, places=3)
            self.assertAlmostEqual(out['timings']['fillDiscoverySec'], 0.400, places=3)
            self.assertAlmostEqual(out['timings']['oneLegExposureSec'], 0.600, places=3)


if __name__ == '__main__':
    unittest.main()
