"""Sample ticker current_funding against the accrued get_funding_rate_value to identify current_funding's unit.

Usage: python3 -I deribit-current-sampler.py <out.json> <rounds>
Public endpoints only. Each round (60 s apart) reads, for BTC/SOL/DOGE: ticker,
value over [hour start, ticker time] and value over [ticker time - 8 h, ticker time].
"""
import json
import sys
import time
import urllib.request

H = 'https://www.deribit.com/api/v2/public'


def fetch(path):
    with urllib.request.urlopen(f'{H}/{path}', timeout=15) as r:
        return json.load(r)


out = []
for i in range(int(sys.argv[2])):
    for c in ['BTC', 'SOL', 'DOGE']:
        n = f'{c}_USDC-PERPETUAL'
        t = fetch(f'ticker?instrument_name={n}')['result']
        now = t['timestamp']
        h = now - now % 3_600_000
        v = fetch(f'get_funding_rate_value?instrument_name={n}&start_timestamp={h}&end_timestamp={now}')['result']
        v8 = fetch(f'get_funding_rate_value?instrument_name={n}&start_timestamp={now - 8 * 3_600_000}&end_timestamp={now}')['result']
        out.append({'coin': c, 'ts': now, 'hour': h, 'current_funding': t.get('current_funding'), 'funding_8h': t.get('funding_8h'),
                    'index': t['index_price'], 'mark': t['mark_price'], 'value_hour_to_now': v, 'value_8h_to_now': v8})
    json.dump(out, open(sys.argv[1], 'w'), indent=1)
    time.sleep(60)
