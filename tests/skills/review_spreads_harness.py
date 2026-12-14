"""Shared offline harness for the review-floating-spreads report tests.

Loads spreads.py once and drives main() with mocked terminal reads; no live
account or network. Both test_review_floating_spreads_report.py and
test_review_floating_spreads_legs.py build on run_report here so the mock
surface lives in exactly one place.
"""
import importlib.util
import io
import json
from pathlib import Path
import sys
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
               page_rows=None, current_calls=None, current_value=None, argv=('--json',)):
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
            mock.patch('sys.argv', ['spreads.py', *argv]), \
            mock.patch('sys.stdout', new_callable=io.StringIO) as out:
        rc = spreads.main()
    return rc, json.loads(out.getvalue())
