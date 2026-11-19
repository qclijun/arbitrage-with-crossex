"""Trim Kraken Futures public instruments/tickers to the PF_ rows for the five funding assets."""
import hashlib
import json
import sys

d = sys.argv[1]
ins_raw = open(f'{d}/instruments.json', 'rb').read()
tk_raw = open(f'{d}/tickers.json', 'rb').read()
ins = json.loads(ins_raw)
tk = json.loads(tk_raw)
keep = ['symbol', 'type', 'base', 'quote', 'pair', 'contractSize', 'tradeable', 'suspended', 'openingDate',
        'fundingRateCoefficient', 'maxRelativeFundingRate', 'isin']
want = {'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'XBT', 'XDG'}
pf = [i for i in ins['instruments'] if str(i.get('symbol', '')).startswith('PF_')]
hits = [{k: i.get(k) for k in keep} for i in pf
        if i.get('base') in want or any(i['symbol'].startswith(f'PF_{w}') for w in want)]
mism = [[i['symbol'], i.get('base'), i.get('quote')] for i in pf
        if i['symbol'] != f"PF_{i.get('base')}{i.get('quote')}"]
syms = {h['symbol'] for h in hits}
tks = [{k: t.get(k) for k in ['symbol', 'tag', 'pair', 'suspended', 'markPrice', 'indexPrice', 'fundingRate',
                              'relativeFundingRate']} for t in tk['tickers'] if t['symbol'] in syms]
print(json.dumps({
    'serverTime': {'instruments': ins.get('serverTime'), 'tickers': tk.get('serverTime')},
    'sha256': {'GET https://futures.kraken.com/derivatives/api/v3/instruments': hashlib.sha256(ins_raw).hexdigest(),
               'GET https://futures.kraken.com/derivatives/api/v3/tickers': hashlib.sha256(tk_raw).hexdigest()},
    'pfCount': len(pf),
    'pfTypes': sorted({str(i.get('type')) for i in pf}),
    'pfQuotes': sorted({str(i.get('quote')) for i in pf}),
    'pfContractSizes': sorted({str(i.get('contractSize')) for i in pf}),
    'pfSymbolNotPF_BaseQuote': mism,
    'instruments': hits,
    'tickers': tks,
}, indent=1))
