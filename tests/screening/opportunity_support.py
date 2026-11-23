"""Shared synthetic Opportunity API fixtures for the screening tests."""
import copy
import contextlib
import io
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
from urllib.parse import parse_qs, urlsplit

ROOT = pathlib.Path(__file__).resolve().parents[2]
NOW = 1791374400
sys.path.insert(0, str(ROOT / 'scripts'))  # the script imports its sibling modules

def response(mode='close', count=1):
    pairs, markets = [], []
    for i in range(count):
        legs = []
        for offset, venue in [(1, 'OKX'), (2, 'BINANCE')]:
            leg = dict(marketId=i * 2 + offset, venue=venue, crossexVenue=venue.lower(), crossexSymbol=venue + '_ETH_USDT', base='ETH', midApr=.12, execApr=.1, settleFeeApr=.001)
            legs.append(leg)
            markets.append(dict(leg, bookStatus='ok', execShortApr=.1, execLongApr=.1, oiUsd=100000))
        pairs.append(dict(base='ETH', shortLeg=legs[0], longLeg=legs[1], grossSpreadApr=.08, execSpreadApr=.06, borosImpactApr=.02, makerLeg='short', costs=dict(borosTakerFeeUsd=2, borosSettleFeeUsd=2, perpEntryFeesUsd=2, perpEntrySlippageUsd=2, perpExitFeesUsd=0 if mode == 'roll' else 2, perpExitSlippageUsd=0 if mode == 'roll' else 2, totalUsd=8 if mode == 'roll' else 12, annualizedApr=.01), capital=dict(borosShortImUsd=100, borosLongImUsd=100, perpShortImUsd=100, perpLongImUsd=100, shortLeverageMax=100, longLeverageMax=100), capitalUsd=400, netFixedApr=.05, netFixedAprOnCapital=1.25, effectiveLeverage=25, estProfitUsd=50 + i, secondsToMaturity=3153600, reasons=[]))
    return dict(ok=True, meta=dict(observedAt=NOW * 1000, credentialId='synthetic-secret-id'), data=dict(meta=dict(asOfSec=NOW, notionalUsd=10000, borosEntry='market', entryMode='maker-hedge', exitMode=mode, freshness=dict(marketData=dict(observedAt=NOW * 1000, stale=False), staticData=dict(observedAt=NOW * 1000, stale=False))), groups=[dict(tokenId=1, collateral='USDT', maturity=NOW + 3153600, secondsToMaturity=3153600, underlying='ETH', markets=markets, pairs=pairs, warnings=[])], warnings=[]))

class ScanCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location('opportunity_screening', ROOT / 'scripts/opportunity_screening.py')
        cls.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.module)

    def run_scan(self, close=None, roll=None, extra=None):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.calls = []
        def fetch(url, token, timeout):
            self.calls.append((url, token, timeout))
            mode = parse_qs(urlsplit(url).query)['exitMode'][0]
            return copy.deepcopy(close if mode == 'close' else roll)
        token = pathlib.Path(self.temp.name) / 'token'
        token.write_text('synthetic-token')
        args = ['--token-file', str(token), '--output-dir', self.temp.name] + (extra or [])
        with contextlib.redirect_stdout(io.StringIO()):
            code = self.module.run(args, fetch=fetch, now=lambda: NOW)
        files = list(pathlib.Path(self.temp.name).glob('*/report.json'))
        result = json.loads(files[0].read_text()) if files else None
        self.md = files[0].with_suffix('.md').read_text() if files else ''
        return code, result

    def current_response(self, mode='close'):
        envelope = response(mode)
        pair = envelope['data']['groups'][0]['pairs'][0]
        pair['borosLegs'] = []
        for side in ('short', 'long'):
            leg = pair[side + 'Leg']
            pair['borosLegs'].append(dict(marketId=leg.pop('marketId'), side=side.upper(),
                                         venue=leg['venue'], spreadVenues=None, execApr=leg.pop('execApr')))
        capital = pair['capital']
        capital['borosIms'] = [dict(marketId=1, imUsd=capital.pop('borosShortImUsd')),
                               dict(marketId=2, imUsd=capital.pop('borosLongImUsd'))]
        return envelope

    def with_spread_beside(self, envelope, side='SHORT', row=True):
        # ADR 0002: the API lists a pair's spread beside its two single markets.
        group = envelope['data']['groups'][0]
        spread = copy.deepcopy(group['pairs'][0])
        spread['borosLegs'] = [dict(marketId=9, side=side, venue='OKX-BINANCE', spreadVenues=['okx', 'binance'], execApr=.06)]
        spread['capital']['borosIms'] = [dict(marketId=9, imUsd=50)]
        spread['netFixedAprOnCapital'] = 1.5
        if side == 'LONG':
            spread['shortLeg'], spread['longLeg'] = spread['longLeg'], spread['shortLeg']
        group['pairs'].append(spread)
        if row:
            group['spreads'] = [dict(marketId=9, venue='OKX-BINANCE', crossexVenue=None, crossexSymbol=None, bookStatus='ok', execShortApr=.06 if side == 'SHORT' else .01, execLongApr=.06 if side == 'LONG' else .01, oiUsd=50000)]
        return envelope

    def spread_scan(self, **kw):
        return self.run_scan(self.with_spread_beside(self.current_response(), **kw),
                             self.with_spread_beside(self.current_response('roll'), **kw))
