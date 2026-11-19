"""Read-only capture of Deribit public funding data for the five FUNDING_ASSETS (ticket 05 gate).

Usage: python3 -I deribit-funding-capture.py <out.json>
Public endpoints only; no credentials. Reads, per coin: ticker, 48 h of hourly
funding history, and get_funding_rate_value over the last full hour and 8 h.
"""
import json
import sys
import time
import urllib.request

H = 'https://www.deribit.com/api/v2/public'
COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE']


def get(path):
    with urllib.request.urlopen(f'{H}/{path}', timeout=15) as r:
        return json.load(r)


def main(out):
    now = int(time.time() * 1000)
    hour = now - now % 3_600_000
    data = {'capturedAt': now, 'coins': {}}
    for c in COINS:
        name = f'{c}_USDC-PERPETUAL'
        data['coins'][c] = {
            'ticker': get(f'ticker?instrument_name={name}'),
            'history': get(f'get_funding_rate_history?instrument_name={name}&start_timestamp={hour - 48 * 3_600_000}&end_timestamp={now}'),
            'value_last_hour': get(f'get_funding_rate_value?instrument_name={name}&start_timestamp={hour - 3_600_000}&end_timestamp={hour}'),
            'value_last_8h': get(f'get_funding_rate_value?instrument_name={name}&start_timestamp={hour - 8 * 3_600_000}&end_timestamp={hour}'),
            'value_window': [hour - 8 * 3_600_000, hour],
        }
        time.sleep(0.3)
    json.dump(data, open(out, 'w'), indent=1)
    for c, d in data['coins'].items():
        t = d['ticker']['result']
        h = d['history']['result']
        last = [r for r in h if r['timestamp'] <= hour]
        print(c, 'ts', t['timestamp'], 'current_funding', repr(t.get('current_funding')), 'funding_8h', repr(t.get('funding_8h')),
              'mark', t['mark_price'], 'index', t['index_price'], 'state', t['state'])
        print('   history rows', len(h), 'first', h[0]['timestamp'], 'last', h[-1])
        hr = [r for r in last if r['timestamp'] == hour]
        print('   interest_1h@hour', hr[0]['interest_1h'] if hr else None, 'value_last_hour', d['value_last_hour'].get('result'))
        s8 = sum(r['interest_1h'] for r in last if hour - 8 * 3_600_000 < r['timestamp'] <= hour)
        print('   sum8 interest_1h', s8, 'interest_8h@hour', hr[0]['interest_8h'] if hr else None, 'value_last_8h', d['value_last_8h'].get('result'))
        gaps = {h[i + 1]['timestamp'] - h[i]['timestamp'] for i in range(len(h) - 1)}
        zeros = sum(1 for r in h if r['interest_1h'] == 0)
        print('   step set', gaps, 'zero hours', zeros, 'of', len(h))


if __name__ == '__main__':
    main(sys.argv[1])
