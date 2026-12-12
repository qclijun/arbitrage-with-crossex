"""Offline unit tests for async maker/hedge book receipt parsing in review-open."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OPEN_DIR = str(ROOT / '.agents/skills/review-open')
if OPEN_DIR not in sys.path:
    sys.path.insert(0, OPEN_DIR)

import collect_open  # noqa: E402
import open_sources  # noqa: E402


def _rec(seq, tick, deal, stage, t0, ms, **extra):
    row = {
        'run': 'r1', 'seq': seq, 'tick': tick, 'deal': deal, 'stage': stage,
        'utcMs': t0 + int(ms), 'monoMs': float(ms), 'evidence': 'COMPLETE',
    }
    row.update(extra)
    return row


def _parse_recs(pair, orders, recs):
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / 'obs-1-r1-1.jsonl').write_text('\n'.join(json.dumps(r) for r in recs) + '\n')
        return open_sources.parse_obs_deal(tmp, pair, orders, [])


def _mk_pair(pair_id, t0):
    return {
        'id': pair_id, 'createdAt': t0, 'targetQty': '10',
        'a': {'contract': 'HYPERLIQUID_FUTURE_HYPE_USDC', 'side': 'BUY'},
        'b': {'contract': 'OKX_FUTURE_HYPE_USDT', 'side': 'SELL'},
    }


def _single_leg_async_recs(deal, t0, leg, outer_op, market, venue, reason_code):
    return [
        _rec(1, 1, deal, 'registered', t0, 100, leg='A', market='HYPERLIQUID_FUTURE_HYPE_USDC', quantity='10'),
        _rec(2, 2, deal, 'tick-start', t0, 1_000),
        _rec(3, 2, deal, 'send-entry', t0, 1_002, leg=leg, operation=outer_op, market=market, startedMonoMs=1_002.0),
        _rec(4, 2, deal, 'send-entry', t0, 1_003, operation='public-book', market=market, venue=venue, startedMonoMs=1_003.0),
        _rec(5, 2, deal, 'decision', t0, 1_016, action='idle', reasonCode=reason_code),
        _rec(6, 2, deal, 'tick-end', t0, 1_018, outcome='ok'),
        _rec(7, 3, deal, 'tick-start', t0, 1_168),
        _rec(8, 3, deal, 'receipt', t0, 1_182, operation='sdk-order-read', venue='GATE', outcome='ok', startedMonoMs=1_170.0),
        _rec(9, 3, deal, 'receipt', t0, 1_183, leg='A', operation='order-read', venue='HYPERLIQUID', outcome='ok', startedMonoMs=1_170.0),
        _rec(10, 3, deal, 'tick-end', t0, 1_190, outcome='ok'),
        _rec(11, 2, deal, 'receipt', t0, 2_803, operation='public-book', market=market, venue=venue, outcome='ok', startedMonoMs=1_003.0),
        _rec(12, 2, deal, 'receipt', t0, 2_804, leg=leg, operation=outer_op, market=market, venue=venue, outcome='ok', startedMonoMs=1_002.0),
    ]


class ParseObsDealAsyncTest(unittest.TestCase):
    def test_async_maker_book_receipt_after_tick_end_and_dedup_polls(self):
        t0 = 1_796_300_000_000
        recs = _single_leg_async_recs(
            'D1', t0, 'A', 'bestQuote', 'HYPERLIQUID_FUTURE_HYPE_USDC', 'HYPERLIQUID', 'maker-book-pending',
        )
        out = _parse_recs(_mk_pair('fi-async-maker', t0), [{'leg': 'A', 'createdAt': t0 + 100, 'resolvedAt': t0 + 2_200}], recs)
        tk2 = next(t for t in out['ticks'] if t['tick'] == 2)
        self.assertAlmostEqual(tk2['tStartSec'], 1.000, places=3)
        self.assertAlmostEqual(tk2['tEndSec'], 1.018, places=3)
        self.assertAlmostEqual(tk2['wallMs'], 18.0, places=1)
        self.assertEqual(tk2['ops'], [])
        self.assertEqual(len(tk2['asyncOps']), 1)
        self.assertEqual(tk2['asyncOps'][0]['op'], 'public-book')
        self.assertEqual(tk2['asyncOps'][0]['leg'], 'A')
        self.assertAlmostEqual(tk2['asyncOps'][0]['durMs'], 1_800.0, places=1)
        self.assertAlmostEqual(tk2['asyncOps'][0]['tReceiptSec'], 2.803, places=3)

        tim = out['timings']
        self.assertEqual(tim['makerBookPendingCount'], 1)
        self.assertEqual(tim['hedgeBookPendingCount'], 0)
        self.assertEqual(tim['asyncBookReceiptCount'], 1)
        self.assertEqual(tim['asyncMakerBookReceiptCount'], 1)
        self.assertEqual(tim['asyncHedgeBookReceiptCount'], 0)
        self.assertEqual(tim['interleavedMakerOrderPolls'], 1)
        self.assertEqual(tim['concurrentBookWindows'], 0)
        self.assertAlmostEqual(tim['maxSyncTickWallMs'], 22.0, places=1)
        self.assertAlmostEqual(tim['maxAsyncBookDurMs'], 1_800.0, places=1)

    def test_async_hedge_book_only_after_tick_end_and_dedup_polls(self):
        t0 = 1_796_300_050_000
        recs = _single_leg_async_recs(
            'D4', t0, 'B', 'takerQuote', 'OKX_FUTURE_HYPE_USDT', 'OKX', 'hedge-book-pending',
        )
        out = _parse_recs(_mk_pair('fi-async-hedge', t0), [{'leg': 'A', 'createdAt': t0 + 100, 'resolvedAt': t0 + 2_200}], recs)
        tk2 = next(t for t in out['ticks'] if t['tick'] == 2)
        self.assertEqual(len(tk2['asyncOps']), 1)
        self.assertEqual(tk2['asyncOps'][0]['op'], 'public-book')
        self.assertEqual(tk2['asyncOps'][0]['leg'], 'B')
        self.assertAlmostEqual(tk2['asyncOps'][0]['durMs'], 1_800.0, places=1)

        tim = out['timings']
        self.assertEqual(tim['makerBookPendingCount'], 0)
        self.assertEqual(tim['hedgeBookPendingCount'], 1)
        self.assertEqual(tim['asyncBookReceiptCount'], 1)
        self.assertEqual(tim['asyncMakerBookReceiptCount'], 0)
        self.assertEqual(tim['asyncHedgeBookReceiptCount'], 1)
        self.assertEqual(tim['interleavedMakerOrderPolls'], 1)
        self.assertEqual(tim['concurrentBookWindows'], 0)
        self.assertAlmostEqual(tim['maxSyncTickWallMs'], 22.0, places=1)
        self.assertAlmostEqual(tim['maxAsyncBookDurMs'], 1_800.0, places=1)

    def test_async_hedge_and_concurrent_dual_slow_books_with_print_human(self):
        t0 = 1_796_300_100_000
        pair = _mk_pair('fi-dual-slow', t0)
        orders = [{'leg': 'A', 'createdAt': t0 + 100, 'resolvedAt': t0 + 3_000}]
        recs = [
            _rec(1, 1, 'D2', 'registered', t0, 100, leg='A', market='HYPERLIQUID_FUTURE_HYPE_USDC', quantity='10'),
            _rec(2, 2, 'D2', 'tick-start', t0, 500),
            _rec(3, 2, 'D2', 'send-entry', t0, 503, operation='public-book', market='HYPERLIQUID_FUTURE_HYPE_USDC', venue='HYPERLIQUID', startedMonoMs=503.0),
            _rec(4, 2, 'D2', 'decision', t0, 514, action='idle', reasonCode='maker-book-pending'),
            _rec(5, 2, 'D2', 'tick-end', t0, 516, outcome='ok'),
            _rec(6, 3, 'D2', 'tick-start', t0, 666),
            _rec(7, 3, 'D2', 'receipt', t0, 680, operation='sdk-order-read', venue='GATE', outcome='ok', startedMonoMs=668.0),
            _rec(8, 3, 'D2', 'tick-end', t0, 686, outcome='ok'),
            _rec(9, 4, 'D2', 'tick-start', t0, 836),
            _rec(10, 4, 'D2', 'send-entry', t0, 839, operation='public-book', market='OKX_FUTURE_HYPE_USDT', venue='OKX', startedMonoMs=839.0),
            _rec(11, 4, 'D2', 'decision', t0, 850, action='idle', reasonCode='hedge-book-pending'),
            _rec(12, 4, 'D2', 'tick-end', t0, 852, outcome='ok'),
            _rec(13, 5, 'D2', 'tick-start', t0, 1_002),
            _rec(14, 5, 'D2', 'receipt', t0, 1_016, leg='A', operation='order-read', venue='HYPERLIQUID', outcome='ok', startedMonoMs=1_004.0),
            _rec(15, 5, 'D2', 'tick-end', t0, 1_020, outcome='ok'),
            _rec(16, 2, 'D2', 'receipt', t0, 2_303, operation='public-book', market='HYPERLIQUID_FUTURE_HYPE_USDC', venue='HYPERLIQUID', outcome='ok', startedMonoMs=503.0),
            _rec(17, 4, 'D2', 'receipt', t0, 2_639, operation='public-book', market='OKX_FUTURE_HYPE_USDT', venue='OKX', outcome='ok', startedMonoMs=839.0),
        ]
        out = _parse_recs(pair, orders, recs)
        tim = out['timings']
        self.assertEqual(tim['makerBookPendingCount'], 1)
        self.assertEqual(tim['hedgeBookPendingCount'], 1)
        self.assertEqual(tim['asyncBookReceiptCount'], 2)
        self.assertEqual(tim['asyncMakerBookReceiptCount'], 1)
        self.assertEqual(tim['asyncHedgeBookReceiptCount'], 1)
        self.assertEqual(tim['concurrentBookWindows'], 1)
        self.assertEqual(tim['interleavedMakerOrderPolls'], 2)
        self.assertLess(tim['maxSyncTickWallMs'], 30.0)
        self.assertAlmostEqual(tim['maxAsyncBookDurMs'], 1_800.0, places=1)

        buf = io.StringIO()
        report_stub = {
            'deal': 'fi-dual-slow', 'coin': 'HYPE', 'shortVenue': 'OKX', 'longVenue': 'HYPERLIQUID',
            'makerLeg': 'A/HYPERLIQUID', 'openedUtc': '2026-12-12 00:00:00', 'qty': 10.0,
            'mode': 'DONE', 'unhedged': '0', 'reason': 'target reached', 'observation': out,
            'cost': {
                'notional': 250.0, 'feeSource': 'trades', 'openFeeTotal': 0.1, 'openFeeA': 0.0, 'openFeeB': 0.1,
                'previewSpreadBp': 2.0, 'entryFloorBp': 0.0, 'actualSpreadBp': 2.1, 'actualSpreadUsd': 0.05,
                'previewNormalOneTime': -0.1, 'roundTripFeeAndEntryUsd': 0.2, 'roundTripBothTakerUsd': 0.3,
                'closeSpreadMedBp': {'bothTaker': -1.0}, 'roundTripMakerExitUsd': 0.15, 'scenarios': [],
            },
            'fundingHistory': {}, 'bookSamples': {}, 'gaps': [],
        }
        with contextlib.redirect_stdout(buf):
            collect_open.print_human(report_stub)
        printed = buf.getvalue()
        self.assertIn('asyncBook:', printed)
        self.assertIn('makerPending=1', printed)
        self.assertIn('hedgePending=1', printed)
        self.assertIn('| async:', printed)

    def test_unmatched_async_send_entries_on_early_finish_and_outer_only_fallback(self):
        t0 = 1_796_300_200_000
        recs = [
            _rec(1, 1, 'D3', 'registered', t0, 10, leg='A', market='HYPERLIQUID_FUTURE_HYPE_USDC', quantity='10'),
            _rec(2, 2, 'D3', 'tick-start', t0, 100),
            _rec(3, 2, 'D3', 'send-entry', t0, 102, leg='A', operation='bestQuote', market='HYPERLIQUID_FUTURE_HYPE_USDC', startedMonoMs=102.0),
            _rec(4, 2, 'D3', 'send-entry', t0, 104, leg='B', operation='takerQuote', market='OKX_FUTURE_HYPE_USDT', startedMonoMs=104.0),
            _rec(5, 2, 'D3', 'tick-end', t0, 115, outcome='ok'),
            _rec(6, 3, 'D3', 'tick-start', t0, 265),
            _rec(7, 3, 'D3', 'receipt', t0, 280, leg='A', operation='order-read', venue='HYPERLIQUID', outcome='ok', startedMonoMs=267.0),
            _rec(8, 3, 'D3', 'tick-end', t0, 290, outcome='ok'),
        ]
        out = _parse_recs(_mk_pair('fi-early-done', t0), [], recs)
        tim = out['timings']
        self.assertEqual(tim['asyncBookReceiptCount'], 0)
        self.assertEqual(tim['concurrentBookWindows'], 1)
        self.assertEqual(tim['interleavedMakerOrderPolls'], 1)
        self.assertAlmostEqual(tim['maxSyncTickWallMs'], 25.0, places=1)
        self.assertIsNone(tim['maxAsyncBookDurMs'])


if __name__ == '__main__':
    unittest.main()
