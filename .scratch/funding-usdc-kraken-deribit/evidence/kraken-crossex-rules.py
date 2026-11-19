"""Trim the public CrossEx rule list to Kraken rows for the five funding assets."""
import hashlib
import json
import sys

raw = open(sys.argv[1], 'rb').read()
d = json.loads(raw)
k = [r for r in d if r.get('exchange_type') == 'KRAKEN']
five = [r for r in k if r['symbol'].split('_')[2] in ('BTC', 'ETH', 'SOL', 'XRP', 'DOGE')]
print(json.dumps({
    'source': 'GET https://api.gateio.ws/api/v4/crossex/rule/symbols (fetched 2026-11-18T22:3xZ)',
    'sha256': hashlib.sha256(raw).hexdigest(),
    'krakenLiveFutures': len([r for r in k if r['state'] == 'live' and r['business_type'] == 'FUTURE']),
    'krakenQuotes': sorted({r['symbol'].rsplit('_', 1)[1] for r in k}),
    'fundingAssets': five,
}, indent=1))
