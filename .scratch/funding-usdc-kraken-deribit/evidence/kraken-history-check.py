"""Capture and verify Kraken v4 historicalfundingrates for the five funding assets (public read-only)."""
import datetime
import hashlib
import json
import os
import urllib.request

SYMBOLS = ['PF_XBTUSD', 'PF_ETHUSD', 'PF_SOLUSD', 'PF_XRPUSD', 'PF_DOGEUSD']
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TICKERS_FILE = os.path.join(BASE_DIR, 'kraken-instruments-tickers-20261118T2225Z.json')
OUT_FILE = os.path.join(BASE_DIR, 'kraken-history-20261119.json')


def fetch_json(url: str):
  req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
  with urllib.request.urlopen(req, timeout=20) as resp:
    raw = resp.read()
  return raw, json.loads(raw)


def parse_ms(ts: str) -> int:
  return int(datetime.datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp() * 1000)


def main():
  saved = json.load(open(TICKERS_FILE, 'r', encoding='utf-8'))
  saved_tickers = {row['symbol']: row for row in saved['tickers']}

  _, live_tickers_data = fetch_json('https://futures.kraken.com/derivatives/api/v3/tickers')
  live_tickers = {row['symbol']: row for row in live_tickers_data.get('tickers', []) if row.get('symbol') in SYMBOLS}

  report = {
      'capturedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z'),
      'savedTickerRef': saved['serverTime']['tickers'],
      'contracts': {},
  }
  for sym in SYMBOLS:
    url = f'https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol={sym}'
    raw, data = fetch_json(url)
    rates = data['rates']
    times = [parse_ms(r['timestamp']) for r in rates]
    off_hour = [r['timestamp'] for r, t in zip(rates, times) if t % 3_600_000 != 0]
    non_1h = [
        {
            'prev': rates[i]['timestamp'],
            'next': rates[i + 1]['timestamp'],
            'gapHours': (times[i + 1] - times[i]) / 3_600_000,
        }
        for i in range(len(times) - 1)
        if times[i + 1] - times[i] != 3_600_000
    ]
    rels = [r['relativeFundingRate'] for r in rates]
    abss = [r['fundingRate'] for r in rates]
    row_22 = next((r for r in rates if r['timestamp'] == '2026-11-18T22:00:00Z'), None)
    saved_tk = saved_tickers[sym]
    live_tk = live_tickers[sym]
    report['contracts'][sym] = {
        'url': url,
        'serverTime': data.get('serverTime'),
        'sha256': hashlib.sha256(raw).hexdigest(),
        'bytes': len(raw),
        'count': len(rates),
        'first': rates[0],
        'last': rates[-1],
        'offHourCount': len(off_hour),
        'gaps': non_1h,
        'positiveCount': sum(1 for v in rels if v > 0),
        'zeroCount': sum(1 for v in rels if v == 0),
        'negativeCount': sum(1 for v in rels if v < 0),
        'relativeMin': min(rels),
        'relativeMax': max(rels),
        'absoluteMin': min(abss),
        'absoluteMax': max(abss),
        'savedTicker20261118T22Z': {
            'histRow': row_22,
            'tickerFundingRate': saved_tk['fundingRate'],
            'tickerRelativeFundingRate': saved_tk['relativeFundingRate'],
            'exactMatch': bool(
                row_22
                and row_22['fundingRate'] == saved_tk['fundingRate']
                and row_22['relativeFundingRate'] == saved_tk['relativeFundingRate']
            ),
        },
        'liveTickerCompare': {
            'lastHistTimestamp': rates[-1]['timestamp'],
            'lastHistRelative': rates[-1]['relativeFundingRate'],
            'tickerRelative': live_tk.get('relativeFundingRate'),
            'tickerRelativePrediction': live_tk.get('relativeFundingRatePrediction'),
            'tickerFundingRatePrediction': live_tk.get('fundingRatePrediction'),
        },
    }

  with open(OUT_FILE, 'w', encoding='utf-8') as f:
    json.dump(report, f, indent=2)
  print('Wrote', OUT_FILE)


if __name__ == '__main__':
  main()
